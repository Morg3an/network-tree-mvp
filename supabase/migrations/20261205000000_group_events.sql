-- =============================================================================
-- GROUP EVENTS: SCHEDULE, RSVP, WAITLIST, E-MAIL NOTICES, ATTENDANCE
--
-- Events never touch the ledger: RSVPs and attendance earn no reward points
-- or standing (AGENTS.md §9.2). Attendance is a record only.
--
-- 1. group_event (draft → published → cancelled; "finished" = ends_at passed)
--    and group_event_rsvp (going | waitlisted | maybe | declined, attended).
--    No client grants: reads go through get_group_events /
--    get_group_event_rsvps, writes through the gated RPCs below.
-- 2. create_group_event / update_group_event / publish_group_event /
--    cancel_group_event: the group's leads and admins. An event that started
--    cannot change. Raising the capacity promotes the waitlist.
-- 3. rsvp_group_event: active members of the group with the current code of
--    conduct accepted, on a published event that has not started. "going"
--    beyond capacity → waitlisted; a freed place goes to the longest waiting.
-- 4. set_group_event_attendance: leads and admins, after the start.
-- 5. E-mail notices (outbox kind email.group_event, one job per recipient,
--    dedupe group-event:<event>:<kind>:<member>): published → every active
--    member but the publisher; reminder (pg_cron group-event-reminders, every
--    15 min, 24 h ahead) → going + maybe; cancelled → going, maybe and
--    waitlisted. group_event_email_context (crm_worker) says whether a notice
--    is still due.
-- 6. The meeting link is returned only to leads, admins and members whose
--    RSVP is going or maybe; e-mails never carry it.
--
-- Detection query (read-only, after the push; expect 0 rows):
--   SELECT 'ungated_rpc' AS check, p.proname::text AS ref FROM pg_proc p
--     JOIN pg_namespace n ON n.oid = p.pronamespace
--    WHERE n.nspname = 'public'
--      AND p.proname IN ('create_group_event','update_group_event','publish_group_event',
--                        'cancel_group_event','rsvp_group_event','set_group_event_attendance')
--      AND pg_get_functiondef(p.oid) NOT LIKE '%require_gateway_request()%'
--   UNION ALL
--   SELECT 'over_capacity', e.id::text FROM public.group_event e
--    WHERE e.capacity IS NOT NULL AND (SELECT count(*) FROM public.group_event_rsvp r
--          WHERE r.event_id = e.id AND r.status = 'going') > e.capacity
--   UNION ALL
--   SELECT 'client_grant', c.relname::text FROM pg_class c
--    WHERE c.oid IN ('public.group_event'::regclass, 'public.group_event_rsvp'::regclass)
--      AND (has_table_privilege('authenticated', c.oid, 'SELECT')
--           OR has_table_privilege('anon', c.oid, 'SELECT'));
--
-- Idempotent.
-- =============================================================================

-- 1. tables ---------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.group_event (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    group_id UUID NOT NULL REFERENCES public."group"(id) ON DELETE RESTRICT,
    title TEXT NOT NULL CONSTRAINT group_event_title_range CHECK (char_length(title) BETWEEN 3 AND 140),
    description TEXT CONSTRAINT group_event_description_range
        CHECK (description IS NULL OR char_length(description) <= 2000),
    starts_at TIMESTAMPTZ NOT NULL,
    ends_at TIMESTAMPTZ NOT NULL,
    location_kind TEXT NOT NULL CONSTRAINT group_event_location_kind_valid
        CHECK (location_kind IN ('in_person', 'online')),
    location TEXT CONSTRAINT group_event_location_range
        CHECK (location IS NULL OR char_length(location) BETWEEN 2 AND 300),
    meeting_url TEXT CONSTRAINT group_event_meeting_url_valid
        CHECK (meeting_url IS NULL OR (char_length(meeting_url) <= 500 AND meeting_url ~ '^https://[^\s<>"]+$')),
    capacity INT CONSTRAINT group_event_capacity_range CHECK (capacity IS NULL OR capacity BETWEEN 1 AND 10000),
    status TEXT NOT NULL DEFAULT 'draft' CONSTRAINT group_event_status_valid
        CHECK (status IN ('draft', 'published', 'cancelled')),
    cancel_reason TEXT CONSTRAINT group_event_cancel_reason_range
        CHECK (cancel_reason IS NULL OR char_length(cancel_reason) BETWEEN 3 AND 500),
    created_by UUID NOT NULL REFERENCES public.member(id) ON DELETE RESTRICT,
    created_at TIMESTAMPTZ NOT NULL DEFAULT timezone('utc'::text, now()),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT timezone('utc'::text, now()),
    published_at TIMESTAMPTZ,
    cancelled_at TIMESTAMPTZ,
    cancelled_by UUID REFERENCES public.member(id) ON DELETE RESTRICT,
    reminder_queued_at TIMESTAMPTZ,
    CONSTRAINT group_event_time_order CHECK (ends_at > starts_at AND ends_at <= starts_at + interval '14 days'),
    CONSTRAINT group_event_place CHECK (
        (location_kind = 'in_person' AND location IS NOT NULL)
        OR (location_kind = 'online' AND meeting_url IS NOT NULL)),
    CONSTRAINT group_event_cancel_complete CHECK (
        (status = 'cancelled') = (cancelled_at IS NOT NULL AND cancel_reason IS NOT NULL))
);

