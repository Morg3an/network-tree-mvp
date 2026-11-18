-- =============================================================================
-- 20261113000000_phase6_gateway_cutover.sql — Phase 6: the gateway is the only
-- client path into the ledger.
--
-- Since Phase 5 the frontend reaches every table and RPC through the Node
-- gateway (/v1). The browser no longer calls PostgREST or the Edge Functions.
-- This migration closes the PostgREST surface in the database itself. The
-- hosted Data API should also be switched off; that is a dashboard setting,
-- not SQL.
--
--   1. public.require_gateway_request(): raises 42501 unless the transaction
--      carries app.gateway_request = 'on'. The gateway's withUser()/withAnon()
--      set it transaction-locally; a PostgREST request cannot. It is PERFORMed
--      first in every client-callable write RPC and in the two public
--      invitation RPCs:
--        activate_member, confirm_value_event, create_invitation,
--        decide_group_membership, decide_sanction, flag_member, grant_admin,
--        process_redemption_request, reactivate_member, record_skill_vouch,
--        redeem_invitation, request_redemption, request_to_join_group,
--        revoke_admin, revoke_member, suspend_member, update_rule_config,
--        validate_invitation_token.
--      (submit_opportunity, queue_invitation_email and the idempotency pair
--      already check the marker inline.) The bodies below are the previous
--      definitions verbatim plus that one line. CREATE OR REPLACE keeps the
--      owner and the existing EXECUTE grants. Read RPCs (get_network,
--      get_dashboard_summary, get_value_event_detail, get_skill_vouches,
--      get_active_rules, open_sanctions) and the RLS helpers (is_admin,
--      current_member_id, active_caller_member_id, caller_is_admin,
--      active_currency) are NOT gated: they only return what the caller may
--      already see, and the helpers run inside RLS policies.
--   2. opportunity_tracker: INSERT and UPDATE revoked from authenticated (the
--      browser staging insert is gone; submit_opportunity is the intake).
--   3. anon loses every table and sequence privilege in public (no anon policy
--      exists; the public join routes use definer RPCs). anon and
--      authenticated lose TRUNCATE, REFERENCES, TRIGGER and (PG17) MAINTAIN on
--      every public relation, and every sequence privilege (all inserts that
--      use a sequence run in definer functions as the owner).
--   4. EXECUTE revoked from PUBLIC and anon: get_network(),
--      active_caller_member_id(), caller_is_admin(). The K4 allowlist of
--      anon-executable definer functions is now validate_invitation_token and
--      redeem_invitation only (both marker-gated).
--   5. vouch_for_skill(uuid) (legacy, superseded by record_skill_vouch): EXECUTE
--      revoked from PUBLIC, anon, authenticated, service_role.
--
-- Not changed on purpose: authenticated keeps SELECT on the tables and views
-- the gateway reads under RLS (the gateway runs as authenticated through SET
-- ROLE, so revoking those grants would break it; switch the Data API off
-- instead). service_role grants are unchanged (the gateway never uses that
-- key; the Edge Functions that did are deleted in Phase 6).
--
-- Detection query (read-only, after the push): client write RPCs without the
-- guard → expect 0 rows.
--   SELECT p.proname FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
--   WHERE n.nspname = 'public' AND p.proname IN ('activate_member','confirm_value_event',
--     'create_invitation','decide_group_membership','decide_sanction','flag_member',
--     'grant_admin','process_redemption_request','reactivate_member','record_skill_vouch',
--     'redeem_invitation','request_redemption','request_to_join_group','revoke_admin',
--     'revoke_member','suspend_member','update_rule_config','validate_invitation_token')
--   AND pg_get_functiondef(p.oid) NOT LIKE '%require_gateway_request()%';
--
-- Rollout: push this only once the production frontend runs with VITE_API_URL
-- (every write through /v1). A frontend still on PostgREST gets 403 on every
-- write. Idempotent.
-- =============================================================================

-- 1. The guard -----------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.require_gateway_request()
RETURNS void
LANGUAGE plpgsql
STABLE
SET search_path = public, pg_temp
AS $$
BEGIN
    IF current_setting('app.gateway_request', true) IS DISTINCT FROM 'on' THEN
        RAISE EXCEPTION 'This action is only available through the API gateway'
            USING ERRCODE = 'insufficient_privilege';
    END IF;
END;
$$;

-- Only the owner calls it (from inside the definer RPCs below).
REVOKE ALL ON FUNCTION public.require_gateway_request() FROM PUBLIC, anon, authenticated, service_role;

COMMENT ON FUNCTION public.require_gateway_request() IS
    'Phase 6: 42501 unless app.gateway_request = on (set by the gateway transaction). Called first in every client write RPC.';

-- activate_member
CREATE OR REPLACE FUNCTION public.activate_member(p_member_id uuid)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
DECLARE
    v_caller_member_id UUID;
    v_target           RECORD;
BEGIN
    PERFORM public.require_gateway_request();  -- Phase 6 (20261113000000)
    IF auth.uid() IS NULL THEN
        RAISE EXCEPTION 'Authentication required' USING ERRCODE = 'insufficient_privilege';
    END IF;

    SELECT id INTO v_caller_member_id
    FROM public.member
    WHERE auth_id = auth.uid() AND status = 'active';

    IF v_caller_member_id IS NULL THEN
        RAISE EXCEPTION 'No active member record found for this user'
            USING ERRCODE = 'insufficient_privilege';
    END IF;

    -- Admin-only: both the authorization and the target lookup must be
    -- admin-gated so non-admins cannot probe member UUIDs for existence.
    IF NOT public.is_admin() THEN
        RAISE EXCEPTION
            'Not authorized: only administrators can activate members'
            USING ERRCODE = 'insufficient_privilege';
    END IF;

    SELECT * INTO v_target
    FROM public.member
    WHERE id = p_member_id;

    IF NOT FOUND THEN
        RAISE EXCEPTION 'Member not found' USING ERRCODE = 'no_data_found';
    END IF;

    IF v_target.status <> 'pending' THEN
        RAISE EXCEPTION 'Member is not pending activation (status: %)',
            v_target.status
            USING ERRCODE = 'invalid_parameter_value';
    END IF;

    UPDATE public.member
    SET status = 'active'
    WHERE id = p_member_id;

    -- Signal append (idempotent); ledger stays append-only.
    INSERT INTO public.identity_signal (member_id, signal, source)
    VALUES (p_member_id, 'member_activated', 'admin')
    ON CONFLICT (member_id, signal) DO NOTHING;

    RETURN jsonb_build_object(
        'success', true,
        'member_id', p_member_id,
        'status', 'active',
        'activated_by', v_caller_member_id
    );
END;
$function$;

-- confirm_value_event
CREATE OR REPLACE FUNCTION public.confirm_value_event(event_id uuid)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
DECLARE
    v_caller_auth_id   UUID;
    v_caller_member_id UUID;
    v_caller_is_admin  BOOLEAN;
    v_event            public.value_event%ROWTYPE;
    v_slot             TEXT;
    v_rows             INT;
    v_signatures       INT;
    v_reward_shares    INT := 0;
    v_already_signed   BOOLEAN;
