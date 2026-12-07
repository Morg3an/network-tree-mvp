-- =============================================================================
-- GROUPS: PER-GROUP RULES, LEADS, INVITATIONS
--
-- Groups stay outside the financial ledger: nothing here mints, moves or voids
-- reward points (AGENTS.md §9.2).
--
-- 1. group gains its rules: join_policy (open | request | invite), capacity
--    (NULL or 1..10000 active members), visibility (listed | unlisted),
--    posting_policy (members | leads), conduct_text (≤ 4000) and
--    conduct_version (bumped by update_group whenever the text changes).
-- 2. group_membership gains role (member | lead; a lead row is always active,
--    trigger group_membership_reset_role drops the role on any other status),
--    conduct_version_accepted and invited_by; status gains 'invited'.
-- 3. create_group / update_group take the rules (new signatures; the old ones
--    are dropped). group_input_error validates them.
-- 4. request_to_join_group(group, conduct_version): open groups admit at once
--    while below capacity (else the request waits as pending); request groups
--    queue it; invite-only groups refuse unless the caller holds an
--    invitation, which this call accepts. A removed member always goes back
--    to pending. A group with a code of conduct needs its current version;
--    an active or pending caller re-accepts a new version with the same call.
-- 5. decide_group_membership: a lead of the group may approve or reject;
--    removal stays admin-only. Approval refuses a full group (22023). Nobody
--    decides their own membership (42501).
-- 6. invite_to_group(group, email) (admin or lead of the group): the invitee
--    accepts with request_to_join_group and declines with leave_group.
-- 7. set_group_lead(membership, lead) (admin, never the own membership).
-- 8. get_group_roster adds role, and for admins and the group's leads the
--    membership ids, pending requests and open invitations.
-- 9. Capacity checks run under pg_advisory_xact_lock('group-capacity:<id>').
-- 10. group_member_count(group) (read, authenticated): the active-member count
--     the catalogue shows; under RLS a plain count(*) saw only the caller's row.
--
-- Detection query (read-only, after the push; expect 0 rows):
--   SELECT 'ungated_rpc' AS check, p.proname::text AS ref FROM pg_proc p
--     JOIN pg_namespace n ON n.oid = p.pronamespace
--    WHERE n.nspname = 'public'
--      AND p.proname IN ('create_group','update_group','request_to_join_group',
--                        'decide_group_membership','invite_to_group','set_group_lead')
--      AND pg_get_functiondef(p.oid) NOT LIKE '%require_gateway_request()%'
--   UNION ALL
--   SELECT 'old_signature', p.oid::regprocedure::text FROM pg_proc p
--     JOIN pg_namespace n ON n.oid = p.pronamespace
--    WHERE n.nspname = 'public'
--      AND p.oid::regprocedure::text IN (
--          'request_to_join_group(uuid)',
--          'create_group(text,text,boolean,numeric)',
--          'update_group(uuid,text,text,boolean,numeric,boolean)')
--   UNION ALL
--   SELECT 'lead_not_active', gm.id::text FROM public.group_membership gm
--    WHERE gm.role = 'lead' AND gm.status <> 'active';
--
-- Idempotent.
-- =============================================================================

-- 1. group rules ----------------------------------------------------------------
ALTER TABLE public."group" ADD COLUMN IF NOT EXISTS join_policy TEXT NOT NULL DEFAULT 'request';
ALTER TABLE public."group" ADD COLUMN IF NOT EXISTS capacity INT;
ALTER TABLE public."group" ADD COLUMN IF NOT EXISTS visibility TEXT NOT NULL DEFAULT 'listed';
ALTER TABLE public."group" ADD COLUMN IF NOT EXISTS posting_policy TEXT NOT NULL DEFAULT 'members';
ALTER TABLE public."group" ADD COLUMN IF NOT EXISTS conduct_text TEXT;
ALTER TABLE public."group" ADD COLUMN IF NOT EXISTS conduct_version INT NOT NULL DEFAULT 0;

ALTER TABLE public."group" DROP CONSTRAINT IF EXISTS group_join_policy_valid;
ALTER TABLE public."group" ADD CONSTRAINT group_join_policy_valid
    CHECK (join_policy IN ('open', 'request', 'invite'));
ALTER TABLE public."group" DROP CONSTRAINT IF EXISTS group_capacity_range;
ALTER TABLE public."group" ADD CONSTRAINT group_capacity_range
    CHECK (capacity IS NULL OR capacity BETWEEN 1 AND 10000);
ALTER TABLE public."group" DROP CONSTRAINT IF EXISTS group_visibility_valid;
ALTER TABLE public."group" ADD CONSTRAINT group_visibility_valid
    CHECK (visibility IN ('listed', 'unlisted'));
