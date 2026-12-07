-- =============================================================================
-- GROUP CHAT: ONE CHANNEL PER GROUP, REPORTS, MODERATION, 12-MONTH RETENTION
--
-- Messages are not ledger records: authors edit and delete their own;
-- moderators hide (the text stays readable for moderators until the purge).
-- Posting earns nothing (AGENTS.md §9.2).
--
-- 1. group_message, group_message_report (one per reporter and message),
--    group_moderation_log. No client grants: get_group_messages /
--    get_group_message_reports read, the gated RPCs write.
-- 2. post_group_message: active members of the group (posting_policy
--    'leads' → leads and admins only), group not archived, current code of
--    conduct accepted. Body trimmed, 1..2000 characters.
-- 3. edit_group_message / delete_group_message: the author only (delete
--    erases the text). A hidden message cannot be edited.
-- 4. report_group_message: active members, not their own message.
-- 5. moderate_group_message(hide | unhide | pin | unpin | dismiss_reports):
--    the group's leads and admins; hide needs a reason and resolves the open
--    reports; at most 3 pinned messages per group. Every action is logged.
-- 6. group_message_purge() (pg_cron group-message-purge, daily 03:47):
--    messages (with their reports) and log rows older than 12 months.
--
-- Detection query (read-only, after the push; expect 0 rows):
--   SELECT 'ungated_rpc' AS check, p.proname::text AS ref FROM pg_proc p
--     JOIN pg_namespace n ON n.oid = p.pronamespace
--    WHERE n.nspname = 'public'
--      AND p.proname IN ('post_group_message','edit_group_message','delete_group_message',
--                        'report_group_message','moderate_group_message')
--      AND pg_get_functiondef(p.oid) NOT LIKE '%require_gateway_request()%'
--   UNION ALL
--   SELECT 'deleted_with_text', id::text FROM public.group_message
--    WHERE deleted_at IS NOT NULL AND body IS NOT NULL
--   UNION ALL
--   SELECT 'client_grant', c.relname::text FROM pg_class c
--    WHERE c.oid IN ('public.group_message'::regclass, 'public.group_message_report'::regclass,
--                    'public.group_moderation_log'::regclass)
--      AND (has_table_privilege('authenticated', c.oid, 'SELECT')
--           OR has_table_privilege('anon', c.oid, 'SELECT'));
--
-- Idempotent.
-- =============================================================================

-- 1. tables ---------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.group_message (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    group_id UUID NOT NULL REFERENCES public."group"(id) ON DELETE RESTRICT,
    author_id UUID NOT NULL REFERENCES public.member(id) ON DELETE RESTRICT,
    body TEXT CONSTRAINT group_message_body_range CHECK (body IS NULL OR char_length(body) BETWEEN 1 AND 2000),
    created_at TIMESTAMPTZ NOT NULL DEFAULT timezone('utc'::text, now()),
    edited_at TIMESTAMPTZ,
    deleted_at TIMESTAMPTZ,
    hidden_at TIMESTAMPTZ,
    hidden_by UUID REFERENCES public.member(id) ON DELETE RESTRICT,
    hidden_reason TEXT CONSTRAINT group_message_hidden_reason_range
        CHECK (hidden_reason IS NULL OR char_length(hidden_reason) BETWEEN 3 AND 500),
    pinned_at TIMESTAMPTZ,
    pinned_by UUID REFERENCES public.member(id) ON DELETE RESTRICT,
    CONSTRAINT group_message_deleted_erased CHECK ((deleted_at IS NULL) = (body IS NOT NULL)),
    CONSTRAINT group_message_hidden_complete CHECK ((hidden_at IS NULL) = (hidden_reason IS NULL))
);

CREATE INDEX IF NOT EXISTS group_message_group_created_idx ON public.group_message (group_id, created_at DESC, id DESC);
CREATE INDEX IF NOT EXISTS group_message_created_idx ON public.group_message (created_at);

