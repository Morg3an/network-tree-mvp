-- =============================================================================
-- GROUPS: ADMIN CATALOGUE, LEAVING, REMOVAL, ROSTER
--
-- Groups are practice areas (communities by skill). They are not part of the
-- financial ledger: joining, leaving or running a group never mints, moves or
-- voids reward points (AGENTS.md §9.2).
--
-- 1. group.archived_at: an archived group takes no new requests or approvals;
--    existing members keep their membership and the roster.
-- 2. group_membership.status gains 'left' (the member withdrew a request or
--    left) and 'removed' (an admin removed an active member). Every
--    non-pending, non-active row can be re-opened by a new request.
-- 3. create_group / update_group (admin, gated): the catalogue is managed
--    through the gateway instead of owner SQL. update_group takes the whole
--    value; changing a requirement never ejects existing members.
-- 4. request_to_join_group (re-emitted): admins may request admin-only groups;
--    archived groups refuse (22023); the existing row is read FOR UPDATE.
-- 5. decide_group_membership (re-emitted): approve/reject only a pending
--    request, remove only an active member (else 23001); the row is read FOR
--    UPDATE; approving into an archived group → 22023; an admin never decides
--    their own membership (42501 after the admin check → 409 maker_checker).
-- 6. leave_group (gated): the caller withdraws a pending request or leaves.
-- 7. get_group_roster (read, not gated): active members of a group, for admins
--    and the group's own active members only (42501 otherwise).
--
-- Detection query (read-only, after the push; expect 0 rows):
--   SELECT 'ungated_rpc' AS check, p.proname::text AS ref FROM pg_proc p
--     JOIN pg_namespace n ON n.oid = p.pronamespace
--    WHERE n.nspname = 'public'
--      AND p.proname IN ('create_group','update_group','leave_group',
--                        'request_to_join_group','decide_group_membership')
--      AND pg_get_functiondef(p.oid) NOT LIKE '%require_gateway_request()%'
--   UNION ALL
--   SELECT 'self_decided', gm.id::text FROM public.group_membership gm
--    WHERE gm.decided_by = gm.member_id AND gm.status IN ('active','rejected','removed')
--      AND gm.decided_at >= '2026-12-03'
--   UNION ALL
--   SELECT 'anon_roster', 'get_group_roster'
--    WHERE has_function_privilege('anon', 'public.get_group_roster(uuid)', 'EXECUTE');
--
-- Idempotent.
-- =============================================================================

-- 1. archived_at ---------------------------------------------------------------
ALTER TABLE public."group" ADD COLUMN IF NOT EXISTS archived_at TIMESTAMPTZ;

COMMENT ON COLUMN public."group".archived_at IS
    'Set by update_group(..., p_archived => true). An archived group takes no new join requests or approvals.';

-- 2. membership statuses -------------------------------------------------------
ALTER TABLE public.group_membership
    DROP CONSTRAINT IF EXISTS group_membership_status_valid;
ALTER TABLE public.group_membership
    ADD CONSTRAINT group_membership_status_valid
    CHECK (status IN ('pending', 'active', 'rejected', 'left', 'removed'));