BEGIN
    PERFORM public.require_gateway_request();  -- Phase 6 (20261113000000)
    v_caller_auth_id := auth.uid();
    IF v_caller_auth_id IS NULL THEN
        RAISE EXCEPTION 'Authentication required' USING ERRCODE = 'insufficient_privilege';
    END IF;

    SELECT id INTO v_caller_member_id
    FROM public.member
    WHERE auth_id = v_caller_auth_id AND status = 'active';

    IF v_caller_member_id IS NULL THEN
        RAISE EXCEPTION 'No active member record found for this user'
            USING ERRCODE = 'insufficient_privilege';
    END IF;

    v_caller_is_admin := public.is_admin();

    -- Authorization read. Not-found and not-authorized are indistinguishable
    -- (SECURITY DEFINER must not become an existence oracle).
    SELECT * INTO v_event FROM public.value_event WHERE id = event_id;

    IF NOT FOUND
       OR (
            NOT v_caller_is_admin
            AND v_event.approver_1_id IS DISTINCT FROM v_caller_member_id
            AND v_event.approver_2_id IS DISTINCT FROM v_caller_member_id
       ) THEN
        RAISE EXCEPTION
            'Not authorized: only administrators or designated approvers can sign off value events'
            USING ERRCODE = 'insufficient_privilege';
    END IF;

    -- Re-read under a row lock (FOR UPDATE does not fire the append-only
    -- UPDATE trigger). Slots only ever go NULL → member, so a designated
    -- caller stays authorized after the re-read.
    SELECT * INTO v_event FROM public.value_event WHERE id = event_id FOR UPDATE;

    IF v_event.actor_id = v_caller_member_id THEN
        RAISE EXCEPTION 'You cannot approve your own value event'
            USING ERRCODE = 'restrict_violation';
    END IF;

    IF v_event.status = 'rejected' THEN
        RAISE EXCEPTION 'This value event was rejected and cannot be signed off'
            USING ERRCODE = 'restrict_violation';
    END IF;

    IF v_event.status = 'confirmed' THEN
        RETURN jsonb_build_object(
            'success', true,
            'message', 'This event is already fully confirmed',
            'event_id', event_id,
            'fully_confirmed', true,
            'reward_shares_created', 0
        );
    END IF;

    v_already_signed := EXISTS (
        SELECT 1 FROM public.value_event_approval
        WHERE value_event_id = event_id AND approver_id = v_caller_member_id);

    IF NOT v_already_signed THEN
        IF v_event.approver_1_id = v_caller_member_id THEN
            v_slot := 'approver_1_id';
        ELSIF v_event.approver_2_id = v_caller_member_id THEN
            v_slot := 'approver_2_id';
        ELSIF NOT v_caller_is_admin THEN
            -- Unreachable after the authorization check; kept fail-closed.
            RAISE EXCEPTION
                'Not authorized: only administrators or designated approvers can sign off value events'
                USING ERRCODE = 'insufficient_privilege';
        ELSIF v_event.approver_1_id IS NULL THEN
            v_slot := 'approver_1_id';
        ELSIF v_event.approver_2_id IS NULL THEN
            v_slot := 'approver_2_id';
        ELSE
            RAISE EXCEPTION
                'Both approver slots are reserved for other designated approvers'
                USING ERRCODE = 'insufficient_privilege';
        END IF;

        -- Fill the slot when it is still open (admin path). Designated slots
        -- already hold the caller and need no UPDATE.
        IF (v_slot = 'approver_1_id' AND v_event.approver_1_id IS NULL)
           OR (v_slot = 'approver_2_id' AND v_event.approver_2_id IS NULL) THEN
            PERFORM set_config('app.ledger_internal_write', 'on', true);
            IF v_slot = 'approver_1_id' THEN
                UPDATE public.value_event SET approver_1_id = v_caller_member_id
                WHERE id = event_id AND approver_1_id IS NULL;
            ELSE
                UPDATE public.value_event SET approver_2_id = v_caller_member_id
                WHERE id = event_id AND approver_2_id IS NULL;
            END IF;
            GET DIAGNOSTICS v_rows = ROW_COUNT;
            IF v_rows = 0 THEN
                RAISE EXCEPTION 'Concurrent update detected: the approver slot was filled during approval. No change made.'
                    USING ERRCODE = 'serialization_failure';
            END IF;
        END IF;

        INSERT INTO public.value_event_approval (
            value_event_id, approver_id, approval_slot, approval_type
        ) VALUES (
            event_id, v_caller_member_id, v_slot,
            CASE WHEN v_caller_is_admin THEN 'admin' ELSE 'designated' END
        );
    END IF;

    -- Signatures = approval rows whose signer holds the matching slot.
    SELECT count(DISTINCT a.approver_id) INTO v_signatures
    FROM public.value_event_approval a
    JOIN public.value_event ve ON ve.id = a.value_event_id
    WHERE a.value_event_id = event_id
      AND (   (a.approval_slot = 'approver_1_id' AND a.approver_id = ve.approver_1_id)
           OR (a.approval_slot = 'approver_2_id' AND a.approver_id = ve.approver_2_id));

    IF v_signatures >= 2 THEN
        PERFORM set_config('app.ledger_internal_write', 'on', true);
        UPDATE public.value_event SET status = 'confirmed'
        WHERE id = event_id AND status = 'pending_confirmation';
        GET DIAGNOSTICS v_rows = ROW_COUNT;
        IF v_rows > 0 THEN
            -- Shares minted in the same transaction as the final sign-off.
            v_reward_shares := public.create_reward_shares_for_event(event_id);
        END IF;
    END IF;

    IF v_already_signed THEN
        RETURN jsonb_build_object(
            'success', true,
            'message', 'You have already approved this event',
            'event_id', event_id,
            'already_approved', true,
            'fully_confirmed', v_signatures >= 2,
            'reward_shares_created', v_reward_shares
        );
    END IF;

    RETURN jsonb_build_object(
        'success', true,
        'message', 'Value event approved successfully',
        'event_id', event_id,
        'approved_as', v_slot,
        'approved_by', v_caller_member_id,
        'fully_confirmed', v_signatures >= 2,
        'reward_shares_created', v_reward_shares
    );
END;
$function$;

-- create_invitation
CREATE OR REPLACE FUNCTION public.create_invitation(p_email text)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'extensions', 'pg_temp'
AS $function$
DECLARE
    v_caller      UUID;
    v_raw_token   TEXT;
    v_token_hash  TEXT;
    v_expires_at  TIMESTAMPTZ;
    v_id          UUID;
    v_email       TEXT := lower(btrim(p_email));
BEGIN
    PERFORM public.require_gateway_request();  -- Phase 6 (20261113000000)
    -- Authentication + active member
    IF auth.uid() IS NULL THEN
        RAISE EXCEPTION 'Authentication required' USING ERRCODE = 'insufficient_privilege';
    END IF;

    SELECT id INTO v_caller FROM public.member
    WHERE auth_id = auth.uid() AND status = 'active';
    IF v_caller IS NULL THEN
        RAISE EXCEPTION 'No active member record found for this user'
            USING ERRCODE = 'insufficient_privilege';
    END IF;

    IF v_email !~* '^[^@\s]+@[^@\s]+\.[^@\s]+$' THEN
        RAISE EXCEPTION 'Invalid email address' USING ERRCODE = 'invalid_text_representation';
    END IF;

    -- 32 random bytes → 43 url-safe chars (base64 with +/ → -_ and padding stripped)
    v_raw_token  := translate(encode(gen_random_bytes(32), 'base64'), '+/=', '-_');
    v_token_hash := encode(digest(v_raw_token, 'sha256'), 'hex');

    INSERT INTO public.invitation (inviter_id, token_hash, email)
    VALUES (v_caller, v_token_hash, v_email)
    RETURNING id, expires_at INTO v_id, v_expires_at;

    RETURN jsonb_build_object(
        'invitation_id', v_id,
        'token', v_raw_token,           -- shown once to the inviter
        'email', v_email,
        'expires_at', v_expires_at
    );
END;
$function$;

-- decide_group_membership
CREATE OR REPLACE FUNCTION public.decide_group_membership(p_membership_id uuid, p_action text, p_reason text DEFAULT NULL::text)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
DECLARE
    v_caller UUID;
    v_current TEXT;