CREATE TABLE IF NOT EXISTS public.group_message_report (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    message_id UUID NOT NULL REFERENCES public.group_message(id) ON DELETE CASCADE,
    reporter_id UUID NOT NULL REFERENCES public.member(id) ON DELETE RESTRICT,
    reason TEXT NOT NULL CONSTRAINT group_message_report_reason_range CHECK (char_length(reason) BETWEEN 3 AND 500),
    created_at TIMESTAMPTZ NOT NULL DEFAULT timezone('utc'::text, now()),
    resolved_at TIMESTAMPTZ,
    resolved_by UUID REFERENCES public.member(id) ON DELETE RESTRICT,
    resolution TEXT CONSTRAINT group_message_report_resolution_valid
        CHECK (resolution IS NULL OR resolution IN ('hidden', 'dismissed')),
    CONSTRAINT group_message_report_once UNIQUE (message_id, reporter_id),
    CONSTRAINT group_message_report_resolved_complete CHECK ((resolved_at IS NULL) = (resolution IS NULL))
);

CREATE INDEX IF NOT EXISTS group_message_report_open_idx ON public.group_message_report (created_at)
    WHERE resolved_at IS NULL;

CREATE TABLE IF NOT EXISTS public.group_moderation_log (
    id BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    group_id UUID NOT NULL,
    message_id UUID,
    actor_id UUID NOT NULL,
    action TEXT NOT NULL CONSTRAINT group_moderation_log_action_valid
        CHECK (action IN ('hide', 'unhide', 'pin', 'unpin', 'dismiss_reports')),
    reason TEXT CONSTRAINT group_moderation_log_reason_range CHECK (reason IS NULL OR char_length(reason) <= 500),
    created_at TIMESTAMPTZ NOT NULL DEFAULT timezone('utc'::text, now())
);

ALTER TABLE public.group_message ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.group_message_report ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.group_moderation_log ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.group_message FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON public.group_message_report FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON public.group_moderation_log FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON SEQUENCE public.group_moderation_log_id_seq FROM PUBLIC, anon, authenticated, service_role;

COMMENT ON TABLE public.group_message IS
    'Group chat (20261206000000). Not a ledger table; purged after 12 months by group_message_purge().';

-- Helpers (owner only) ----------------------------------------------------------
-- The caller may post in the group: returns the caller's member id or raises.
CREATE OR REPLACE FUNCTION public.group_require_poster(p_group_id UUID)
RETURNS UUID
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
    v_caller UUID := public.active_caller_member_id();
    v_group  RECORD;
    v_ms     RECORD;
BEGIN
    SELECT archived_at, posting_policy, conduct_text, conduct_version INTO v_group
    FROM public."group" WHERE id = p_group_id;
    IF NOT FOUND THEN
        RAISE EXCEPTION 'Group not found' USING ERRCODE = 'no_data_found';
    END IF;
    SELECT status, role, conduct_version_accepted INTO v_ms
    FROM public.group_membership WHERE group_id = p_group_id AND member_id = v_caller;
    IF v_caller IS NULL OR v_ms.status IS DISTINCT FROM 'active' THEN
        RAISE EXCEPTION 'Only members of this group can post here'
            USING ERRCODE = 'insufficient_privilege';
    END IF;
    IF v_group.archived_at IS NOT NULL THEN
        RAISE EXCEPTION 'This group is archived; its discussion is read-only.'
            USING ERRCODE = 'invalid_parameter_value';
    END IF;
    IF v_group.posting_policy = 'leads' AND v_ms.role <> 'lead' AND NOT public.is_admin() THEN
        RAISE EXCEPTION 'Only this group''s leads can post here.'
            USING ERRCODE = 'invalid_parameter_value';
    END IF;
    IF v_group.conduct_text IS NOT NULL
       AND v_ms.conduct_version_accepted IS DISTINCT FROM v_group.conduct_version THEN
        RAISE EXCEPTION 'Please accept this group''s current code of conduct first.'
            USING ERRCODE = 'invalid_parameter_value';
    END IF;
    RETURN v_caller;
END;
$$;

REVOKE ALL ON FUNCTION public.group_require_poster(UUID) FROM PUBLIC, anon, authenticated, service_role;

CREATE OR REPLACE FUNCTION public.group_message_body(p_body TEXT)
RETURNS TEXT
LANGUAGE plpgsql
IMMUTABLE
SET search_path = public, pg_temp
AS $$
DECLARE
    v_body TEXT := btrim(p_body, E' \t\r\n');