ALTER TABLE public."group" DROP CONSTRAINT IF EXISTS group_posting_policy_valid;
ALTER TABLE public."group" ADD CONSTRAINT group_posting_policy_valid
    CHECK (posting_policy IN ('members', 'leads'));
ALTER TABLE public."group" DROP CONSTRAINT IF EXISTS group_conduct_range;
ALTER TABLE public."group" ADD CONSTRAINT group_conduct_range
    CHECK (conduct_text IS NULL OR char_length(conduct_text) BETWEEN 1 AND 4000);
ALTER TABLE public."group" DROP CONSTRAINT IF EXISTS group_conduct_version_valid;
ALTER TABLE public."group" ADD CONSTRAINT group_conduct_version_valid
    CHECK (conduct_version >= 0);

COMMENT ON COLUMN public."group".join_policy IS
    'open: eligible members join at once while below capacity; request: a lead or admin approves; invite: only invited members join.';
COMMENT ON COLUMN public."group".conduct_version IS
    'Bumped by update_group whenever conduct_text changes; members accept the current version to join, post and RSVP.';

-- 2. membership role, conduct acceptance, invitations ---------------------------
ALTER TABLE public.group_membership ADD COLUMN IF NOT EXISTS role TEXT NOT NULL DEFAULT 'member';
ALTER TABLE public.group_membership ADD COLUMN IF NOT EXISTS conduct_version_accepted INT;
ALTER TABLE public.group_membership ADD COLUMN IF NOT EXISTS invited_by UUID
    REFERENCES public.member(id) ON DELETE RESTRICT;

ALTER TABLE public.group_membership DROP CONSTRAINT IF EXISTS group_membership_status_valid;
ALTER TABLE public.group_membership ADD CONSTRAINT group_membership_status_valid
    CHECK (status IN ('pending', 'invited', 'active', 'rejected', 'left', 'removed'));
ALTER TABLE public.group_membership DROP CONSTRAINT IF EXISTS group_membership_role_valid;
ALTER TABLE public.group_membership ADD CONSTRAINT group_membership_role_valid
    CHECK (role IN ('member', 'lead') AND (role = 'member' OR status = 'active'));

CREATE OR REPLACE FUNCTION public.group_membership_reset_role()
RETURNS TRIGGER
LANGUAGE plpgsql
SET search_path = public, pg_temp
AS $$
BEGIN
    IF NEW.status <> 'active' THEN
        NEW.role := 'member';
    END IF;
    RETURN NEW;
END;
$$;

REVOKE ALL ON FUNCTION public.group_membership_reset_role() FROM PUBLIC, anon, authenticated, service_role;

DROP TRIGGER IF EXISTS trg_group_membership_reset_role ON public.group_membership;
CREATE TRIGGER trg_group_membership_reset_role
    BEFORE UPDATE ON public.group_membership
    FOR EACH ROW EXECUTE FUNCTION public.group_membership_reset_role();

-- Helpers (owner only; called inside the definer RPCs) --------------------------
CREATE OR REPLACE FUNCTION public.group_is_lead(p_group_id UUID, p_member_id UUID)
RETURNS BOOLEAN
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
    SELECT p_member_id IS NOT NULL AND EXISTS (
        SELECT 1 FROM public.group_membership gm
        JOIN public.member m ON m.id = gm.member_id
        WHERE gm.group_id = p_group_id AND gm.member_id = p_member_id
          AND gm.status = 'active' AND gm.role = 'lead' AND m.status = 'active');
$$;

REVOKE ALL ON FUNCTION public.group_is_lead(UUID, UUID) FROM PUBLIC, anon, authenticated, service_role;

CREATE OR REPLACE FUNCTION public.group_is_full(p_group_id UUID)
RETURNS BOOLEAN
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
    SELECT g.capacity IS NOT NULL AND (
        SELECT count(*) FROM public.group_membership gm
         WHERE gm.group_id = g.id AND gm.status = 'active') >= g.capacity
    FROM public."group" g WHERE g.id = p_group_id;
$$;

REVOKE ALL ON FUNCTION public.group_is_full(UUID) FROM PUBLIC, anon, authenticated, service_role;

CREATE OR REPLACE FUNCTION public.group_member_count(p_group_id UUID)
RETURNS INT
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
    SELECT count(*)::int FROM public.group_membership
     WHERE group_id = p_group_id AND status = 'active';
$$;

REVOKE ALL ON FUNCTION public.group_member_count(UUID) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.group_member_count(UUID) TO authenticated, service_role;

-- 3. create_group / update_group ------------------------------------------------
DROP FUNCTION IF EXISTS public.group_input_error(TEXT, TEXT, NUMERIC);