CREATE INDEX IF NOT EXISTS group_event_group_starts_idx ON public.group_event (group_id, starts_at DESC);
CREATE INDEX IF NOT EXISTS group_event_reminder_idx ON public.group_event (starts_at)
    WHERE status = 'published' AND reminder_queued_at IS NULL;

CREATE TABLE IF NOT EXISTS public.group_event_rsvp (
    event_id UUID NOT NULL REFERENCES public.group_event(id) ON DELETE RESTRICT,
    member_id UUID NOT NULL REFERENCES public.member(id) ON DELETE RESTRICT,
    status TEXT NOT NULL CONSTRAINT group_event_rsvp_status_valid
        CHECK (status IN ('going', 'waitlisted', 'maybe', 'declined')),
    responded_at TIMESTAMPTZ NOT NULL DEFAULT timezone('utc'::text, now()),
    attended BOOLEAN,
    attendance_marked_by UUID REFERENCES public.member(id) ON DELETE RESTRICT,
    attendance_marked_at TIMESTAMPTZ,
    PRIMARY KEY (event_id, member_id)
);

ALTER TABLE public.group_event ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.group_event_rsvp ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.group_event FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON public.group_event_rsvp FROM PUBLIC, anon, authenticated, service_role;

COMMENT ON TABLE public.group_event IS
    'Group events (20261205000000). No client grants: get_group_events and the gated RPCs. Never part of the ledger.';

-- Outbox kind -------------------------------------------------------------------
ALTER TABLE public.outbox_job DROP CONSTRAINT IF EXISTS outbox_job_kind_valid;
ALTER TABLE public.outbox_job ADD CONSTRAINT outbox_job_kind_valid
    CHECK (kind IN ('crm.create_opportunity', 'crm.push_standing', 'email.invitation',
                    'email.payout_destination_changed', 'payout.dispatch', 'payout.check',
                    'email.group_event'));

-- Helpers (owner only) ----------------------------------------------------------
CREATE OR REPLACE FUNCTION public.group_event_input_error(
    p_title TEXT, p_description TEXT, p_starts_at TIMESTAMPTZ, p_ends_at TIMESTAMPTZ,
    p_location_kind TEXT, p_location TEXT, p_meeting_url TEXT, p_capacity INT
) RETURNS TEXT
LANGUAGE sql
IMMUTABLE
SET search_path = public, pg_temp
AS $$
    SELECT CASE
        WHEN p_title IS NULL OR char_length(btrim(p_title)) NOT BETWEEN 3 AND 140
            THEN 'An event title must be 3 to 140 characters.'
        WHEN p_description IS NOT NULL AND char_length(btrim(p_description)) > 2000
            THEN 'An event description must be at most 2000 characters.'
        WHEN p_starts_at IS NULL OR p_ends_at IS NULL
            THEN 'An event needs a start and an end time.'
        WHEN p_ends_at <= p_starts_at
            THEN 'An event must end after it starts.'
        WHEN p_ends_at > p_starts_at + interval '14 days'
            THEN 'An event can last at most 14 days.'
        WHEN p_location_kind IS NULL OR p_location_kind NOT IN ('in_person', 'online')
            THEN 'Choose whether the event is in person or online.'
        WHEN p_location IS NOT NULL AND char_length(btrim(p_location)) NOT BETWEEN 2 AND 300
            THEN 'A location must be 2 to 300 characters.'
        WHEN p_location_kind = 'in_person' AND NULLIF(btrim(p_location), '') IS NULL
            THEN 'An in-person event needs a location.'
        WHEN p_meeting_url IS NOT NULL AND (char_length(btrim(p_meeting_url)) > 500
                                            OR btrim(p_meeting_url) !~ '^https://[^\s<>"]+$')
            THEN 'The meeting link must be an https:// address of at most 500 characters.'
        WHEN p_location_kind = 'online' AND NULLIF(btrim(p_meeting_url), '') IS NULL
            THEN 'An online event needs a meeting link.'
        WHEN p_capacity IS NOT NULL AND p_capacity NOT BETWEEN 1 AND 10000
            THEN 'The capacity must be empty or a whole number from 1 to 10000.'
    END;