BEGIN
    IF v_body IS NULL OR char_length(v_body) NOT BETWEEN 1 AND 2000 THEN
        RAISE EXCEPTION 'A message must be 1 to 2000 characters.' USING ERRCODE = 'invalid_parameter_value';
    END IF;
    RETURN v_body;
END;
$$;

REVOKE ALL ON FUNCTION public.group_message_body(TEXT) FROM PUBLIC, anon, authenticated, service_role;

-- One message as the caller sees it.
CREATE OR REPLACE FUNCTION public.group_message_json(p_message public.group_message, p_caller UUID, p_moderator BOOLEAN)
RETURNS JSONB
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
    SELECT jsonb_build_object(
        'id', p_message.id,
        'group_id', p_message.group_id,
        'author_id', p_message.author_id,
        'author_name', (SELECT m.metadata->>'full_name' FROM public.member m WHERE m.id = p_message.author_id),
        'is_own', p_message.author_id = p_caller,
        'body', CASE WHEN p_message.hidden_at IS NULL OR p_moderator THEN p_message.body END,
        'created_at', p_message.created_at,
        'edited_at', p_message.edited_at,
        'deleted', p_message.deleted_at IS NOT NULL,
        'hidden', p_message.hidden_at IS NOT NULL,
        'hidden_reason', CASE WHEN p_moderator OR p_message.author_id = p_caller
                              THEN p_message.hidden_reason END,
        'pinned', p_message.pinned_at IS NOT NULL)
    || CASE WHEN p_moderator THEN jsonb_build_object('open_reports', (
           SELECT count(*) FROM public.group_message_report r
            WHERE r.message_id = p_message.id AND r.resolved_at IS NULL))
       ELSE '{}'::jsonb END;
$$;

REVOKE ALL ON FUNCTION public.group_message_json(public.group_message, UUID, BOOLEAN)
    FROM PUBLIC, anon, authenticated, service_role;

-- 2. post -----------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.post_group_message(p_group_id UUID, p_body TEXT)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
    v_caller UUID;
    v_row    public.group_message;
BEGIN
    PERFORM public.require_gateway_request();
    v_caller := public.group_require_poster(p_group_id);
    INSERT INTO public.group_message (group_id, author_id, body)
    VALUES (p_group_id, v_caller, public.group_message_body(p_body))
    RETURNING * INTO v_row;
    RETURN public.group_message_json(v_row, v_caller, false);
END;
$$;

-- 3. edit / delete --------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.edit_group_message(p_message_id UUID, p_body TEXT)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
    v_caller UUID := public.current_member_id();
    v_row    public.group_message;
BEGIN
    PERFORM public.require_gateway_request();
    SELECT * INTO v_row FROM public.group_message WHERE id = p_message_id FOR UPDATE;
    IF NOT FOUND THEN
        RAISE EXCEPTION 'Message not found' USING ERRCODE = 'no_data_found';
    END IF;
    IF v_row.author_id IS DISTINCT FROM v_caller THEN
        RAISE EXCEPTION 'Only the author can edit a message' USING ERRCODE = 'insufficient_privilege';
    END IF;
    IF v_row.deleted_at IS NOT NULL THEN
        RAISE EXCEPTION 'A deleted message cannot be edited.' USING ERRCODE = 'restrict_violation';
    END IF;
    IF v_row.hidden_at IS NOT NULL THEN
        RAISE EXCEPTION 'A hidden message cannot be edited.' USING ERRCODE = 'invalid_parameter_value';
    END IF;
    PERFORM public.group_require_poster(v_row.group_id);

    UPDATE public.group_message
    SET body = public.group_message_body(p_body), edited_at = timezone('utc'::text, now())
    WHERE id = p_message_id
    RETURNING * INTO v_row;
    RETURN public.group_message_json(v_row, v_caller, false);
END;
$$;

CREATE OR REPLACE FUNCTION public.delete_group_message(p_message_id UUID)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
    v_caller UUID := public.current_member_id();
    v_row    RECORD;