BEGIN
    PERFORM public.require_gateway_request();  -- Phase 6 (20261113000000)
    IF auth.uid() IS NULL THEN
        RAISE EXCEPTION 'Authentication required' USING ERRCODE = 'insufficient_privilege';
    END IF;

    SELECT id INTO v_caller
    FROM public.member
    WHERE auth_id = auth.uid() AND status = 'active';

    IF v_caller IS NULL OR NOT public.is_admin() THEN
        RAISE EXCEPTION 'Not authorized: only administrators can manage group memberships'
            USING ERRCODE = 'insufficient_privilege';
    END IF;

    IF p_action NOT IN ('approve', 'reject') THEN
        RAISE EXCEPTION 'Action must be approve or reject' USING ERRCODE = 'invalid_parameter_value';
    END IF;

    SELECT status INTO v_current
    FROM public.group_membership
    WHERE id = p_membership_id;

    IF NOT FOUND THEN
        RAISE EXCEPTION 'Group membership not found' USING ERRCODE = 'no_data_found';
    END IF;
    IF v_current = 'active' THEN
        RAISE EXCEPTION 'Membership already approved' USING ERRCODE = 'restrict_violation';
    END IF;

    UPDATE public.group_membership
    SET status = CASE WHEN p_action = 'approve' THEN 'active' ELSE 'rejected' END,
        decided_at = timezone('utc'::text, now()),
        decided_by = v_caller,
        decided_reason = p_reason
    WHERE id = p_membership_id;

    RETURN jsonb_build_object(
        'success', true,
        'membership_id', p_membership_id,
        'status', CASE WHEN p_action = 'approve' THEN 'active' ELSE 'rejected' END
    );
END;
$function$;

-- decide_sanction
CREATE OR REPLACE FUNCTION public.decide_sanction(p_sanction_id uuid, p_uphold boolean)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
DECLARE
    v_caller UUID;
    v_s      RECORD;
    v_state  TEXT;
BEGIN
    PERFORM public.require_gateway_request();  -- Phase 6 (20261113000000)
    IF NOT public.caller_is_admin() THEN
        PERFORM public.active_caller_member_id();
        RAISE EXCEPTION
            'Not authorized: only administrators can decide sanctions'
            USING ERRCODE = 'insufficient_privilege';
    END IF;

    v_caller := public.active_caller_member_id();

    SELECT * INTO v_s FROM public.sanction WHERE id = p_sanction_id;
    IF NOT FOUND THEN
        RAISE EXCEPTION 'Sanction not found' USING ERRCODE = 'no_data_found';
    END IF;
    IF v_s.state <> 'raised' THEN
        RAISE EXCEPTION 'Sanction has already been decided (state: %)', v_s.state
            USING ERRCODE = 'invalid_parameter_value';
    END IF;

    -- Maker-checker, enforced at data level too (sanction_raiser_not_decider).
    IF v_s.raised_by = v_caller THEN
        RAISE EXCEPTION
            'Maker-checker: the raiser of a sanction cannot decide it'
            USING ERRCODE = 'restrict_violation';
    END IF;

    v_state := CASE WHEN p_uphold THEN 'upheld' ELSE 'dismissed' END;

    PERFORM set_config('app.ledger_internal_write', 'on', true);
    UPDATE public.sanction
    SET state = v_state,
        decided_by = v_caller,
        decided_at = timezone('utc'::text, now())
    WHERE id = p_sanction_id AND state = 'raised';

    IF NOT FOUND THEN
        RAISE EXCEPTION 'Sanction was decided concurrently' USING ERRCODE = 'serialization_failure';
    END IF;

    RETURN jsonb_build_object(
        'success', true,
        'sanction_id', p_sanction_id,
        'state', v_state,
        'decided_by', v_caller
    );
END;
$function$;

-- flag_member
CREATE OR REPLACE FUNCTION public.flag_member(p_member_id uuid, p_reason text)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
DECLARE
    v_caller    UUID;
    v_target    RECORD;
    v_open      INT;
    v_id        UUID;
BEGIN
    PERFORM public.require_gateway_request();  -- Phase 6 (20261113000000)
    v_caller := public.active_caller_member_id();

    IF p_member_id IS NULL OR p_member_id = v_caller THEN
        RAISE EXCEPTION 'A member cannot flag themselves'
            USING ERRCODE = 'restrict_violation';
    END IF;

    IF p_reason IS NULL OR length(btrim(p_reason)) < 10 THEN
        RAISE EXCEPTION 'A reason of at least 10 characters is required'
            USING ERRCODE = 'invalid_parameter_value';
    END IF;

    -- Target visibility for non-admins: RLS limits member access to
    -- own-record + admin rows. A non-flagger still must NOT be able to
    -- probe arbitrary member ids → resolve via the same visibility.
    SELECT * INTO v_target FROM public.member WHERE id = p_member_id;

    IF NOT FOUND THEN
        RAISE EXCEPTION 'Target member not found' USING ERRCODE = 'no_data_found';
    END IF;

    IF v_target.status <> 'active' THEN
        RAISE EXCEPTION 'Sanctions can only be raised against active members (status: %)',
            v_target.status
            USING ERRCODE = 'invalid_parameter_value';
    END IF;

    -- One open sanction outstanding per member at a time.
    SELECT count(*) INTO v_open
    FROM public.sanction
    WHERE member_id = p_member_id AND state = 'raised';
    IF v_open > 0 THEN
        RAISE EXCEPTION 'An open sanction already exists for this member'
            USING ERRCODE = 'unique_violation';
    END IF;

    INSERT INTO public.sanction (member_id, reason, raised_by)
    VALUES (p_member_id, btrim(p_reason), v_caller)
    RETURNING id INTO v_id;

    RETURN jsonb_build_object(
        'success', true,
        'sanction_id', v_id,
        'member_id', p_member_id,
        'state', 'raised',
        'raised_by', v_caller
    );
END;
$function$;

-- grant_admin
CREATE OR REPLACE FUNCTION public.grant_admin(p_member_id uuid)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
DECLARE
    v_caller_member_id UUID;
    v_target_status    TEXT;
BEGIN
    PERFORM public.require_gateway_request();  -- Phase 6 (20261113000000)
    IF auth.uid() IS NULL THEN
        RAISE EXCEPTION 'Authentication required' USING ERRCODE = 'insufficient_privilege';
    END IF;

    SELECT id INTO v_caller_member_id
    FROM public.member
    WHERE auth_id = auth.uid() AND status = 'active';

    IF v_caller_member_id IS NULL OR NOT public.is_admin() THEN
        RAISE EXCEPTION
            'Not authorized: only administrators can change admin roles'
            USING ERRCODE = 'insufficient_privilege';
    END IF;

    IF p_member_id = v_caller_member_id THEN
        RAISE EXCEPTION 'You cannot change your own admin role'
            USING ERRCODE = 'restrict_violation';
    END IF;

    SELECT status INTO v_target_status
    FROM public.member WHERE id = p_member_id;
    IF NOT FOUND THEN
        RAISE EXCEPTION 'Member not found' USING ERRCODE = 'no_data_found';
    END IF;
    IF v_target_status <> 'active' THEN
        RAISE EXCEPTION 'Only active members can be granted the admin role (status: %)',
            v_target_status
            USING ERRCODE = 'invalid_parameter_value';
    END IF;

    -- Insert if absent, revive if previously revoked; idempotent for a live row.
    INSERT INTO public.member_role (member_id, role, granted_by)
    VALUES (p_member_id, 'admin', v_caller_member_id)
    ON CONFLICT (member_id) DO UPDATE
        SET granted_by = v_caller_member_id,
            granted_at = timezone('utc'::text, now()),
            revoked_by = NULL,
            revoked_at = NULL
        WHERE public.member_role.revoked_at IS NOT NULL;

    RETURN jsonb_build_object(
        'success', true,
        'member_id', p_member_id,
        'role', 'admin',
        'granted_by', v_caller_member_id
    );
END;
$function$;

-- process_redemption_request
CREATE OR REPLACE FUNCTION public.process_redemption_request(p_request_id uuid, p_status text, p_reason text DEFAULT NULL::text)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
DECLARE
    v_caller_member_id UUID;
    v_current_status   TEXT;
    v_member_id        UUID;