$$;

REVOKE ALL ON FUNCTION public.group_event_input_error(TEXT, TEXT, TIMESTAMPTZ, TIMESTAMPTZ, TEXT, TEXT, TEXT, INT)
    FROM PUBLIC, anon, authenticated, service_role;

-- The caller must lead the group or be an admin; returns the caller's member id.
CREATE OR REPLACE FUNCTION public.group_require_manager(p_group_id UUID)
RETURNS UUID
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
    v_caller UUID := public.active_caller_member_id();
BEGIN
    IF v_caller IS NULL OR NOT (public.is_admin() OR public.group_is_lead(p_group_id, v_caller)) THEN
        RAISE EXCEPTION 'Only this group''s leads and administrators can do that'
            USING ERRCODE = 'insufficient_privilege';
    END IF;
    RETURN v_caller;
END;
$$;

REVOKE ALL ON FUNCTION public.group_require_manager(UUID) FROM PUBLIC, anon, authenticated, service_role;

-- Promotes waitlisted RSVPs (longest waiting first) into free places.
CREATE OR REPLACE FUNCTION public.group_event_fill_waitlist(p_event_id UUID)
RETURNS INT
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
    v_capacity INT;
    v_free     INT;
    v_n        INT;
BEGIN
    SELECT capacity INTO v_capacity FROM public.group_event WHERE id = p_event_id;
    IF v_capacity IS NULL THEN
        v_free := 2147483647;
    ELSE
        v_free := v_capacity - (SELECT count(*) FROM public.group_event_rsvp
                                 WHERE event_id = p_event_id AND status = 'going');
    END IF;
    IF v_free <= 0 THEN
        RETURN 0;
    END IF;
    WITH next AS (
        SELECT member_id FROM public.group_event_rsvp
         WHERE event_id = p_event_id AND status = 'waitlisted'
         ORDER BY responded_at, member_id
         LIMIT v_free
    )
    UPDATE public.group_event_rsvp r SET status = 'going'
      FROM next WHERE r.event_id = p_event_id AND r.member_id = next.member_id;
    GET DIAGNOSTICS v_n = ROW_COUNT;
    RETURN v_n;
END;
$$;

REVOKE ALL ON FUNCTION public.group_event_fill_waitlist(UUID) FROM PUBLIC, anon, authenticated, service_role;

CREATE OR REPLACE FUNCTION public.group_event_enqueue(p_event_id UUID, p_kind TEXT, p_member_ids UUID[])
RETURNS INT
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
    v_member UUID;
    v_n      INT := 0;
BEGIN
    FOREACH v_member IN ARRAY COALESCE(p_member_ids, '{}'::uuid[]) LOOP
        PERFORM public.outbox_enqueue('email.group_event',
            'group-event:' || p_event_id || ':' || p_kind || ':' || v_member,
            jsonb_build_object('event_id', p_event_id, 'member_id', v_member, 'kind', p_kind));
        v_n := v_n + 1;
    END LOOP;
    RETURN v_n;
END;
$$;

REVOKE ALL ON FUNCTION public.group_event_enqueue(UUID, TEXT, UUID[]) FROM PUBLIC, anon, authenticated, service_role;

-- 2. create / update / publish / cancel ----------------------------------------
CREATE OR REPLACE FUNCTION public.create_group_event(
    p_group_id UUID, p_title TEXT, p_description TEXT, p_starts_at TIMESTAMPTZ, p_ends_at TIMESTAMPTZ,
    p_location_kind TEXT, p_location TEXT, p_meeting_url TEXT, p_capacity INT
) RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
    v_caller UUID;
    v_error  TEXT;
    v_id     UUID;