BEGIN
    PERFORM public.require_gateway_request();
    SELECT author_id, deleted_at INTO v_row FROM public.group_message WHERE id = p_message_id FOR UPDATE;
    IF NOT FOUND THEN
        RAISE EXCEPTION 'Message not found' USING ERRCODE = 'no_data_found';
    END IF;
    IF v_caller IS NULL OR v_row.author_id <> v_caller THEN
        RAISE EXCEPTION 'Only the author can delete a message' USING ERRCODE = 'insufficient_privilege';
    END IF;
    IF v_row.deleted_at IS NOT NULL THEN
        RETURN jsonb_build_object('success', true, 'message_id', p_message_id, 'already_deleted', true);
    END IF;
    UPDATE public.group_message
    SET body = NULL, deleted_at = timezone('utc'::text, now()), pinned_at = NULL, pinned_by = NULL
    WHERE id = p_message_id;
    RETURN jsonb_build_object('success', true, 'message_id', p_message_id, 'already_deleted', false);
END;
$$;

-- 4. report ---------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.report_group_message(p_message_id UUID, p_reason TEXT)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
    v_caller UUID := public.active_caller_member_id();
    v_row    RECORD;
    v_reason TEXT := NULLIF(btrim(p_reason), '');
    v_id     UUID;
BEGIN
    PERFORM public.require_gateway_request();
    SELECT group_id, author_id, deleted_at INTO v_row FROM public.group_message WHERE id = p_message_id;
    IF NOT FOUND THEN
        RAISE EXCEPTION 'Message not found' USING ERRCODE = 'no_data_found';
    END IF;
    IF v_caller IS NULL OR NOT EXISTS (
        SELECT 1 FROM public.group_membership
        WHERE group_id = v_row.group_id AND member_id = v_caller AND status = 'active'
    ) THEN
        RAISE EXCEPTION 'Only members of this group can report its messages'
            USING ERRCODE = 'insufficient_privilege';
    END IF;
    IF v_row.author_id = v_caller THEN
        RAISE EXCEPTION 'You cannot report your own message.' USING ERRCODE = 'invalid_parameter_value';
    END IF;
    IF v_row.deleted_at IS NOT NULL THEN
        RAISE EXCEPTION 'This message was deleted.' USING ERRCODE = 'invalid_parameter_value';
    END IF;
    IF v_reason IS NULL OR char_length(v_reason) NOT BETWEEN 3 AND 500 THEN
        RAISE EXCEPTION 'Say in 3 to 500 characters what is wrong with the message.'
            USING ERRCODE = 'invalid_parameter_value';
    END IF;

    INSERT INTO public.group_message_report (message_id, reporter_id, reason)
    VALUES (p_message_id, v_caller, v_reason)
    ON CONFLICT ON CONSTRAINT group_message_report_once DO NOTHING
    RETURNING id INTO v_id;

    RETURN jsonb_build_object('success', true, 'message_id', p_message_id,
                              'status', CASE WHEN v_id IS NULL THEN 'already_reported' ELSE 'reported' END);
END;
$$;

-- 5. moderate -------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.moderate_group_message(p_message_id UUID, p_action TEXT, p_reason TEXT DEFAULT NULL)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
    v_caller UUID;
    v_row    public.group_message;
    v_reason TEXT := NULLIF(btrim(p_reason), '');
    v_now    TIMESTAMPTZ := timezone('utc'::text, now());
    v_n      INT := 0;