BEGIN
    PERFORM public.require_gateway_request();  -- Phase 6 (20261113000000)
    IF auth.uid() IS NULL THEN
        RAISE EXCEPTION 'Authentication required' USING ERRCODE = 'insufficient_privilege';
    END IF;

    SELECT id INTO v_caller_member_id
    FROM public.member
    WHERE auth_id = auth.uid() AND status = 'active';

    IF v_caller_member_id IS NULL OR NOT public.is_admin() THEN
        RAISE EXCEPTION
            'Not authorized: only administrators can process redemption requests'
            USING ERRCODE = 'insufficient_privilege';
    END IF;

    IF p_status NOT IN ('processing', 'paid', 'rejected') THEN
        RAISE EXCEPTION 'Target status must be processing, paid, or rejected'
            USING ERRCODE = 'invalid_parameter_value';
    END IF;

    -- Locked: concurrent decisions on one request serialize; the second sees
    -- the first's status and gets 23001 below.
    SELECT status, member_id INTO v_current_status, v_member_id
    FROM public.redemption_request
    WHERE id = p_request_id
    FOR UPDATE;

    IF NOT FOUND THEN
        RAISE EXCEPTION 'Redemption request not found' USING ERRCODE = 'no_data_found';
    END IF;

    -- Maker-checker (§9.4): the requester never decides their own payout.
    IF v_member_id = v_caller_member_id THEN
        RAISE EXCEPTION 'Another administrator must decide your own redemption request'
            USING ERRCODE = 'insufficient_privilege';
    END IF;

    IF (v_current_status = 'processing' AND p_status = 'processing')
       OR v_current_status IN ('paid', 'rejected') THEN
        RAISE EXCEPTION 'Request % is already in terminal state %', p_request_id, v_current_status
            USING ERRCODE = 'restrict_violation';
    END IF;

    UPDATE public.redemption_request
    SET status = p_status,
        decided_at = timezone('utc'::text, now()),
        decided_by = v_caller_member_id,
        decided_reason = p_reason
    WHERE id = p_request_id;

    RETURN jsonb_build_object(
        'success', true,
        'request_id', p_request_id,
        'status', p_status,
        'decided_by', v_caller_member_id
    );
END;
$function$;

-- reactivate_member
CREATE OR REPLACE FUNCTION public.reactivate_member(p_member_id uuid, p_note text, p_reinstate_shares boolean DEFAULT false)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
DECLARE
    v_caller       UUID;
    v_target       RECORD;
    v_suspended_at TIMESTAMPTZ;
    v_count        INTEGER := 0;
    v_amount       NUMERIC(18,4) := 0;
BEGIN
    PERFORM public.require_gateway_request();  -- Phase 6 (20261113000000)
    IF NOT public.caller_is_admin() THEN
        PERFORM public.active_caller_member_id();
        RAISE EXCEPTION
            'Not authorized: only administrators can reactivate members'
            USING ERRCODE = 'insufficient_privilege';
    END IF;

    v_caller := public.active_caller_member_id();

    IF p_note IS NULL OR length(btrim(p_note)) < 10 THEN
        RAISE EXCEPTION 'A note of at least 10 characters is required'
            USING ERRCODE = 'invalid_parameter_value';
    END IF;

    IF p_reinstate_shares IS NULL THEN
        RAISE EXCEPTION 'Say whether the shares voided by the suspension are reinstated'
            USING ERRCODE = 'invalid_parameter_value';
    END IF;

    SELECT * INTO v_target FROM public.member WHERE id = p_member_id;
    IF NOT FOUND THEN
        RAISE EXCEPTION 'Member not found' USING ERRCODE = 'no_data_found';
    END IF;
    IF v_target.status <> 'suspended' THEN
        RAISE EXCEPTION 'Only suspended members can be reactivated (status: %)',
            v_target.status
            USING ERRCODE = 'invalid_parameter_value';
    END IF;

    -- Distinct-decider: the suspending admin reactivating their own suspension
    -- would collapse maker-checker into one person.
    IF EXISTS (
        SELECT 1 FROM public.status_history
        WHERE member_id = p_member_id
          AND to_status = 'suspended'
          AND decided_by = v_caller
    ) THEN
        RAISE EXCEPTION
            'Distinct decider: the admin who suspended this member cannot reactivate them'
            USING ERRCODE = 'restrict_violation';
    END IF;

    UPDATE public.member SET status = 'active' WHERE id = p_member_id;

    INSERT INTO public.status_history
        (member_id, from_status, to_status, reason, decided_by, decided_at)
    VALUES (p_member_id, 'suspended', 'active', btrim(p_note), v_caller, now());

    IF p_reinstate_shares THEN
        -- Only what this suspension voided: shares voided at suspension or
        -- minted voided while suspended. Earlier voids stay decided.
        SELECT max(decided_at) INTO v_suspended_at
          FROM public.status_history
         WHERE member_id = p_member_id AND to_status = 'suspended';

        PERFORM set_config('app.ledger_internal_write', 'on', true);
        PERFORM set_config('app.reward_share_status_cause', 'reinstated_on_reactivation', true);
        WITH r AS (
            UPDATE public.reward_share rs
               SET status = 'reinstated'
             WHERE rs.recipient_id = p_member_id
               AND rs.status = 'voided'
               AND (SELECT l.changed_at FROM public.reward_share_status_log l
                     WHERE l.reward_share_id = rs.id AND l.to_status = 'voided'
                     ORDER BY l.changed_at DESC, l.id DESC LIMIT 1) >= v_suspended_at
            RETURNING rs.amount
        )
        SELECT count(*), COALESCE(sum(amount), 0) INTO v_count, v_amount FROM r;
    END IF;

    RETURN jsonb_build_object(
        'success', true,
        'member_id', p_member_id,
        'status', 'active',
        'decided_by', v_caller,
        'reinstated_shares', v_count,
        'reinstated_amount', v_amount
    );
END;
$function$;

-- record_skill_vouch
CREATE OR REPLACE FUNCTION public.record_skill_vouch(p_member_id uuid, p_skill text)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
DECLARE
    v_caller UUID;
    v_target_exists BOOLEAN;
BEGIN
    PERFORM public.require_gateway_request();  -- Phase 6 (20261113000000)
    IF auth.uid() IS NULL THEN
        RAISE EXCEPTION 'Authentication required' USING ERRCODE = 'insufficient_privilege';
    END IF;
    v_caller := public.current_member_id();
    IF v_caller IS NULL OR p_member_id = v_caller THEN
        RAISE EXCEPTION 'You cannot vouch for yourself' USING ERRCODE = 'restrict_violation';
    END IF;
    IF p_skill NOT IN ('Sales', 'Partnerships', 'Integration', 'Support', 'Leadership') THEN
        RAISE EXCEPTION 'Unsupported skill' USING ERRCODE = 'invalid_parameter_value';
    END IF;

    SELECT EXISTS (
        SELECT 1 FROM public.member m
         WHERE m.id = p_member_id AND m.status = 'active'
           AND (
               public.is_admin()
               OR EXISTS (SELECT 1 FROM public.backing b WHERE b.backer_id = v_caller AND b.backed_id = p_member_id)
               OR EXISTS (SELECT 1 FROM public.backing b WHERE b.backed_id = v_caller AND b.backer_id = p_member_id)
               OR EXISTS (
                    SELECT 1 FROM public.backing first_hop
                    JOIN public.backing second_hop ON second_hop.backer_id = first_hop.backed_id
                     WHERE first_hop.backer_id = v_caller AND second_hop.backed_id = p_member_id
               )
           )
    ) INTO v_target_exists;
    IF NOT v_target_exists THEN
        RAISE EXCEPTION 'Not authorized: member is invisible to your network position'
            USING ERRCODE = 'insufficient_privilege';
    END IF;

    INSERT INTO public.skill_vouch (member_id, vouched_by_member_id, skill)
    VALUES (p_member_id, v_caller, p_skill);

    INSERT INTO public.identity_signal (member_id, signal, source, signal_metadata)
    VALUES (p_member_id, 'skill_vouched', 'app', jsonb_build_object('vouched_by', v_caller))
    ON CONFLICT (member_id, signal) DO NOTHING;

    RETURN jsonb_build_object('success', true, 'member_id', p_member_id, 'skill', p_skill);