BEGIN
    PERFORM public.require_gateway_request();
    IF NOT EXISTS (SELECT 1 FROM public."group" WHERE id = p_group_id) THEN
        RAISE EXCEPTION 'Group not found' USING ERRCODE = 'no_data_found';
    END IF;
    v_caller := public.group_require_manager(p_group_id);
    IF EXISTS (SELECT 1 FROM public."group" WHERE id = p_group_id AND archived_at IS NOT NULL) THEN
        RAISE EXCEPTION 'This group is archived.' USING ERRCODE = 'invalid_parameter_value';
    END IF;
    v_error := public.group_event_input_error(p_title, p_description, p_starts_at, p_ends_at,
        p_location_kind, p_location, p_meeting_url, p_capacity);
    IF v_error IS NOT NULL THEN
        RAISE EXCEPTION '%', v_error USING ERRCODE = 'invalid_parameter_value';
    END IF;
    IF p_starts_at <= now() THEN
        RAISE EXCEPTION 'An event must start in the future.' USING ERRCODE = 'invalid_parameter_value';
    END IF;

    INSERT INTO public.group_event (group_id, title, description, starts_at, ends_at, location_kind,
                                    location, meeting_url, capacity, created_by)
    VALUES (p_group_id, btrim(p_title), NULLIF(btrim(p_description), ''), p_starts_at, p_ends_at,
            p_location_kind, NULLIF(btrim(p_location), ''), NULLIF(btrim(p_meeting_url), ''),
            p_capacity, v_caller)
    RETURNING id INTO v_id;

    RETURN jsonb_build_object('success', true, 'event_id', v_id, 'status', 'draft');
END;
$$;

CREATE OR REPLACE FUNCTION public.update_group_event(
    p_event_id UUID, p_title TEXT, p_description TEXT, p_starts_at TIMESTAMPTZ, p_ends_at TIMESTAMPTZ,
    p_location_kind TEXT, p_location TEXT, p_meeting_url TEXT, p_capacity INT
) RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
    v_event    RECORD;
    v_error    TEXT;
    v_promoted INT := 0;
BEGIN
    PERFORM public.require_gateway_request();
    SELECT * INTO v_event FROM public.group_event WHERE id = p_event_id FOR UPDATE;
    IF NOT FOUND THEN
        RAISE EXCEPTION 'Event not found' USING ERRCODE = 'no_data_found';
    END IF;
    PERFORM public.group_require_manager(v_event.group_id);
    IF v_event.status = 'cancelled' THEN
        RAISE EXCEPTION 'A cancelled event cannot be changed.' USING ERRCODE = 'restrict_violation';
    END IF;
    IF v_event.starts_at <= now() THEN
        RAISE EXCEPTION 'An event that has started cannot be changed.' USING ERRCODE = 'restrict_violation';
    END IF;
    v_error := public.group_event_input_error(p_title, p_description, p_starts_at, p_ends_at,
        p_location_kind, p_location, p_meeting_url, p_capacity);
    IF v_error IS NOT NULL THEN
        RAISE EXCEPTION '%', v_error USING ERRCODE = 'invalid_parameter_value';
    END IF;
    IF p_starts_at <= now() THEN
        RAISE EXCEPTION 'An event must start in the future.' USING ERRCODE = 'invalid_parameter_value';
    END IF;

    UPDATE public.group_event
    SET title = btrim(p_title), description = NULLIF(btrim(p_description), ''),
        starts_at = p_starts_at, ends_at = p_ends_at, location_kind = p_location_kind,
        location = NULLIF(btrim(p_location), ''), meeting_url = NULLIF(btrim(p_meeting_url), ''),
        capacity = p_capacity, updated_at = timezone('utc'::text, now()),
        reminder_queued_at = CASE WHEN p_starts_at = v_event.starts_at THEN reminder_queued_at END
    WHERE id = p_event_id;

    IF v_event.status = 'published' THEN
        v_promoted := public.group_event_fill_waitlist(p_event_id);
    END IF;

    RETURN jsonb_build_object('success', true, 'event_id', p_event_id, 'status', v_event.status,
                              'promoted_from_waitlist', v_promoted);
END;
$$;

CREATE OR REPLACE FUNCTION public.publish_group_event(p_event_id UUID)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
    v_event  RECORD;
    v_caller UUID;
    v_n      INT;
BEGIN
    PERFORM public.require_gateway_request();
    SELECT e.*, g.archived_at INTO v_event
    FROM public.group_event e JOIN public."group" g ON g.id = e.group_id
    WHERE e.id = p_event_id FOR UPDATE OF e;
    IF NOT FOUND THEN
        RAISE EXCEPTION 'Event not found' USING ERRCODE = 'no_data_found';
    END IF;
    v_caller := public.group_require_manager(v_event.group_id);
    IF v_event.status <> 'draft' THEN
        RAISE EXCEPTION 'Only a draft can be published (current status: %)', v_event.status
            USING ERRCODE = 'restrict_violation';
    END IF;
    IF v_event.archived_at IS NOT NULL THEN
        RAISE EXCEPTION 'This group is archived.' USING ERRCODE = 'invalid_parameter_value';
    END IF;
    IF v_event.starts_at <= now() THEN
        RAISE EXCEPTION 'This event''s start time has passed. Change the time before publishing.'
            USING ERRCODE = 'invalid_parameter_value';
    END IF;

    UPDATE public.group_event
    SET status = 'published', published_at = timezone('utc'::text, now()),
        updated_at = timezone('utc'::text, now())
    WHERE id = p_event_id;

    v_n := public.group_event_enqueue(p_event_id, 'published', ARRAY(
        SELECT gm.member_id FROM public.group_membership gm
        JOIN public.member m ON m.id = gm.member_id
        WHERE gm.group_id = v_event.group_id AND gm.status = 'active' AND m.status = 'active'
          AND gm.member_id <> v_caller
        ORDER BY gm.member_id));

    RETURN jsonb_build_object('success', true, 'event_id', p_event_id, 'status', 'published',
                              'notices_queued', v_n);