CREATE OR REPLACE FUNCTION public.group_input_error(
    p_name TEXT, p_description TEXT, p_min_standing_score NUMERIC,
    p_join_policy TEXT, p_capacity INT, p_visibility TEXT, p_posting_policy TEXT,
    p_conduct_text TEXT
) RETURNS TEXT
LANGUAGE sql
IMMUTABLE
SET search_path = public, pg_temp
AS $$
    SELECT CASE
        WHEN p_name IS NULL OR char_length(btrim(p_name)) NOT BETWEEN 2 AND 100
            THEN 'A group name must be 2 to 100 characters.'
        WHEN p_description IS NOT NULL AND char_length(btrim(p_description)) > 500
            THEN 'A group description must be at most 500 characters.'
        WHEN p_min_standing_score IS NOT NULL
             AND (p_min_standing_score < 0 OR p_min_standing_score > 1000000000000)
            THEN 'The minimum standing must be empty or a number from 0 upwards.'
        WHEN p_join_policy IS NULL OR p_join_policy NOT IN ('open', 'request', 'invite')
            THEN 'Choose how members join: open, by request or by invitation.'
        WHEN p_capacity IS NOT NULL AND p_capacity NOT BETWEEN 1 AND 10000
            THEN 'The capacity must be empty or a whole number from 1 to 10000.'
        WHEN p_visibility IS NULL OR p_visibility NOT IN ('listed', 'unlisted')
            THEN 'Choose whether the group is listed or unlisted.'
        WHEN p_posting_policy IS NULL OR p_posting_policy NOT IN ('members', 'leads')
            THEN 'Choose who may post: all members or leads only.'
        WHEN p_conduct_text IS NOT NULL AND char_length(btrim(p_conduct_text)) > 4000
            THEN 'The code of conduct must be at most 4000 characters.'
    END;
$$;

REVOKE ALL ON FUNCTION public.group_input_error(TEXT, TEXT, NUMERIC, TEXT, INT, TEXT, TEXT, TEXT)
    FROM PUBLIC, anon, authenticated, service_role;

DROP FUNCTION IF EXISTS public.create_group(TEXT, TEXT, BOOLEAN, NUMERIC);

CREATE OR REPLACE FUNCTION public.create_group(
    p_name TEXT,
    p_description TEXT DEFAULT NULL,
    p_admin_only BOOLEAN DEFAULT false,
    p_min_standing_score NUMERIC DEFAULT NULL,
    p_join_policy TEXT DEFAULT 'request',
    p_capacity INT DEFAULT NULL,
    p_visibility TEXT DEFAULT 'listed',
    p_posting_policy TEXT DEFAULT 'members',
    p_conduct_text TEXT DEFAULT NULL
) RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
    v_error   TEXT;
    v_id      UUID;
    v_conduct TEXT := NULLIF(btrim(p_conduct_text), '');
BEGIN
    PERFORM public.require_gateway_request();
    IF NOT public.caller_is_admin() THEN
        RAISE EXCEPTION 'Not authorized: only administrators can manage groups'
            USING ERRCODE = 'insufficient_privilege';
    END IF;

    v_error := public.group_input_error(p_name, p_description, p_min_standing_score,
        COALESCE(p_join_policy, 'request'), p_capacity, COALESCE(p_visibility, 'listed'),
        COALESCE(p_posting_policy, 'members'), v_conduct);
    IF v_error IS NOT NULL THEN
        RAISE EXCEPTION '%', v_error USING ERRCODE = 'invalid_parameter_value';
    END IF;

    INSERT INTO public."group" (name, description, admin_only, min_standing_score, join_policy,
                                capacity, visibility, posting_policy, conduct_text, conduct_version)
    VALUES (regexp_replace(btrim(p_name), '\s+', ' ', 'g'),
            NULLIF(btrim(p_description), ''),
            COALESCE(p_admin_only, false),
            round(p_min_standing_score, 4),
            COALESCE(p_join_policy, 'request'),
            p_capacity,
            COALESCE(p_visibility, 'listed'),
            COALESCE(p_posting_policy, 'members'),
            v_conduct,
            CASE WHEN v_conduct IS NULL THEN 0 ELSE 1 END)
    RETURNING id INTO v_id;

    RETURN jsonb_build_object('success', true, 'group_id', v_id);
END;
$$;

REVOKE ALL ON FUNCTION public.create_group(TEXT, TEXT, BOOLEAN, NUMERIC, TEXT, INT, TEXT, TEXT, TEXT)
    FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.create_group(TEXT, TEXT, BOOLEAN, NUMERIC, TEXT, INT, TEXT, TEXT, TEXT)
    TO authenticated, service_role;