END;
$function$;

-- redeem_invitation
CREATE OR REPLACE FUNCTION public.redeem_invitation(p_token text, p_password text)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'extensions', 'pg_temp'
AS $function$
DECLARE
    v_token_hash  TEXT;
    v_invitation  public.invitation%ROWTYPE;
    v_email       TEXT;
    v_new_user_id UUID;
    v_member_id   UUID;
BEGIN
    PERFORM public.require_gateway_request();  -- Phase 6 (20261113000000)
    IF p_token IS NULL OR btrim(p_token) = '' THEN
        RAISE EXCEPTION 'Invitation token is required' USING ERRCODE = 'invalid_parameter_value';
    END IF;

    v_token_hash := encode(digest(btrim(p_token), 'sha256'), 'hex');

    SELECT * INTO v_invitation
    FROM public.invitation
    WHERE token_hash = v_token_hash
    LIMIT 1
    FOR UPDATE;

    -- Same message for unknown / expired / already-redeemed / revoked.
    IF NOT FOUND
       OR v_invitation.status <> 'pending'
       OR v_invitation.expires_at <= timezone('utc'::text, now()) THEN
        RAISE EXCEPTION 'Invalid or expired invitation' USING ERRCODE = 'invalid_parameter_value';
    END IF;

    v_email := v_invitation.email;

    SELECT id INTO v_new_user_id FROM auth.users WHERE email = v_email LIMIT 1;

    IF v_new_user_id IS NOT NULL THEN
        -- Existing account: binding requires that account's own session.
        IF auth.uid() IS DISTINCT FROM v_new_user_id THEN
            RAISE EXCEPTION
                'An account already exists for this email. Sign in with that account, then open the invitation link again.'
                USING ERRCODE = 'insufficient_privilege';
        END IF;
    ELSE
        IF p_password IS NULL OR length(p_password) < 8 THEN
            RAISE EXCEPTION 'Password must be at least 8 characters' USING ERRCODE = 'invalid_parameter_value';
        END IF;

        INSERT INTO auth.users (
            instance_id, id, aud, role, email, encrypted_password,
            email_confirmed_at, raw_app_meta_data, raw_user_meta_data,
            created_at, updated_at, is_sso_user, is_anonymous,
            confirmation_token, recovery_token, email_change_token_new,
            email_change_token_current, email_change, phone_change,
            phone_change_token, reauthentication_token
        ) VALUES (
            '00000000-0000-0000-0000-000000000000'::uuid,
            gen_random_uuid(),
            'authenticated', 'authenticated', v_email,
            crypt(p_password, gen_salt('bf', 10)),
            timezone('utc'::text, now()), -- redemption of an inviter-bound token proves email ownership
            '{"provider": "email", "providers": ["email"]}'::jsonb,
            jsonb_build_object('full_name', split_part(v_email, '@', 1),
                               'invited_by', v_invitation.inviter_id::text),
            timezone('utc'::text, now()), timezone('utc'::text, now()),
            false, false, '', '', '', '', '', '', '', ''
        )
        RETURNING id INTO v_new_user_id;

        INSERT INTO auth.identities (
            id, user_id, identity_data, provider, provider_id,
            last_sign_in_at, created_at, updated_at
        ) VALUES (
            v_new_user_id, v_new_user_id,
            jsonb_build_object('sub', v_new_user_id::text, 'email', v_email),
            'email', v_email,
            timezone('utc'::text, now()), timezone('utc'::text, now()), timezone('utc'::text, now())
        );
    END IF;

    INSERT INTO public.member (auth_id, standing_score, status, metadata)
    VALUES (v_new_user_id, 0, 'pending',
            jsonb_build_object('email', v_email))
    ON CONFLICT (auth_id) DO NOTHING
    RETURNING id INTO v_member_id;

    IF v_member_id IS NULL THEN
        SELECT id INTO v_member_id FROM public.member WHERE auth_id = v_new_user_id;
    END IF;

    INSERT INTO public.identity_signal (member_id, signal, source)
    VALUES (v_member_id, 'email_verified', 'auth')
    ON CONFLICT (member_id, signal) DO NOTHING;

    BEGIN
        INSERT INTO public.joining_edge (inviter_id, invitee_id)
        VALUES (v_invitation.inviter_id, v_member_id);
    EXCEPTION WHEN unique_violation THEN
        RAISE EXCEPTION 'This account has already joined the network'
            USING ERRCODE = 'unique_violation';
    END;

    INSERT INTO public.backing (backer_id, backed_id)
    VALUES (v_invitation.inviter_id, v_member_id);

    UPDATE public.invitation
    SET status = 'redeemed',
        redeemed_by_auth_id = v_new_user_id,
        redeemed_at = timezone('utc'::text, now())
    WHERE id = v_invitation.id AND status = 'pending';

    IF NOT FOUND THEN
        RAISE EXCEPTION 'Invalid or expired invitation' USING ERRCODE = 'invalid_parameter_value';
    END IF;

    RETURN jsonb_build_object(
        'success', true,
        'member_id', v_member_id,
        'auth_user_id', v_new_user_id,
        'email', v_email,
        'inviter_id', v_invitation.inviter_id,
        'joined_via_invitation_id', v_invitation.id
    );
END;
$function$;

-- request_redemption
CREATE OR REPLACE FUNCTION public.request_redemption(request_amount numeric, currency_code text DEFAULT NULL::text, payout_details jsonb DEFAULT NULL::jsonb)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
DECLARE
    v_caller_member_id UUID;
    v_payable          NUMERIC;
    v_maturing         NUMERIC;
    v_points_used      NUMERIC;
    v_liquid           NUMERIC;
    v_min_points       NUMERIC;
    v_conversion_rate  NUMERIC;
    v_currency         TEXT;
    v_fiat_value       NUMERIC;
    v_request_id       UUID;