BEGIN
    PERFORM public.require_gateway_request();
    IF p_action IS NULL OR p_action NOT IN ('hide', 'unhide', 'pin', 'unpin', 'dismiss_reports') THEN
        RAISE EXCEPTION 'Action must be hide, unhide, pin, unpin or dismiss_reports'
            USING ERRCODE = 'invalid_parameter_value';
    END IF;
    SELECT * INTO v_row FROM public.group_message WHERE id = p_message_id FOR UPDATE;
    IF NOT FOUND THEN
        RAISE EXCEPTION 'Message not found' USING ERRCODE = 'no_data_found';
    END IF;
    v_caller := public.group_require_manager(v_row.group_id);
    IF v_reason IS NOT NULL AND char_length(v_reason) > 500 THEN
        RAISE EXCEPTION 'The reason must be at most 500 characters.' USING ERRCODE = 'invalid_parameter_value';
    END IF;

    IF p_action = 'hide' THEN
        IF v_row.deleted_at IS NOT NULL OR v_row.hidden_at IS NOT NULL THEN
            RAISE EXCEPTION 'This message is already hidden or deleted.' USING ERRCODE = 'restrict_violation';
        END IF;
        IF v_reason IS NULL OR char_length(v_reason) < 3 THEN
            RAISE EXCEPTION 'Give a reason of 3 to 500 characters; the author will see it.'
                USING ERRCODE = 'invalid_parameter_value';
        END IF;
        UPDATE public.group_message
        SET hidden_at = v_now, hidden_by = v_caller, hidden_reason = v_reason, pinned_at = NULL, pinned_by = NULL
        WHERE id = p_message_id;
        UPDATE public.group_message_report
        SET resolved_at = v_now, resolved_by = v_caller, resolution = 'hidden'
        WHERE message_id = p_message_id AND resolved_at IS NULL;
        GET DIAGNOSTICS v_n = ROW_COUNT;
    ELSIF p_action = 'unhide' THEN
        IF v_row.hidden_at IS NULL THEN
            RAISE EXCEPTION 'This message is not hidden.' USING ERRCODE = 'restrict_violation';
        END IF;
        UPDATE public.group_message SET hidden_at = NULL, hidden_by = NULL, hidden_reason = NULL
        WHERE id = p_message_id;
    ELSIF p_action = 'pin' THEN
        IF v_row.deleted_at IS NOT NULL OR v_row.hidden_at IS NOT NULL THEN
            RAISE EXCEPTION 'A hidden or deleted message cannot be pinned.' USING ERRCODE = 'invalid_parameter_value';
        END IF;
        IF v_row.pinned_at IS NULL THEN
            PERFORM pg_advisory_xact_lock(hashtextextended('group-pins:' || v_row.group_id::text, 0));
            IF (SELECT count(*) FROM public.group_message
                 WHERE group_id = v_row.group_id AND pinned_at IS NOT NULL) >= 3 THEN
                RAISE EXCEPTION 'A group can pin at most 3 messages. Unpin one first.'
                    USING ERRCODE = 'invalid_parameter_value';
            END IF;
            UPDATE public.group_message SET pinned_at = v_now, pinned_by = v_caller WHERE id = p_message_id;
        END IF;
    ELSIF p_action = 'unpin' THEN
        UPDATE public.group_message SET pinned_at = NULL, pinned_by = NULL WHERE id = p_message_id;
    ELSE
        UPDATE public.group_message_report
        SET resolved_at = v_now, resolved_by = v_caller, resolution = 'dismissed'
        WHERE message_id = p_message_id AND resolved_at IS NULL;
        GET DIAGNOSTICS v_n = ROW_COUNT;
    END IF;

    INSERT INTO public.group_moderation_log (group_id, message_id, actor_id, action, reason)
    VALUES (v_row.group_id, p_message_id, v_caller, p_action, v_reason);

    RETURN jsonb_build_object('success', true, 'message_id', p_message_id, 'action', p_action,
                              'reports_resolved', v_n);
END;
$$;

-- Reads -------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.get_group_messages(p_group_id UUID, p_before TIMESTAMPTZ DEFAULT NULL, p_limit INT DEFAULT 50)
RETURNS JSONB
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
    v_caller UUID := public.active_caller_member_id();
    v_admin  BOOLEAN := public.is_admin();
    v_mod    BOOLEAN;
    v_group  RECORD;
    v_ms     RECORD;
    v_limit  INT := LEAST(GREATEST(COALESCE(p_limit, 50), 1), 100);
BEGIN
    SELECT archived_at, posting_policy, conduct_text, conduct_version INTO v_group
    FROM public."group" WHERE id = p_group_id;
    IF NOT FOUND THEN
        RAISE EXCEPTION 'Group not found' USING ERRCODE = 'no_data_found';
    END IF;
    SELECT status, role, conduct_version_accepted INTO v_ms
    FROM public.group_membership WHERE group_id = p_group_id AND member_id = v_caller;
    IF NOT v_admin AND v_ms.status IS DISTINCT FROM 'active' THEN
        RAISE EXCEPTION 'Only members of this group can read its discussion'
            USING ERRCODE = 'insufficient_privilege';
    END IF;
    v_mod := v_admin OR public.group_is_lead(p_group_id, v_caller);

    RETURN jsonb_build_object(
        'group_id', p_group_id,
        'can_moderate', v_mod,
        'can_post', v_ms.status IS NOT DISTINCT FROM 'active' AND v_group.archived_at IS NULL
                    AND (v_group.posting_policy = 'members' OR v_ms.role = 'lead' OR v_admin)
                    AND (v_group.conduct_text IS NULL
                         OR v_ms.conduct_version_accepted IS NOT DISTINCT FROM v_group.conduct_version),
        'messages', COALESCE((
            SELECT jsonb_agg(public.group_message_json(gm, v_caller, v_mod) ORDER BY gm.created_at DESC, gm.id DESC)
            FROM (SELECT * FROM public.group_message
                   WHERE group_id = p_group_id AND (p_before IS NULL OR created_at < p_before)
                   ORDER BY created_at DESC, id DESC LIMIT v_limit) gm
        ), '[]'::jsonb),
        'pinned', COALESCE((
            SELECT jsonb_agg(public.group_message_json(gm, v_caller, v_mod) ORDER BY gm.pinned_at DESC)
            FROM public.group_message gm
            WHERE gm.group_id = p_group_id AND gm.pinned_at IS NOT NULL
        ), '[]'::jsonb)
    );