END;
$$;

CREATE OR REPLACE FUNCTION public.cancel_group_event(p_event_id UUID, p_reason TEXT)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
    v_event  RECORD;
    v_caller UUID;
    v_reason TEXT := NULLIF(btrim(p_reason), '');
    v_n      INT := 0;
BEGIN
    PERFORM public.require_gateway_request();
    SELECT * INTO v_event FROM public.group_event WHERE id = p_event_id FOR UPDATE;
    IF NOT FOUND THEN
        RAISE EXCEPTION 'Event not found' USING ERRCODE = 'no_data_found';
    END IF;
    v_caller := public.group_require_manager(v_event.group_id);
    IF v_event.status = 'cancelled' THEN
        RAISE EXCEPTION 'This event is already cancelled.' USING ERRCODE = 'restrict_violation';
    END IF;
    IF v_event.ends_at <= now() THEN
        RAISE EXCEPTION 'A finished event cannot be cancelled.' USING ERRCODE = 'restrict_violation';
    END IF;
    IF v_reason IS NULL OR char_length(v_reason) NOT BETWEEN 3 AND 500 THEN
        RAISE EXCEPTION 'Give a reason of 3 to 500 characters; members will see it.'
            USING ERRCODE = 'invalid_parameter_value';
    END IF;

    UPDATE public.group_event
    SET status = 'cancelled', cancel_reason = v_reason, cancelled_by = v_caller,
        cancelled_at = timezone('utc'::text, now()), updated_at = timezone('utc'::text, now())
    WHERE id = p_event_id;

    IF v_event.status = 'published' THEN
        v_n := public.group_event_enqueue(p_event_id, 'cancelled', ARRAY(
            SELECT member_id FROM public.group_event_rsvp
            WHERE event_id = p_event_id AND status IN ('going', 'maybe', 'waitlisted')
            ORDER BY member_id));
    END IF;

    RETURN jsonb_build_object('success', true, 'event_id', p_event_id, 'status', 'cancelled',
                              'notices_queued', v_n);
END;
$$;

-- 3. rsvp -----------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.rsvp_group_event(p_event_id UUID, p_response TEXT)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
    v_caller   UUID := public.active_caller_member_id();
    v_event    RECORD;
    v_previous TEXT;
    v_status   TEXT;