DROP FUNCTION IF EXISTS public.update_group(UUID, TEXT, TEXT, BOOLEAN, NUMERIC, BOOLEAN);

CREATE OR REPLACE FUNCTION public.update_group(
    p_group_id UUID,
    p_name TEXT,
    p_description TEXT,
    p_admin_only BOOLEAN,
    p_min_standing_score NUMERIC,
    p_archived BOOLEAN,
    p_join_policy TEXT,
    p_capacity INT,
    p_visibility TEXT,
    p_posting_policy TEXT,
    p_conduct_text TEXT
) RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
    v_error   TEXT;
    v_old     RECORD;
    v_conduct TEXT := NULLIF(btrim(p_conduct_text), '');
    v_version INT;
BEGIN
    PERFORM public.require_gateway_request();
    IF NOT public.caller_is_admin() THEN
        RAISE EXCEPTION 'Not authorized: only administrators can manage groups'
            USING ERRCODE = 'insufficient_privilege';
    END IF;

    v_error := public.group_input_error(p_name, p_description, p_min_standing_score,
        p_join_policy, p_capacity, p_visibility, p_posting_policy, v_conduct);
    IF v_error IS NOT NULL THEN
        RAISE EXCEPTION '%', v_error USING ERRCODE = 'invalid_parameter_value';
    END IF;
    IF p_admin_only IS NULL OR p_archived IS NULL THEN
        RAISE EXCEPTION 'admin_only and archived must be true or false'
            USING ERRCODE = 'invalid_parameter_value';
    END IF;

    SELECT archived_at, conduct_text, conduct_version INTO v_old
    FROM public."group" WHERE id = p_group_id FOR UPDATE;
    IF NOT FOUND THEN
        RAISE EXCEPTION 'Group not found' USING ERRCODE = 'no_data_found';
    END IF;

    v_version := CASE WHEN v_conduct IS DISTINCT FROM v_old.conduct_text
                      THEN v_old.conduct_version + 1 ELSE v_old.conduct_version END;

    UPDATE public."group"
    SET name = regexp_replace(btrim(p_name), '\s+', ' ', 'g'),
        description = NULLIF(btrim(p_description), ''),
        admin_only = p_admin_only,
        min_standing_score = round(p_min_standing_score, 4),
        archived_at = CASE WHEN p_archived
                           THEN COALESCE(v_old.archived_at, timezone('utc'::text, now()))
                           ELSE NULL END,
        join_policy = p_join_policy,
        capacity = p_capacity,
        visibility = p_visibility,
        posting_policy = p_posting_policy,
        conduct_text = v_conduct,
        conduct_version = v_version
    WHERE id = p_group_id;

    RETURN jsonb_build_object('success', true, 'group_id', p_group_id, 'archived', p_archived,
                              'conduct_version', v_version);
END;
$$;

REVOKE ALL ON FUNCTION public.update_group(UUID, TEXT, TEXT, BOOLEAN, NUMERIC, BOOLEAN, TEXT, INT, TEXT, TEXT, TEXT)
    FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.update_group(UUID, TEXT, TEXT, BOOLEAN, NUMERIC, BOOLEAN, TEXT, INT, TEXT, TEXT, TEXT)
    TO authenticated, service_role;

-- 4. request_to_join_group ------------------------------------------------------
DROP FUNCTION IF EXISTS public.request_to_join_group(UUID);

CREATE OR REPLACE FUNCTION public.request_to_join_group(
    p_group_id UUID,
    p_conduct_version INT DEFAULT NULL
) RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
    v_member   RECORD;
    v_group    RECORD;
    v_existing RECORD;
    v_accepted INT;
    v_status   TEXT;
    v_now      TIMESTAMPTZ := timezone('utc'::text, now());