END;
$$;

CREATE OR REPLACE FUNCTION public.get_group_message_reports()
RETURNS JSONB
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
    v_caller UUID := public.active_caller_member_id();
BEGIN
    IF NOT public.is_admin() THEN
        RAISE EXCEPTION 'Not authorized' USING ERRCODE = 'insufficient_privilege';
    END IF;
    RETURN jsonb_build_object('messages', COALESCE((
        SELECT jsonb_agg(public.group_message_json(gm, v_caller, true)
                         || jsonb_build_object(
                                'group_name', g.name,
                                'reports', (SELECT jsonb_agg(jsonb_build_object(
                                                'reporter_name', rm.metadata->>'full_name',
                                                'reason', r.reason, 'created_at', r.created_at)
                                            ORDER BY r.created_at)
                                              FROM public.group_message_report r
                                              JOIN public.member rm ON rm.id = r.reporter_id
                                             WHERE r.message_id = gm.id AND r.resolved_at IS NULL))
                         ORDER BY (SELECT min(r.created_at) FROM public.group_message_report r
                                    WHERE r.message_id = gm.id AND r.resolved_at IS NULL), gm.id)
          FROM public.group_message gm
          JOIN public."group" g ON g.id = gm.group_id
         WHERE EXISTS (SELECT 1 FROM public.group_message_report r
                        WHERE r.message_id = gm.id AND r.resolved_at IS NULL)
    ), '[]'::jsonb));
END;
$$;

-- 6. retention ------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.group_message_purge()
RETURNS INT
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
    v_n INT;
BEGIN
    DELETE FROM public.group_message WHERE created_at < now() - interval '12 months';
    GET DIAGNOSTICS v_n = ROW_COUNT;
    DELETE FROM public.group_moderation_log WHERE created_at < now() - interval '12 months';
    RETURN v_n;
END;
$$;

DO $$
BEGIN
    IF EXISTS (SELECT 1 FROM pg_extension WHERE extname = 'pg_cron') THEN
        PERFORM cron.schedule('group-message-purge', '47 3 * * *', 'SELECT public.group_message_purge()');
    ELSE
        RAISE WARNING 'pg_cron unavailable: group_message_purge() is not scheduled';
    END IF;
END $$;

-- Grants -----------------------------------------------------------------------
REVOKE ALL ON FUNCTION public.post_group_message(UUID, TEXT) FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION public.edit_group_message(UUID, TEXT) FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION public.delete_group_message(UUID) FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION public.report_group_message(UUID, TEXT) FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION public.moderate_group_message(UUID, TEXT, TEXT) FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION public.get_group_messages(UUID, TIMESTAMPTZ, INT) FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION public.get_group_message_reports() FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION public.group_message_purge() FROM PUBLIC, anon, authenticated, service_role;

GRANT EXECUTE ON FUNCTION public.post_group_message(UUID, TEXT) TO authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.edit_group_message(UUID, TEXT) TO authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.delete_group_message(UUID) TO authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.report_group_message(UUID, TEXT) TO authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.moderate_group_message(UUID, TEXT, TEXT) TO authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.get_group_messages(UUID, TIMESTAMPTZ, INT) TO authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.get_group_message_reports() TO authenticated, service_role;

NOTIFY pgrst, 'reload schema';