BEGIN
    PERFORM public.require_gateway_request();  -- Phase 6 (20261113000000)
    IF auth.uid() IS NULL THEN
        RAISE EXCEPTION 'Authentication required' USING ERRCODE = 'insufficient_privilege';
    END IF;

    SELECT id INTO v_caller_member_id
    FROM public.member
    WHERE auth_id = auth.uid() AND status = 'active';

    IF v_caller_member_id IS NULL THEN
        RAISE EXCEPTION 'No active member record found for this user'
            USING ERRCODE = 'insufficient_privilege';
    END IF;

    IF request_amount IS NULL OR NOT request_amount > 0 THEN
        RAISE EXCEPTION 'The requested amount must be greater than zero'
            USING ERRCODE = 'invalid_parameter_value';
    END IF;

    -- Serialize redemption requests per member (released at commit/rollback).
    PERFORM pg_advisory_xact_lock(
        hashtextextended('redemption:' || v_caller_member_id::text, 0));

    -- Authoritative available balance (AGENTS.md §5.4): legacy payable shares
    -- plus matured accrued/reinstated shares, minus pending/processing/paid
    -- redemptions.
    SELECT COALESCE(SUM(rs.amount) FILTER (
               WHERE rs.status = 'payable'
                  OR (rs.status IN ('accrued', 'reinstated') AND rs.payable_at <= now())), 0),
           COALESCE(SUM(rs.amount) FILTER (
               WHERE rs.status IN ('accrued', 'reinstated') AND rs.payable_at > now()), 0)
      INTO v_payable, v_maturing
    FROM public.reward_share rs
    WHERE rs.recipient_id = v_caller_member_id;

    SELECT COALESCE(SUM(rr.points_deducted), 0) INTO v_points_used
    FROM public.redemption_request rr
    WHERE rr.member_id = v_caller_member_id
      AND rr.status IN ('pending', 'processing', 'paid');

    v_liquid := v_payable - v_points_used;

    SELECT (value->>'min_points')::numeric, (value->>'conversion_rate')::numeric
    INTO v_min_points, v_conversion_rate
    FROM public.rule_config
    WHERE key = 'cash_redemption' AND is_active
    LIMIT 1;

    v_min_points := COALESCE(v_min_points, 0);
    v_conversion_rate := COALESCE(v_conversion_rate, 1.0);

    IF request_amount < v_min_points THEN
        RAISE EXCEPTION 'Minimum redeemable points is %', v_min_points
            USING ERRCODE = 'invalid_parameter_value';
    END IF;

    IF request_amount > v_liquid THEN
        IF v_maturing > 0 THEN
            RAISE EXCEPTION
                'Insufficient available balance: %. Requested %. A further % becomes available as your rewards mature.',
                v_liquid, request_amount, v_maturing
                USING ERRCODE = 'invalid_parameter_value';
        END IF;
        RAISE EXCEPTION
            'Insufficient available balance: %. Requested %.', v_liquid, request_amount
            USING ERRCODE = 'invalid_parameter_value';
    END IF;

    v_currency := public.active_currency();
    IF v_currency IS NULL THEN
        RAISE EXCEPTION
            'No active currency_default rule is configured; the redemption target currency is undefined'
            USING ERRCODE = 'invalid_parameter_value';
    END IF;

    IF currency_code IS NOT NULL
       AND UPPER(TRIM(currency_code)) <> v_currency THEN
        RAISE EXCEPTION
            'Currency mismatch: payouts are issued in % only', v_currency
            USING ERRCODE = 'invalid_parameter_value';
    END IF;

    IF payout_details IS NOT NULL AND jsonb_typeof(payout_details) <> 'object' THEN
        RAISE EXCEPTION 'Payout details must be a JSON object'
            USING ERRCODE = 'invalid_parameter_value';
    END IF;

    v_fiat_value := round(request_amount * v_conversion_rate, 4);

    INSERT INTO public.redemption_request
        (member_id, points_deducted, fiat_value, currency, status, metadata)
    VALUES
        (v_caller_member_id, request_amount, v_fiat_value, v_currency, 'pending',
         COALESCE(payout_details, '{}'::jsonb))
    RETURNING id INTO v_request_id;

    RETURN jsonb_build_object(
        'success', true,
        'request_id', v_request_id,
        'request_amount', request_amount,
        'points_deducted', request_amount,
        'fiat_value', v_fiat_value,
        'currency', v_currency,
        'status', 'pending'
    );
END;
$function$;

-- request_to_join_group
CREATE OR REPLACE FUNCTION public.request_to_join_group(p_group_id uuid)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
DECLARE
    v_caller UUID;
    v_member RECORD;
    v_group  RECORD;
    v_existing TEXT;
BEGIN
    PERFORM public.require_gateway_request();  -- Phase 6 (20261113000000)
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

    -- Group access is tied to a member's active status and net-positive
    -- standing: suspended/revoked/pending members cannot join, and negative
    -- standing locks the practice areas.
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
    IF v_group.admin_only THEN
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
    WHERE group_id = p_group_id AND member_id = v_member.id;

    IF FOUND THEN
        IF v_existing = 'active' THEN
            RETURN jsonb_build_object('success', true, 'status', 'active', 'already_member', true);
        ELSIF v_existing = 'pending' THEN
            RETURN jsonb_build_object('success', true, 'status', 'pending', 'already_requested', true);
        END IF;
        -- Rejected / withdrawn: re-open the request for admin review.
        UPDATE public.group_membership
        SET status = 'pending', decided_at = NULL, decided_by = NULL, decided_reason = NULL
        WHERE group_id = p_group_id AND member_id = v_member.id;
        RETURN jsonb_build_object('success', true, 'status', 'pending', 'reopened', true);
    END IF;

    INSERT INTO public.group_membership (group_id, member_id, status)
    VALUES (p_group_id, v_member.id, 'pending');

    RETURN jsonb_build_object('success', true, 'status', 'pending');
END;
$function$;

-- revoke_admin
CREATE OR REPLACE FUNCTION public.revoke_admin(p_member_id uuid)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
DECLARE
    v_caller_member_id UUID;
    v_remaining_admins INT;
BEGIN
    PERFORM public.require_gateway_request();  -- Phase 6 (20261113000000)
    IF auth.uid() IS NULL THEN
        RAISE EXCEPTION 'Authentication required' USING ERRCODE = 'insufficient_privilege';
    END IF;

    SELECT id INTO v_caller_member_id
    FROM public.member
    WHERE auth_id = auth.uid() AND status = 'active';

    IF v_caller_member_id IS NULL OR NOT public.is_admin() THEN
        RAISE EXCEPTION
            'Not authorized: only administrators can change admin roles'
            USING ERRCODE = 'insufficient_privilege';
    END IF;

    IF p_member_id = v_caller_member_id THEN
        RAISE EXCEPTION 'You cannot revoke your own admin role'
            USING ERRCODE = 'restrict_violation';
    END IF;

    UPDATE public.member_role
    SET revoked_by = v_caller_member_id,
        revoked_at = timezone('utc'::text, now())
    WHERE member_id = p_member_id
      AND role = 'admin'
      AND revoked_at IS NULL
    RETURNING member_id INTO p_member_id;

    IF NOT FOUND THEN
        RAISE EXCEPTION 'Member is not currently an admin'
            USING ERRCODE = 'no_data_found';
    END IF;

    SELECT count(*) INTO v_remaining_admins
    FROM public.member_role
    WHERE role = 'admin' AND revoked_at IS NULL;

    -- Plan §6.1 "at least two admins", enforced as data.
    IF v_remaining_admins < 2 THEN
        RAISE EXCEPTION 'At least two administrators must remain'
            USING ERRCODE = 'restrict_violation';
    END IF;

    RETURN jsonb_build_object(
        'success', true,
        'member_id', p_member_id,
        'role', 'admin',
        'revoked_by', v_caller_member_id,
        'remaining_admins', v_remaining_admins
    );
END;
$function$;

-- revoke_member
CREATE OR REPLACE FUNCTION public.revoke_member(p_member_id uuid, p_reason text)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
DECLARE
    v_caller UUID;
    v_target RECORD;
    v_voided INTEGER;
    v_amount NUMERIC(18,4);
BEGIN
    PERFORM public.require_gateway_request();  -- Phase 6 (20261113000000)
    IF NOT public.caller_is_admin() THEN
        PERFORM public.active_caller_member_id();
        RAISE EXCEPTION
            'Not authorized: only administrators can revoke members'
            USING ERRCODE = 'insufficient_privilege';
    END IF;

    v_caller := public.active_caller_member_id();

    IF p_member_id = v_caller THEN
        RAISE EXCEPTION 'You cannot revoke your own membership'
            USING ERRCODE = 'restrict_violation';
    END IF;

    IF p_reason IS NULL OR length(btrim(p_reason)) < 10 THEN
        RAISE EXCEPTION 'A reason of at least 10 characters is required'
            USING ERRCODE = 'invalid_parameter_value';
    END IF;

    SELECT * INTO v_target FROM public.member WHERE id = p_member_id;
    IF NOT FOUND THEN
        RAISE EXCEPTION 'Member not found' USING ERRCODE = 'no_data_found';
    END IF;
    IF v_target.status IN ('revoked') THEN
        RAISE EXCEPTION 'Member is already revoked' USING ERRCODE = 'invalid_parameter_value';
    END IF;
    IF v_target.status = 'pending' THEN
        RAISE EXCEPTION 'Pending members cannot be revoked; they can be left to expire'
            USING ERRCODE = 'invalid_parameter_value';
    END IF;

    -- Live admins are off-boarded through revoke_admin first (S1); revoking
    -- their membership while they still hold the role is refused so the
    -- "at least two admins" floor can never be silently bypassed.
    IF EXISTS (
        SELECT 1 FROM public.member_role
        WHERE member_id = p_member_id AND revoked_at IS NULL
    ) THEN
        RAISE EXCEPTION
            'Member holds a live admin role; use revoke_admin before revoking membership'
            USING ERRCODE = 'restrict_violation';
    END IF;

    UPDATE public.member SET status = 'revoked' WHERE id = p_member_id;

    INSERT INTO public.status_history
        (member_id, from_status, to_status, reason, decided_by, decided_at)
    VALUES (p_member_id, v_target.status, 'revoked', btrim(p_reason), v_caller, now());

    -- Revocation is terminal: unmatured shares are never earned.
    PERFORM set_config('app.ledger_internal_write', 'on', true);
    PERFORM set_config('app.reward_share_status_cause', 'member_revoked', true);
    WITH v AS (
        UPDATE public.reward_share
           SET status = 'voided'
         WHERE recipient_id = p_member_id
           AND status IN ('accrued', 'reinstated')
           AND payable_at > now()
        RETURNING amount
    )
    SELECT count(*), COALESCE(sum(amount), 0) INTO v_voided, v_amount FROM v;

    RETURN jsonb_build_object(
        'success', true,
        'member_id', p_member_id,
        'status', 'revoked',
        'decided_by', v_caller,
        'voided_shares', v_voided,
        'voided_amount', v_amount
    );