BEGIN
    PERFORM public.require_gateway_request();
    IF auth.uid() IS NULL THEN
        RAISE EXCEPTION 'Authentication required' USING ERRCODE = 'insufficient_privilege';
    END IF;

    SELECT m.id, m.status, m.standing_score INTO v_member
    FROM public.member m WHERE m.auth_id = auth.uid() LIMIT 1;
    IF NOT FOUND THEN
        RAISE EXCEPTION 'No member record found for this user' USING ERRCODE = 'insufficient_privilege';
    END IF;
    IF v_member.status <> 'active' THEN
        RAISE EXCEPTION 'Group access is disabled for members not in active standing'
            USING ERRCODE = 'insufficient_privilege';
    END IF;
    IF v_member.standing_score < 0 THEN
        RAISE EXCEPTION 'Group access requires net-positive standing'
            USING ERRCODE = 'insufficient_privilege';
    END IF;

    PERFORM pg_advisory_xact_lock(hashtextextended('group-capacity:' || p_group_id::text, 0));

    SELECT * INTO v_group FROM public."group" WHERE id = p_group_id;
    IF NOT FOUND THEN
        RAISE EXCEPTION 'Group not found' USING ERRCODE = 'no_data_found';
    END IF;

    SELECT id, status, conduct_version_accepted INTO v_existing
    FROM public.group_membership
    WHERE group_id = p_group_id AND member_id = v_member.id
    FOR UPDATE;

    -- Code of conduct: the caller names the version they read.
    IF v_group.conduct_text IS NOT NULL THEN
        IF p_conduct_version IS DISTINCT FROM v_group.conduct_version THEN
            RAISE EXCEPTION 'Please read and accept this group''s current code of conduct.'
                USING ERRCODE = 'invalid_parameter_value';
        END IF;
        v_accepted := v_group.conduct_version;
    END IF;

    -- Already in (or waiting): only record a newly accepted code of conduct.
    IF v_existing.status IN ('active', 'pending') THEN
        IF v_accepted IS NOT NULL THEN
            UPDATE public.group_membership SET conduct_version_accepted = v_accepted
             WHERE id = v_existing.id;
        END IF;
        RETURN jsonb_build_object('success', true, 'status', v_existing.status,
            CASE WHEN v_existing.status = 'active' THEN 'already_member' ELSE 'already_requested' END, true)
            || CASE WHEN v_accepted IS NOT NULL
                    THEN jsonb_build_object('conduct_version_accepted', v_accepted) ELSE '{}'::jsonb END;
    END IF;

    IF v_group.archived_at IS NOT NULL THEN
        RAISE EXCEPTION 'This group is archived and takes no new members.'
            USING ERRCODE = 'invalid_parameter_value';
    END IF;
    IF v_group.admin_only AND NOT public.is_admin() THEN
        RAISE EXCEPTION 'This group is restricted to administrators'
            USING ERRCODE = 'insufficient_privilege';
    END IF;
    IF v_group.min_standing_score IS NOT NULL
       AND v_member.standing_score < v_group.min_standing_score THEN
        RAISE EXCEPTION 'Standing requirement for this group not met: %', v_group.min_standing_score
            USING ERRCODE = 'insufficient_privilege';
    END IF;

    IF v_existing.status = 'invited' THEN
        IF public.group_is_full(p_group_id) THEN
            RAISE EXCEPTION 'This group is full. Ask a lead to raise its capacity, or try again later.'
                USING ERRCODE = 'invalid_parameter_value';
        END IF;
        UPDATE public.group_membership
        SET status = 'active', decided_at = v_now, conduct_version_accepted = v_accepted
        WHERE id = v_existing.id;
        RETURN jsonb_build_object('success', true, 'status', 'active', 'accepted_invitation', true);
    END IF;

    IF v_group.join_policy = 'invite' THEN
        RAISE EXCEPTION 'This group is invite-only. A group lead or an administrator can invite you.'
            USING ERRCODE = 'invalid_parameter_value';
    END IF;

    -- A removed member always goes back through review.
    v_status := CASE WHEN v_group.join_policy = 'open'
                          AND v_existing.status IS DISTINCT FROM 'removed'
                          AND NOT public.group_is_full(p_group_id)
                     THEN 'active' ELSE 'pending' END;

    IF v_existing.id IS NOT NULL THEN
        UPDATE public.group_membership
        SET status = v_status, created_at = v_now,
            decided_at = CASE WHEN v_status = 'active' THEN v_now END,
            decided_by = NULL, decided_reason = NULL, invited_by = NULL,
            conduct_version_accepted = v_accepted
        WHERE id = v_existing.id;
        RETURN jsonb_build_object('success', true, 'status', v_status, 'reopened', true);
    END IF;

    INSERT INTO public.group_membership (group_id, member_id, status, decided_at, conduct_version_accepted)
    VALUES (p_group_id, v_member.id, v_status,
            CASE WHEN v_status = 'active' THEN v_now END, v_accepted);

    RETURN jsonb_build_object('success', true, 'status', v_status);
END;
$$;

REVOKE ALL ON FUNCTION public.request_to_join_group(UUID, INT) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.request_to_join_group(UUID, INT) TO authenticated, service_role;

-- 5. decide_group_membership ----------------------------------------------------
CREATE OR REPLACE FUNCTION public.decide_group_membership(p_membership_id uuid, p_action text, p_reason text DEFAULT NULL::text)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
DECLARE
    v_caller UUID := public.active_caller_member_id();
    v_admin  BOOLEAN := public.caller_is_admin();
    v_row    RECORD;
    v_status TEXT;
    v_reason TEXT := NULLIF(btrim(p_reason), '');