BEGIN
    PERFORM public.require_gateway_request();
    IF p_response IS NULL OR p_response NOT IN ('going', 'maybe', 'declined') THEN
        RAISE EXCEPTION 'Answer going, maybe or declined.' USING ERRCODE = 'invalid_parameter_value';
    END IF;
    SELECT e.*, g.conduct_text, g.conduct_version INTO v_event
    FROM public.group_event e JOIN public."group" g ON g.id = e.group_id
    WHERE e.id = p_event_id FOR UPDATE OF e;
    IF NOT FOUND THEN
        RAISE EXCEPTION 'Event not found' USING ERRCODE = 'no_data_found';
    END IF;
    IF v_caller IS NULL OR NOT EXISTS (
        SELECT 1 FROM public.group_membership
        WHERE group_id = v_event.group_id AND member_id = v_caller AND status = 'active'
    ) THEN
        RAISE EXCEPTION 'Only members of this group can answer its events'
            USING ERRCODE = 'insufficient_privilege';
    END IF;
    IF v_event.status <> 'published' THEN
        RAISE EXCEPTION 'This event is not open for answers.' USING ERRCODE = 'invalid_parameter_value';
    END IF;
    IF v_event.starts_at <= now() THEN
        RAISE EXCEPTION 'This event has already started.' USING ERRCODE = 'invalid_parameter_value';
    END IF;
    IF v_event.conduct_text IS NOT NULL AND NOT EXISTS (
        SELECT 1 FROM public.group_membership
        WHERE group_id = v_event.group_id AND member_id = v_caller
          AND conduct_version_accepted = v_event.conduct_version
    ) THEN
        RAISE EXCEPTION 'Please accept this group''s current code of conduct first.'
            USING ERRCODE = 'invalid_parameter_value';
    END IF;

    SELECT status INTO v_previous FROM public.group_event_rsvp
    WHERE event_id = p_event_id AND member_id = v_caller;

    IF p_response = 'going' THEN
        IF v_previous IN ('going', 'waitlisted') THEN
            v_status := v_previous;
        ELSIF v_event.capacity IS NOT NULL AND (
                SELECT count(*) FROM public.group_event_rsvp
                WHERE event_id = p_event_id AND status = 'going') >= v_event.capacity THEN
            v_status := 'waitlisted';
        ELSE
            v_status := 'going';
        END IF;
    ELSE
        v_status := p_response;
    END IF;

    INSERT INTO public.group_event_rsvp (event_id, member_id, status)
    VALUES (p_event_id, v_caller, v_status)
    ON CONFLICT (event_id, member_id) DO UPDATE
        SET status = EXCLUDED.status,
            responded_at = CASE WHEN group_event_rsvp.status = EXCLUDED.status
                                THEN group_event_rsvp.responded_at
                                ELSE EXCLUDED.responded_at END;

    IF v_previous = 'going' AND v_status <> 'going' THEN
        PERFORM public.group_event_fill_waitlist(p_event_id);
    END IF;

    RETURN jsonb_build_object('success', true, 'event_id', p_event_id, 'status', v_status,
                              'previous_status', v_previous);
END;
$$;

-- 4. attendance -----------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.set_group_event_attendance(p_event_id UUID, p_member_id UUID, p_attended BOOLEAN)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
    v_event  RECORD;
    v_caller UUID;
BEGIN
    PERFORM public.require_gateway_request();
    SELECT * INTO v_event FROM public.group_event WHERE id = p_event_id;
    IF NOT FOUND THEN
        RAISE EXCEPTION 'Event not found' USING ERRCODE = 'no_data_found';
    END IF;
    v_caller := public.group_require_manager(v_event.group_id);
    IF v_event.status <> 'published' OR v_event.starts_at > now() THEN
        RAISE EXCEPTION 'Attendance can be recorded once a published event has started.'
            USING ERRCODE = 'invalid_parameter_value';
    END IF;
    IF p_attended IS NULL THEN
        RAISE EXCEPTION 'attended must be true or false' USING ERRCODE = 'invalid_parameter_value';
    END IF;

    UPDATE public.group_event_rsvp
    SET attended = p_attended, attendance_marked_by = v_caller,
        attendance_marked_at = timezone('utc'::text, now())
    WHERE event_id = p_event_id AND member_id = p_member_id;
    IF NOT FOUND THEN
        RAISE EXCEPTION 'This member did not answer the event' USING ERRCODE = 'no_data_found';
    END IF;

    RETURN jsonb_build_object('success', true, 'event_id', p_event_id, 'member_id', p_member_id,
                              'attended', p_attended);
END;
$$;

-- 5. reads ----------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.get_group_events(p_group_id UUID)
RETURNS JSONB
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
    v_caller UUID := public.active_caller_member_id();
    v_admin  BOOLEAN := public.is_admin();
    v_manage BOOLEAN;
BEGIN
    IF NOT EXISTS (SELECT 1 FROM public."group" WHERE id = p_group_id) THEN
        RAISE EXCEPTION 'Group not found' USING ERRCODE = 'no_data_found';
    END IF;
    IF NOT v_admin AND NOT EXISTS (
        SELECT 1 FROM public.group_membership
        WHERE group_id = p_group_id AND member_id = v_caller AND status = 'active'
    ) THEN
        RAISE EXCEPTION 'Only members of this group can see its events'
            USING ERRCODE = 'insufficient_privilege';
    END IF;
    v_manage := v_admin OR public.group_is_lead(p_group_id, v_caller);

    RETURN jsonb_build_object(
        'group_id', p_group_id,
        'can_manage', v_manage,
        'events', COALESCE((
            SELECT jsonb_agg(jsonb_build_object(
                       'id', e.id, 'group_id', e.group_id, 'title', e.title,
                       'description', e.description, 'starts_at', e.starts_at, 'ends_at', e.ends_at,
                       'location_kind', e.location_kind, 'location', e.location,
                       'meeting_url', CASE WHEN v_manage OR mine.status IN ('going', 'maybe')
                                           THEN e.meeting_url END,
                       'capacity', e.capacity, 'status', e.status, 'cancel_reason', e.cancel_reason,
                       'created_at', e.created_at, 'published_at', e.published_at,
                       'created_by_name', cm.metadata->>'full_name',
                       'going_count', (SELECT count(*) FROM public.group_event_rsvp r
                                        WHERE r.event_id = e.id AND r.status = 'going'),
                       'maybe_count', (SELECT count(*) FROM public.group_event_rsvp r
                                        WHERE r.event_id = e.id AND r.status = 'maybe'),
                       'waitlist_count', (SELECT count(*) FROM public.group_event_rsvp r
                                           WHERE r.event_id = e.id AND r.status = 'waitlisted'),
                       'my_rsvp', mine.status)
                   ORDER BY e.starts_at DESC, e.id)
            FROM (SELECT * FROM public.group_event
                   WHERE group_id = p_group_id AND (status <> 'draft' OR v_manage)
                   ORDER BY starts_at DESC, id LIMIT 200) e
            LEFT JOIN public.member cm ON cm.id = e.created_by
            LEFT JOIN public.group_event_rsvp mine ON mine.event_id = e.id AND mine.member_id = v_caller
        ), '[]'::jsonb)
    );