END;
$function$;

-- suspend_member
CREATE OR REPLACE FUNCTION public.suspend_member(p_member_id uuid, p_reason text)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
DECLARE
    v_caller   UUID;
    v_target   RECORD;
    v_open_san RECORD;
    v_voided   INTEGER;
    v_amount   NUMERIC(18,4);
BEGIN
    PERFORM public.require_gateway_request();  -- Phase 6 (20261113000000)
    IF NOT public.caller_is_admin() THEN
        -- Authorize BEFORE any target lookup: no probing for non-admins.
        PERFORM public.active_caller_member_id();
        RAISE EXCEPTION
            'Not authorized: only administrators can suspend members'
            USING ERRCODE = 'insufficient_privilege';
    END IF;

    v_caller := public.active_caller_member_id();

    IF p_reason IS NULL OR length(btrim(p_reason)) < 10 THEN
        RAISE EXCEPTION 'A reason of at least 10 characters is required'
            USING ERRCODE = 'invalid_parameter_value';
    END IF;

    SELECT * INTO v_target FROM public.member WHERE id = p_member_id;
    IF NOT FOUND THEN
        RAISE EXCEPTION 'Member not found' USING ERRCODE = 'no_data_found';
    END IF;

    IF v_target.status <> 'active' THEN
        RAISE EXCEPTION 'Only active members can be suspended (status: %)',
            v_target.status
            USING ERRCODE = 'invalid_parameter_value';
    END IF;

    -- Maker-checker: if an open sanction anchors this suspension, the caller
    -- must not be its raiser. (Admins may also suspend without any sanction —
    -- the reason stands on its own.)
    SELECT * INTO v_open_san
    FROM public.sanction
    WHERE member_id = p_member_id AND state = 'raised'
    ORDER BY raised_at LIMIT 1;

    IF FOUND AND v_open_san.raised_by = v_caller THEN
        RAISE EXCEPTION
            'Maker-checker: the raiser of an open sanction cannot also suspend on it'
            USING ERRCODE = 'restrict_violation';
    END IF;

    UPDATE public.member SET status = 'suspended' WHERE id = p_member_id;

    -- decided_at explicit: the column default timezone('utc', now()) is a naive
    -- UTC time read back in the session's TimeZone, so it is off by the session
    -- offset outside UTC. reactivate_member compares it with the void log.
    INSERT INTO public.status_history
        (member_id, from_status, to_status, reason, raised_by, decided_by, decided_at)
    VALUES
        (p_member_id, 'active', 'suspended', btrim(p_reason),
         COALESCE(v_open_san.raised_by, v_caller), v_caller, now());

    -- Unmatured shares are not yet earned: void them (reinstatable on reactivation).
    PERFORM set_config('app.ledger_internal_write', 'on', true);
    PERFORM set_config('app.reward_share_status_cause', 'member_suspended', true);
    WITH v AS (
        UPDATE public.reward_share
           SET status = 'voided'
         WHERE recipient_id = p_member_id
           AND status IN ('accrued', 'reinstated')
           AND payable_at > now()
        RETURNING amount
    )
    SELECT count(*), COALESCE(sum(amount), 0) INTO v_voided, v_amount FROM v;

    RETURN jsonb_build_object(
        'success', true,
        'member_id', p_member_id,
        'status', 'suspended',
        'decided_by', v_caller,
        'anchored_sanction_id', v_open_san.id,
        'voided_shares', v_voided,
        'voided_amount', v_amount
    );
END;
$function$;

-- update_rule_config
CREATE OR REPLACE FUNCTION public.update_rule_config(p_key text, p_value jsonb)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
DECLARE
    v_caller_member_id UUID;
    v_group JSONB;
    v_score JSONB;
    v_day   JSONB;
    v_ok    BOOLEAN;