BEGIN
    PERFORM public.require_gateway_request();
    IF v_caller IS NULL THEN
        RAISE EXCEPTION 'Not authorized to manage group memberships'
            USING ERRCODE = 'insufficient_privilege';
    END IF;
    IF p_action IS NULL OR p_action NOT IN ('approve', 'reject', 'remove') THEN
        RAISE EXCEPTION 'Action must be approve, reject or remove'
            USING ERRCODE = 'invalid_parameter_value';
    END IF;
    IF v_reason IS NOT NULL AND char_length(v_reason) > 1000 THEN
        RAISE EXCEPTION 'The reason must be at most 1000 characters.'
            USING ERRCODE = 'invalid_parameter_value';
    END IF;

    SELECT gm.group_id, gm.status, gm.member_id INTO v_row
    FROM public.group_membership gm WHERE gm.id = p_membership_id;
    IF NOT FOUND THEN
        RAISE EXCEPTION 'Group membership not found' USING ERRCODE = 'no_data_found';
    END IF;
    -- Admins decide everything; a lead of the group approves and rejects.
    IF NOT v_admin AND (p_action = 'remove' OR NOT public.group_is_lead(v_row.group_id, v_caller)) THEN
        RAISE EXCEPTION 'Not authorized to manage this group''s memberships'
            USING ERRCODE = 'insufficient_privilege';
    END IF;
    IF v_row.member_id = v_caller THEN
        RAISE EXCEPTION 'Someone else must decide your own group membership'
            USING ERRCODE = 'insufficient_privilege';
    END IF;

    PERFORM pg_advisory_xact_lock(hashtextextended('group-capacity:' || v_row.group_id::text, 0));
    SELECT gm.status, g.archived_at INTO v_row
    FROM public.group_membership gm
    JOIN public."group" g ON g.id = gm.group_id
    WHERE gm.id = p_membership_id
    FOR UPDATE OF gm;

    IF p_action = 'remove' THEN
        IF v_row.status <> 'active' THEN
            RAISE EXCEPTION 'Only an active member can be removed (current status: %)', v_row.status
                USING ERRCODE = 'restrict_violation';
        END IF;
        v_status := 'removed';
    ELSE
        IF v_row.status <> 'pending' THEN
            RAISE EXCEPTION 'This request has already been decided (current status: %)', v_row.status
                USING ERRCODE = 'restrict_violation';
        END IF;
        IF p_action = 'approve' AND v_row.archived_at IS NOT NULL THEN
            RAISE EXCEPTION 'This group is archived and takes no new members.'
                USING ERRCODE = 'invalid_parameter_value';
        END IF;
        IF p_action = 'approve' AND public.group_is_full(
               (SELECT group_id FROM public.group_membership WHERE id = p_membership_id)) THEN
            RAISE EXCEPTION 'This group is full. Raise its capacity or wait for a place to free up.'
                USING ERRCODE = 'invalid_parameter_value';
        END IF;
        v_status := CASE WHEN p_action = 'approve' THEN 'active' ELSE 'rejected' END;
    END IF;

    UPDATE public.group_membership
    SET status = v_status,
        decided_at = timezone('utc'::text, now()),
        decided_by = v_caller,
        decided_reason = v_reason
    WHERE id = p_membership_id;

    RETURN jsonb_build_object('success', true, 'membership_id', p_membership_id, 'status', v_status);
END;
$function$;

-- 6. invite_to_group ------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.invite_to_group(p_group_id UUID, p_email TEXT)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
    v_caller   UUID := public.active_caller_member_id();
    v_admin    BOOLEAN := public.caller_is_admin();
    v_group    RECORD;
    v_email    TEXT := lower(btrim(p_email));
    v_targets  UUID[];
    v_target   UUID;
    v_existing RECORD;
    v_id       UUID;