END;
$$;

CREATE OR REPLACE FUNCTION public.get_group_event_rsvps(p_event_id UUID)
RETURNS JSONB
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
    v_caller UUID := public.active_caller_member_id();
    v_event  RECORD;
    v_manage BOOLEAN;
BEGIN
    SELECT id, group_id, status INTO v_event FROM public.group_event WHERE id = p_event_id;
    IF NOT FOUND THEN
        RAISE EXCEPTION 'Event not found' USING ERRCODE = 'no_data_found';
    END IF;
    v_manage := public.is_admin() OR public.group_is_lead(v_event.group_id, v_caller);
    IF NOT v_manage AND (v_event.status = 'draft' OR NOT EXISTS (
        SELECT 1 FROM public.group_membership
        WHERE group_id = v_event.group_id AND member_id = v_caller AND status = 'active'
    )) THEN
        RAISE EXCEPTION 'Only members of this group can see who is coming'
            USING ERRCODE = 'insufficient_privilege';
    END IF;

    RETURN jsonb_build_object(
        'event_id', p_event_id,
        'can_manage', v_manage,
        'rsvps', COALESCE((
            SELECT jsonb_agg(jsonb_build_object(
                       'member_id', r.member_id, 'full_name', m.metadata->>'full_name',
                       'status', r.status, 'responded_at', r.responded_at,
                       'is_self', r.member_id = v_caller)
                   || CASE WHEN v_manage THEN jsonb_build_object('attended', r.attended)
                           ELSE '{}'::jsonb END
                   ORDER BY CASE r.status WHEN 'going' THEN 0 WHEN 'waitlisted' THEN 1
                                          WHEN 'maybe' THEN 2 ELSE 3 END,
                            r.responded_at, r.member_id)
            FROM public.group_event_rsvp r
            JOIN public.member m ON m.id = r.member_id
            WHERE r.event_id = p_event_id
        ), '[]'::jsonb)
    );
END;
$$;

-- 6. reminders (pg_cron) and the worker's context -------------------------------
CREATE OR REPLACE FUNCTION public.group_event_enqueue_reminders()
RETURNS INT
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
    v_event RECORD;
    v_n     INT := 0;
BEGIN
    FOR v_event IN
        SELECT id FROM public.group_event
         WHERE status = 'published' AND reminder_queued_at IS NULL
           AND starts_at > now() AND starts_at <= now() + interval '24 hours'
         FOR UPDATE SKIP LOCKED
    LOOP
        v_n := v_n + public.group_event_enqueue(v_event.id, 'reminder', ARRAY(
            SELECT member_id FROM public.group_event_rsvp
             WHERE event_id = v_event.id AND status IN ('going', 'maybe') ORDER BY member_id));
        UPDATE public.group_event SET reminder_queued_at = timezone('utc'::text, now())
         WHERE id = v_event.id;
    END LOOP;
    RETURN v_n;
END;
$$;

CREATE OR REPLACE FUNCTION public.group_event_email_context(p_event_id UUID, p_member_id UUID, p_kind TEXT)
RETURNS JSONB
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
    v_ctx    RECORD;
    v_skip   TEXT;