BEGIN
    PERFORM public.require_gateway_request();  -- Phase 6 (20261113000000)
    IF auth.uid() IS NULL THEN
        RAISE EXCEPTION 'Authentication required' USING ERRCODE = 'insufficient_privilege';
    END IF;

    SELECT id INTO v_caller_member_id
    FROM public.member
    WHERE auth_id = auth.uid() AND status = 'active';

    IF v_caller_member_id IS NULL OR NOT public.is_admin() THEN
        RAISE EXCEPTION
            'Not authorized: only administrators can change system rules'
            USING ERRCODE = 'insufficient_privilege';
    END IF;

    IF p_key NOT IN ('reward_percentages', 'currency_default', 'score_decay', 'cash_redemption',
                     'practice_groups', 'reward_maturity') THEN
        RAISE EXCEPTION 'Unknown rule key: %', p_key USING ERRCODE = 'invalid_parameter_value';
    END IF;

    -- Structural validation per rule key (fail loudly, never drift silently).
    IF p_key = 'currency_default' THEN
        IF jsonb_typeof(p_value) <> 'string'
           OR NOT (p_value#>>'{}') ~ '^[A-Z0-9]{3,10}$' THEN
            RAISE EXCEPTION
                'currency_default must be a 3-10 letter/digit code (e.g. "KES")'
                USING ERRCODE = 'invalid_parameter_value';
        END IF;
    ELSIF p_key = 'reward_percentages' THEN
        IF jsonb_typeof(p_value) <> 'object'
           OR p_value->>'level_1' IS NULL
           OR p_value->>'level_2' IS NULL
           OR NOT (p_value->>'level_1')::numeric >= 0
           OR NOT (p_value->>'level_2')::numeric >= 0
           OR NOT ((p_value->>'level_1')::numeric + (p_value->>'level_2')::numeric) <= 1 THEN
            RAISE EXCEPTION
                'reward_percentages must be an object with non-negative level_1/level_2 summing to at most 1.0'
                USING ERRCODE = 'invalid_parameter_value';
        END IF;
    ELSIF p_key = 'score_decay' THEN
        IF jsonb_typeof(p_value) <> 'object'
           OR p_value->>'decay_percent' IS NULL
           OR NOT (p_value->>'decay_percent')::numeric BETWEEN 0 AND 1
           OR p_value->>'period_days' IS NULL
           OR NOT (p_value->>'period_days')::numeric > 0
           OR NOT ((p_value->>'vouch_grace_days' IS NULL)
                   OR (p_value->>'vouch_grace_days')::numeric >= 0) THEN
            RAISE EXCEPTION
                'score_decay must be an object: {decay_percent: 0..1, period_days: >0, vouch_grace_days?: >=0}'
                USING ERRCODE = 'invalid_parameter_value';
        END IF;
    ELSIF p_key = 'practice_groups' THEN
        IF jsonb_typeof(p_value) <> 'array'
           OR jsonb_array_length(p_value) > 50 THEN
            RAISE EXCEPTION
                'practice_groups must be an array of at most 50 groups'
                USING ERRCODE = 'invalid_parameter_value';
        END IF;
        FOR v_group IN SELECT * FROM jsonb_array_elements(p_value) LOOP
            IF jsonb_typeof(v_group) <> 'object'
               OR v_group->>'name' IS NULL
               OR char_length(v_group->>'name') = 0
               OR char_length(v_group->>'name') > 100
               OR v_group->>'benefit' IS NULL
               OR char_length(v_group->>'benefit') = 0
               OR char_length(v_group->>'benefit') > 250 THEN
                RAISE EXCEPTION
                    'every practice_group needs a name (1-100 chars) and a benefit (1-250 chars)'
                    USING ERRCODE = 'invalid_parameter_value';
            END IF;
            v_score := v_group->'minimum_own_score';
            IF NOT (
                v_score IS NULL
                OR (jsonb_typeof(v_score) = 'number' AND (v_score#>>'{}')::numeric >= 0)
            ) THEN
                RAISE EXCEPTION
                    'minimum_own_score must be null or a non-negative number'
                    USING ERRCODE = 'invalid_parameter_value';
            END IF;
        END LOOP;
    ELSIF p_key = 'reward_maturity' THEN
        IF jsonb_typeof(p_value) <> 'object'
           OR jsonb_typeof(p_value->'business_days') IS DISTINCT FROM 'number'
           OR (p_value->>'business_days')::numeric <> trunc((p_value->>'business_days')::numeric)
           OR NOT (p_value->>'business_days')::numeric BETWEEN 1 AND 12 THEN
            RAISE EXCEPTION
                'reward_maturity.business_days must be a whole number of business days from 1 to 12'
                USING ERRCODE = 'invalid_parameter_value';
        END IF;
        IF jsonb_typeof(p_value->'time_zone') IS DISTINCT FROM 'string'
           OR NOT EXISTS (SELECT 1 FROM pg_timezone_names WHERE name = p_value->>'time_zone') THEN
            RAISE EXCEPTION
                'reward_maturity.time_zone must be an IANA time zone name (e.g. "Africa/Nairobi")'
                USING ERRCODE = 'invalid_parameter_value';
        END IF;
        IF jsonb_typeof(p_value->'holidays') IS DISTINCT FROM 'array'
           OR jsonb_array_length(p_value->'holidays') > 200 THEN
            RAISE EXCEPTION
                'reward_maturity.holidays must be a list of at most 200 dates'
                USING ERRCODE = 'invalid_parameter_value';
        END IF;
        FOR v_day IN SELECT * FROM jsonb_array_elements(p_value->'holidays') LOOP
            v_ok := jsonb_typeof(v_day) = 'string' AND (v_day#>>'{}') ~ '^\d{4}-\d{2}-\d{2}$';
            IF v_ok THEN
                BEGIN
                    -- to_date raises 22008 for 2026-02-30; turn that into the 22023 below.
                    v_ok := to_char(to_date(v_day#>>'{}', 'YYYY-MM-DD'), 'YYYY-MM-DD') = (v_day#>>'{}');
                EXCEPTION WHEN datetime_field_overflow OR invalid_datetime_format THEN
                    v_ok := false;
                END;
            END IF;
            IF NOT v_ok THEN
                RAISE EXCEPTION
                    'reward_maturity.holidays entries must be real dates written YYYY-MM-DD'
                    USING ERRCODE = 'invalid_parameter_value';
            END IF;
        END LOOP;
        IF EXISTS (SELECT 1 FROM jsonb_object_keys(p_value) k
                    WHERE k NOT IN ('business_days', 'time_zone', 'holidays')) THEN
            RAISE EXCEPTION
                'reward_maturity accepts only business_days, time_zone and holidays'
                USING ERRCODE = 'invalid_parameter_value';
        END IF;
    ELSE -- cash_redemption
        IF jsonb_typeof(p_value) <> 'object'
           OR p_value->>'conversion_rate' IS NULL
           OR NOT (p_value->>'conversion_rate')::numeric > 0
           OR NOT ((p_value->>'min_points' IS NULL)
                   OR (p_value->>'min_points')::numeric >= 0) THEN
            RAISE EXCEPTION
                'cash_redemption must be an object: {conversion_rate: >0, min_points?: >=0}'
                USING ERRCODE = 'invalid_parameter_value';
        END IF;
    END IF;

    -- Versioned swap: deactivate the live row, activate the new one.
    UPDATE public.rule_config
    SET is_active = false
    WHERE key = p_key AND is_active;

    INSERT INTO public.rule_config (key, value, is_active)
    VALUES (p_key, p_value, true);

    RETURN jsonb_build_object(
        'success', true,
        'key', p_key,
        'value', p_value,
        'updated_by', v_caller_member_id
    );
END;
$function$;

-- validate_invitation_token
CREATE OR REPLACE FUNCTION public.validate_invitation_token(p_token text)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'extensions', 'pg_temp'
AS $function$
DECLARE
    v_token_hash TEXT;
    v_inv        public.invitation%ROWTYPE;
BEGIN
    PERFORM public.require_gateway_request();  -- Phase 6 (20261113000000)
    IF p_token IS NULL OR btrim(p_token) = '' OR length(btrim(p_token)) < 20 THEN
        RAISE EXCEPTION 'Invalid or expired invitation'
            USING ERRCODE = 'invalid_parameter_value';
    END IF;

    v_token_hash := encode(digest(btrim(p_token), 'sha256'), 'hex');

    SELECT * INTO v_inv
    FROM public.invitation
    WHERE token_hash = v_token_hash
    LIMIT 1;

    -- Uniform rejection: unknown, expired, revoked, already-redeemed all look
    -- identical to the caller (mirrors redeem_invitation).
    IF NOT FOUND
       OR v_inv.status <> 'pending'
       OR v_inv.expires_at <= timezone('utc'::text, now()) THEN
        RAISE EXCEPTION 'Invalid or expired invitation'
            USING ERRCODE = 'invalid_parameter_value';
    END IF;

    RETURN jsonb_build_object(
        'valid', true,
        'email', v_inv.email,
        'expires_at', v_inv.expires_at
    );
END;
$function$;

-- 2–3. Table and sequence privileges ---------------------------------------------
REVOKE INSERT, UPDATE ON TABLE public.opportunity_tracker FROM authenticated;

DO $$
DECLARE
    r record;
    v_maintain boolean := current_setting('server_version_num')::int >= 170000;
BEGIN
    FOR r IN
        SELECT c.oid::regclass AS rel, c.relkind
        FROM pg_class c
        JOIN pg_namespace n ON n.oid = c.relnamespace
        WHERE n.nspname = 'public' AND c.relkind IN ('r', 'p', 'v', 'm', 'f', 'S')
    LOOP
        IF r.relkind = 'S' THEN
            EXECUTE format('REVOKE ALL ON SEQUENCE %s FROM anon, authenticated', r.rel);
        ELSE
            EXECUTE format('REVOKE ALL ON TABLE %s FROM anon', r.rel);
            EXECUTE format('REVOKE TRUNCATE, REFERENCES, TRIGGER ON TABLE %s FROM authenticated', r.rel);
            IF v_maintain THEN
                EXECUTE format('REVOKE MAINTAIN ON TABLE %s FROM anon, authenticated', r.rel);
            END IF;
        END IF;
    END LOOP;
END;
$$;

-- 4–5. Function privileges -----------------------------------------------------
REVOKE EXECUTE ON FUNCTION public.get_network() FROM PUBLIC, anon;
REVOKE EXECUTE ON FUNCTION public.active_caller_member_id() FROM PUBLIC, anon;
REVOKE EXECUTE ON FUNCTION public.caller_is_admin() FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.get_network() TO authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.active_caller_member_id() TO authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.caller_is_admin() TO authenticated, service_role;

REVOKE ALL ON FUNCTION public.vouch_for_skill(uuid) FROM PUBLIC, anon, authenticated, service_role;

NOTIFY pgrst, 'reload schema';