BEGIN
    PERFORM public.require_gateway_request();
    SELECT id, archived_at INTO v_group FROM public."group" WHERE id = p_group_id;
    IF NOT FOUND THEN
        RAISE EXCEPTION 'Group not found' USING ERRCODE = 'no_data_found';
    END IF;
    IF v_caller IS NULL OR NOT (v_admin OR public.group_is_lead(p_group_id, v_caller)) THEN
        RAISE EXCEPTION 'Only this group''s leads and administrators can invite members'
            USING ERRCODE = 'insufficient_privilege';
    END IF;
    IF v_group.archived_at IS NOT NULL THEN
        RAISE EXCEPTION 'This group is archived and takes no new members.'
            USING ERRCODE = 'invalid_parameter_value';
    END IF;
    IF v_email IS NULL OR v_email !~ '^[^@\s]+@[^@\s]+\.[^@\s]+$' OR char_length(v_email) > 254 THEN
        RAISE EXCEPTION 'Enter a valid e-mail address.' USING ERRCODE = 'invalid_parameter_value';
    END IF;

    SELECT array_agg(m.id) INTO v_targets
    FROM public.member m
    LEFT JOIN auth.users u ON u.id = m.auth_id
    WHERE m.status = 'active'
      AND lower(COALESCE(u.email, m.metadata->>'email')) = v_email;
    IF v_targets IS NULL OR cardinality(v_targets) <> 1 THEN
        RAISE EXCEPTION 'No active member uses that e-mail address.'
            USING ERRCODE = 'invalid_parameter_value';
    END IF;
    v_target := v_targets[1];
    IF v_target = v_caller THEN
        RAISE EXCEPTION 'You cannot invite yourself.' USING ERRCODE = 'invalid_parameter_value';
    END IF;

    SELECT id, status INTO v_existing
    FROM public.group_membership
    WHERE group_id = p_group_id AND member_id = v_target
    FOR UPDATE;

    IF v_existing.status = 'active' THEN
        RETURN jsonb_build_object('success', true, 'membership_id', v_existing.id,
                                  'status', 'active', 'already_member', true);
    ELSIF v_existing.status = 'invited' THEN
        RETURN jsonb_build_object('success', true, 'membership_id', v_existing.id,
                                  'status', 'invited', 'already_invited', true);
    ELSIF v_existing.status = 'pending' THEN
        RAISE EXCEPTION 'This member has already asked to join. Approve the request instead.'
            USING ERRCODE = 'invalid_parameter_value';
    ELSIF v_existing.status = 'removed' AND NOT v_admin THEN
        RAISE EXCEPTION 'Only an administrator can invite back a member who was removed.'
            USING ERRCODE = 'invalid_parameter_value';
    END IF;

    IF v_existing.id IS NOT NULL THEN
        UPDATE public.group_membership
        SET status = 'invited', created_at = timezone('utc'::text, now()), invited_by = v_caller,
            decided_at = NULL, decided_by = v_caller, decided_reason = NULL,
            conduct_version_accepted = NULL
        WHERE id = v_existing.id;
        v_id := v_existing.id;
    ELSE
        INSERT INTO public.group_membership (group_id, member_id, status, invited_by, decided_by)
        VALUES (p_group_id, v_target, 'invited', v_caller, v_caller)
        RETURNING id INTO v_id;
    END IF;

    RETURN jsonb_build_object('success', true, 'membership_id', v_id, 'status', 'invited');
END;
$$;

REVOKE ALL ON FUNCTION public.invite_to_group(UUID, TEXT) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.invite_to_group(UUID, TEXT) TO authenticated, service_role;

-- 7. set_group_lead -------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.set_group_lead(p_membership_id UUID, p_lead BOOLEAN)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
    v_caller UUID;
    v_row    RECORD;
    v_role   TEXT := CASE WHEN p_lead THEN 'lead' ELSE 'member' END;
BEGIN
    PERFORM public.require_gateway_request();
    IF NOT public.caller_is_admin() THEN
        RAISE EXCEPTION 'Not authorized: only administrators can appoint group leads'
            USING ERRCODE = 'insufficient_privilege';
    END IF;
    IF p_lead IS NULL THEN
        RAISE EXCEPTION 'lead must be true or false' USING ERRCODE = 'invalid_parameter_value';
    END IF;
    v_caller := public.active_caller_member_id();

    SELECT gm.status, gm.role, gm.member_id INTO v_row
    FROM public.group_membership gm WHERE gm.id = p_membership_id FOR UPDATE;
    IF NOT FOUND THEN
        RAISE EXCEPTION 'Group membership not found' USING ERRCODE = 'no_data_found';
    END IF;
    IF v_row.member_id = v_caller THEN
        RAISE EXCEPTION 'Another administrator must change your own group role'
            USING ERRCODE = 'insufficient_privilege';
    END IF;
    IF v_row.status <> 'active' THEN
        RAISE EXCEPTION 'Only an active member can be a lead (current status: %)', v_row.status
            USING ERRCODE = 'restrict_violation';
    END IF;

    UPDATE public.group_membership SET role = v_role WHERE id = p_membership_id;

    RETURN jsonb_build_object('success', true, 'membership_id', p_membership_id, 'role', v_role,
                              'unchanged', v_row.role = v_role);
END;
$$;