-- 3. create_group / update_group ------------------------------------------------
CREATE OR REPLACE FUNCTION public.group_input_error(
    p_name TEXT, p_description TEXT, p_min_standing_score NUMERIC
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
    END;
$$;

REVOKE ALL ON FUNCTION public.group_input_error(TEXT, TEXT, NUMERIC)
    FROM PUBLIC, anon, authenticated, service_role;

CREATE OR REPLACE FUNCTION public.create_group(
    p_name TEXT,
    p_description TEXT DEFAULT NULL,
    p_admin_only BOOLEAN DEFAULT false,
    p_min_standing_score NUMERIC DEFAULT NULL
) RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
    v_error TEXT;
    v_id    UUID;
BEGIN
    PERFORM public.require_gateway_request();
    IF NOT public.caller_is_admin() THEN
        RAISE EXCEPTION 'Not authorized: only administrators can manage groups'
            USING ERRCODE = 'insufficient_privilege';
    END IF;

    v_error := public.group_input_error(p_name, p_description, p_min_standing_score);
    IF v_error IS NOT NULL THEN
        RAISE EXCEPTION '%', v_error USING ERRCODE = 'invalid_parameter_value';
    END IF;

    INSERT INTO public."group" (name, description, admin_only, min_standing_score)
    VALUES (regexp_replace(btrim(p_name), '\s+', ' ', 'g'),
            NULLIF(btrim(p_description), ''),
            COALESCE(p_admin_only, false),
            round(p_min_standing_score, 4))
    RETURNING id INTO v_id;

    RETURN jsonb_build_object('success', true, 'group_id', v_id);
END;
$$;

REVOKE ALL ON FUNCTION public.create_group(TEXT, TEXT, BOOLEAN, NUMERIC)
    FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.create_group(TEXT, TEXT, BOOLEAN, NUMERIC)
    TO authenticated, service_role;

CREATE OR REPLACE FUNCTION public.update_group(
    p_group_id UUID,
    p_name TEXT,
    p_description TEXT,
    p_admin_only BOOLEAN,
    p_min_standing_score NUMERIC,
    p_archived BOOLEAN
) RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
    v_error    TEXT;
    v_archived TIMESTAMPTZ;
BEGIN
    PERFORM public.require_gateway_request();
    IF NOT public.caller_is_admin() THEN
        RAISE EXCEPTION 'Not authorized: only administrators can manage groups'
            USING ERRCODE = 'insufficient_privilege';
    END IF;

    v_error := public.group_input_error(p_name, p_description, p_min_standing_score);
    IF v_error IS NOT NULL THEN
        RAISE EXCEPTION '%', v_error USING ERRCODE = 'invalid_parameter_value';
    END IF;
    IF p_admin_only IS NULL OR p_archived IS NULL THEN
        RAISE EXCEPTION 'admin_only and archived must be true or false'
            USING ERRCODE = 'invalid_parameter_value';
    END IF;

    SELECT archived_at INTO v_archived
    FROM public."group" WHERE id = p_group_id FOR UPDATE;
    IF NOT FOUND THEN
        RAISE EXCEPTION 'Group not found' USING ERRCODE = 'no_data_found';
    END IF;

    UPDATE public."group"
    SET name = regexp_replace(btrim(p_name), '\s+', ' ', 'g'),
        description = NULLIF(btrim(p_description), ''),
        admin_only = p_admin_only,
        min_standing_score = round(p_min_standing_score, 4),
        archived_at = CASE WHEN p_archived
                           THEN COALESCE(v_archived, timezone('utc'::text, now()))
                           ELSE NULL END
    WHERE id = p_group_id;

    RETURN jsonb_build_object('success', true, 'group_id', p_group_id, 'archived', p_archived);
END;
$$;

REVOKE ALL ON FUNCTION public.update_group(UUID, TEXT, TEXT, BOOLEAN, NUMERIC, BOOLEAN)
    FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.update_group(UUID, TEXT, TEXT, BOOLEAN, NUMERIC, BOOLEAN)
    TO authenticated, service_role;

-- 4. request_to_join_group ------------------------------------------------------
CREATE OR REPLACE FUNCTION public.request_to_join_group(p_group_id uuid)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
DECLARE
    v_member RECORD;
    v_group  RECORD;
    v_existing TEXT;
BEGIN
    PERFORM public.require_gateway_request();
    IF auth.uid() IS NULL THEN
        RAISE EXCEPTION 'Authentication required' USING ERRCODE = 'insufficient_privilege';
    END IF;

    SELECT m.id, m.status, m.standing_score INTO v_member
    FROM public.member m
    WHERE m.auth_id = auth.uid()
    LIMIT 1;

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

    SELECT * INTO v_group FROM public."group" WHERE id = p_group_id;
    IF NOT FOUND THEN
        RAISE EXCEPTION 'Group not found' USING ERRCODE = 'no_data_found';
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

    SELECT status INTO v_existing
    FROM public.group_membership
    WHERE group_id = p_group_id AND member_id = v_member.id
    FOR UPDATE;

    IF FOUND THEN
        IF v_existing = 'active' THEN
            RETURN jsonb_build_object('success', true, 'status', 'active', 'already_member', true);
        ELSIF v_existing = 'pending' THEN
            RETURN jsonb_build_object('success', true, 'status', 'pending', 'already_requested', true);
        END IF;
        -- rejected / left / removed: re-open the request for admin review.
        UPDATE public.group_membership
        SET status = 'pending', created_at = timezone('utc'::text, now()),
            decided_at = NULL, decided_by = NULL, decided_reason = NULL
        WHERE group_id = p_group_id AND member_id = v_member.id;
        RETURN jsonb_build_object('success', true, 'status', 'pending', 'reopened', true);
    END IF;

    INSERT INTO public.group_membership (group_id, member_id, status)
    VALUES (p_group_id, v_member.id, 'pending')
    ON CONFLICT ON CONSTRAINT group_membership_unique DO NOTHING;

    RETURN jsonb_build_object('success', true, 'status', 'pending');
END;
$function$;

-- 5. decide_group_membership ----------------------------------------------------
CREATE OR REPLACE FUNCTION public.decide_group_membership(p_membership_id uuid, p_action text, p_reason text DEFAULT NULL::text)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
DECLARE
    v_caller UUID;
    v_row    RECORD;
    v_status TEXT;
    v_reason TEXT := NULLIF(btrim(p_reason), '');
BEGIN
    PERFORM public.require_gateway_request();
    IF NOT public.caller_is_admin() THEN
        RAISE EXCEPTION 'Not authorized: only administrators can manage group memberships'
            USING ERRCODE = 'insufficient_privilege';
    END IF;
    v_caller := public.active_caller_member_id();

    IF p_action IS NULL OR p_action NOT IN ('approve', 'reject', 'remove') THEN
        RAISE EXCEPTION 'Action must be approve, reject or remove'
            USING ERRCODE = 'invalid_parameter_value';
    END IF;
    IF v_reason IS NOT NULL AND char_length(v_reason) > 1000 THEN
        RAISE EXCEPTION 'The reason must be at most 1000 characters.'
            USING ERRCODE = 'invalid_parameter_value';
    END IF;

    SELECT gm.status, gm.member_id, g.archived_at INTO v_row
    FROM public.group_membership gm
    JOIN public."group" g ON g.id = gm.group_id
    WHERE gm.id = p_membership_id
    FOR UPDATE OF gm;

    IF NOT FOUND THEN
        RAISE EXCEPTION 'Group membership not found' USING ERRCODE = 'no_data_found';
    END IF;
    IF v_row.member_id = v_caller THEN
        RAISE EXCEPTION 'Another administrator must decide your own group membership'
            USING ERRCODE = 'insufficient_privilege';
    END IF;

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
        v_status := CASE WHEN p_action = 'approve' THEN 'active' ELSE 'rejected' END;
    END IF;

    UPDATE public.group_membership
    SET status = v_status,
        decided_at = timezone('utc'::text, now()),
        decided_by = v_caller,
        decided_reason = v_reason
    WHERE id = p_membership_id;

    RETURN jsonb_build_object(
        'success', true,
        'membership_id', p_membership_id,
        'status', v_status
    );
END;
$function$;

-- 6. leave_group ----------------------------------------------------------------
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

    IF NOT FOUND OR v_previous NOT IN ('pending', 'active') THEN
        RAISE EXCEPTION 'You have no open request or membership in this group'
            USING ERRCODE = 'no_data_found';
    END IF;

    UPDATE public.group_membership
    SET status = 'left',
        decided_at = timezone('utc'::text, now()),
        decided_by = v_caller,
        decided_reason = NULL
    WHERE group_id = p_group_id AND member_id = v_caller;

    RETURN jsonb_build_object(
        'success', true,
        'group_id', p_group_id,
        'status', 'left',
        'previous_status', v_previous
    );
END;
$$;

REVOKE ALL ON FUNCTION public.leave_group(UUID) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.leave_group(UUID) TO authenticated, service_role;

-- 7. get_group_roster -----------------------------------------------------------
CREATE OR REPLACE FUNCTION public.get_group_roster(p_group_id UUID)
RETURNS JSONB
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
    v_admin BOOLEAN := public.is_admin();
    v_caller UUID := public.active_caller_member_id();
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

    RETURN jsonb_build_object(
        'group_id', p_group_id,
        'members', COALESCE((
            SELECT jsonb_agg(
                       jsonb_build_object(
                           'member_id', m.id,
                           'full_name', m.metadata->>'full_name',
                           'joined_at', COALESCE(gm.decided_at, gm.created_at),
                           'is_self', m.id = v_caller
                       ) || CASE WHEN v_admin
                                 THEN jsonb_build_object('membership_id', gm.id)
                                 ELSE '{}'::jsonb END
                       ORDER BY COALESCE(gm.decided_at, gm.created_at), m.id)
            FROM public.group_membership gm
            JOIN public.member m ON m.id = gm.member_id
            WHERE gm.group_id = p_group_id
              AND gm.status = 'active'
              AND m.status = 'active'
        ), '[]'::jsonb)
    );
END;
$$;

REVOKE ALL ON FUNCTION public.get_group_roster(UUID) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.get_group_roster(UUID) TO authenticated, service_role;

NOTIFY pgrst, 'reload schema';