BEGIN
    SELECT e.id, e.group_id, e.title, e.starts_at, e.ends_at, e.location_kind, e.location,
           e.status, e.cancel_reason, g.name AS group_name,
           m.status AS member_status, gm.status AS membership_status, r.status AS rsvp_status,
           coalesce(u.email, m.metadata->>'email') AS email,
           nullif(btrim(coalesce(m.metadata->>'full_name', '')), '') AS name
      INTO v_ctx
      FROM public.group_event e
      JOIN public."group" g ON g.id = e.group_id
      JOIN public.member m ON m.id = p_member_id
      LEFT JOIN auth.users u ON u.id = m.auth_id
      LEFT JOIN public.group_membership gm ON gm.group_id = e.group_id AND gm.member_id = m.id
      LEFT JOIN public.group_event_rsvp r ON r.event_id = e.id AND r.member_id = m.id
     WHERE e.id = p_event_id;
    IF NOT FOUND THEN
        RAISE EXCEPTION 'event or member not found' USING ERRCODE = 'no_data_found';
    END IF;

    v_skip := CASE
        WHEN p_kind NOT IN ('published', 'reminder', 'cancelled') THEN 'unknown notice kind'
        WHEN v_ctx.member_status <> 'active' THEN 'member not active'
        WHEN p_kind = 'cancelled' AND v_ctx.status <> 'cancelled' THEN 'event not cancelled'
        WHEN p_kind <> 'cancelled' AND v_ctx.status <> 'published' THEN 'event not published'
        WHEN p_kind <> 'cancelled' AND v_ctx.starts_at <= now() THEN 'event started'
        WHEN p_kind <> 'cancelled' AND v_ctx.membership_status IS DISTINCT FROM 'active' THEN 'not a member'
        WHEN p_kind = 'reminder' AND v_ctx.rsvp_status NOT IN ('going', 'maybe') THEN 'not attending'
        WHEN v_ctx.email IS NULL THEN 'no e-mail address'
    END;

    RETURN jsonb_build_object(
        'send', v_skip IS NULL, 'skip_reason', v_skip,
        'event_id', v_ctx.id, 'group_id', v_ctx.group_id, 'group_name', v_ctx.group_name,
        'title', v_ctx.title, 'starts_at', v_ctx.starts_at, 'ends_at', v_ctx.ends_at,
        'location_kind', v_ctx.location_kind, 'location', v_ctx.location,
        'cancel_reason', v_ctx.cancel_reason, 'rsvp_status', v_ctx.rsvp_status,
        'email', CASE WHEN v_skip IS NULL THEN v_ctx.email END,
        'name', v_ctx.name);
END;
$$;

DO $$
BEGIN
    IF EXISTS (SELECT 1 FROM pg_extension WHERE extname = 'pg_cron') THEN
        PERFORM cron.schedule('group-event-reminders', '*/15 * * * *',
                              'SELECT public.group_event_enqueue_reminders()');
    ELSE
        RAISE WARNING 'pg_cron unavailable: group_event_enqueue_reminders() is not scheduled';
    END IF;
END $$;

-- Grants -----------------------------------------------------------------------
REVOKE ALL ON FUNCTION public.create_group_event(UUID, TEXT, TEXT, TIMESTAMPTZ, TIMESTAMPTZ, TEXT, TEXT, TEXT, INT)
    FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION public.update_group_event(UUID, TEXT, TEXT, TIMESTAMPTZ, TIMESTAMPTZ, TEXT, TEXT, TEXT, INT)
    FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION public.publish_group_event(UUID) FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION public.cancel_group_event(UUID, TEXT) FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION public.rsvp_group_event(UUID, TEXT) FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION public.set_group_event_attendance(UUID, UUID, BOOLEAN) FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION public.get_group_events(UUID) FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION public.get_group_event_rsvps(UUID) FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION public.group_event_enqueue_reminders() FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION public.group_event_email_context(UUID, UUID, TEXT) FROM PUBLIC, anon, authenticated, service_role;

GRANT EXECUTE ON FUNCTION public.create_group_event(UUID, TEXT, TEXT, TIMESTAMPTZ, TIMESTAMPTZ, TEXT, TEXT, TEXT, INT)
    TO authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.update_group_event(UUID, TEXT, TEXT, TIMESTAMPTZ, TIMESTAMPTZ, TEXT, TEXT, TEXT, INT)
    TO authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.publish_group_event(UUID) TO authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.cancel_group_event(UUID, TEXT) TO authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.rsvp_group_event(UUID, TEXT) TO authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.set_group_event_attendance(UUID, UUID, BOOLEAN) TO authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.get_group_events(UUID) TO authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.get_group_event_rsvps(UUID) TO authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.group_event_email_context(UUID, UUID, TEXT) TO crm_worker;

NOTIFY pgrst, 'reload schema';