REVOKE ALL ON FUNCTION public.set_group_lead(UUID, BOOLEAN) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.set_group_lead(UUID, BOOLEAN) TO authenticated, service_role;

-- leave_group: also declines an invitation --------------------------------------
CREATE OR REPLACE FUNCTION public.leave_group(p_group_id UUID)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
    v_caller   UUID;
    v_previous TEXT;
BEGIN
    PERFORM public.require_gateway_request();
    v_caller := public.current_member_id();
    IF v_caller IS NULL THEN
        RAISE EXCEPTION 'No member record found for this user' USING ERRCODE = 'insufficient_privilege';
    END IF;

    SELECT status INTO v_previous
    FROM public.group_membership
    WHERE group_id = p_group_id AND member_id = v_caller
    FOR UPDATE;

    IF NOT FOUND OR v_previous NOT IN ('pending', 'invited', 'active') THEN
        RAISE EXCEPTION 'You have no open request or membership in this group'
            USING ERRCODE = 'no_data_found';
    END IF;

    UPDATE public.group_membership
    SET status = 'left',
        decided_at = timezone('utc'::text, now()),
        decided_by = v_caller,
        decided_reason = NULL
    WHERE group_id = p_group_id AND member_id = v_caller;

    RETURN jsonb_build_object('success', true, 'group_id', p_group_id, 'status', 'left',
                              'previous_status', v_previous);
END;
$$;

-- 8. get_group_roster -----------------------------------------------------------
CREATE OR REPLACE FUNCTION public.get_group_roster(p_group_id UUID)
RETURNS JSONB
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
    v_admin  BOOLEAN := public.is_admin();
    v_caller UUID := public.active_caller_member_id();
    v_lead   BOOLEAN;
    v_manage BOOLEAN;
BEGIN
    IF NOT EXISTS (SELECT 1 FROM public."group" WHERE id = p_group_id) THEN
        RAISE EXCEPTION 'Group not found' USING ERRCODE = 'no_data_found';
    END IF;

    IF NOT v_admin AND NOT EXISTS (
        SELECT 1 FROM public.group_membership
        WHERE group_id = p_group_id AND member_id = v_caller AND status = 'active'
    ) THEN
        RAISE EXCEPTION 'Only members of this group can see who is in it'
            USING ERRCODE = 'insufficient_privilege';
    END IF;

    v_lead := public.group_is_lead(p_group_id, v_caller);
    v_manage := v_admin OR v_lead;

    RETURN jsonb_build_object(
        'group_id', p_group_id,
        'is_lead', v_lead,
        'can_manage', v_manage,
        'members', COALESCE((
            SELECT jsonb_agg(
                       jsonb_build_object(
                           'member_id', m.id,
                           'full_name', m.metadata->>'full_name',
                           'joined_at', COALESCE(gm.decided_at, gm.created_at),
                           'role', gm.role,
                           'is_self', m.id = v_caller
                       ) || CASE WHEN v_manage
                                 THEN jsonb_build_object('membership_id', gm.id)
                                 ELSE '{}'::jsonb END
                       ORDER BY gm.role DESC, COALESCE(gm.decided_at, gm.created_at), m.id)
            FROM public.group_membership gm
            JOIN public.member m ON m.id = gm.member_id
            WHERE gm.group_id = p_group_id AND gm.status = 'active' AND m.status = 'active'
        ), '[]'::jsonb),
        'pending', CASE WHEN v_manage THEN COALESCE((
            SELECT jsonb_agg(jsonb_build_object(
                       'membership_id', gm.id, 'member_id', m.id,
                       'full_name', m.metadata->>'full_name', 'requested_at', gm.created_at,
                       'is_self', m.id = v_caller)
                   ORDER BY gm.created_at, gm.id)
            FROM public.group_membership gm
            JOIN public.member m ON m.id = gm.member_id
            WHERE gm.group_id = p_group_id AND gm.status = 'pending'
        ), '[]'::jsonb) ELSE '[]'::jsonb END,
        'invited', CASE WHEN v_manage THEN COALESCE((
            SELECT jsonb_agg(jsonb_build_object(
                       'membership_id', gm.id, 'member_id', m.id,
                       'full_name', m.metadata->>'full_name', 'invited_at', gm.created_at)
                   ORDER BY gm.created_at, gm.id)
            FROM public.group_membership gm
            JOIN public.member m ON m.id = gm.member_id
            WHERE gm.group_id = p_group_id AND gm.status = 'invited'
        ), '[]'::jsonb) ELSE '[]'::jsonb END
    );
END;
$$;

REVOKE ALL ON FUNCTION public.get_group_roster(UUID) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.get_group_roster(UUID) TO authenticated, service_role;

NOTIFY pgrst, 'reload schema';
