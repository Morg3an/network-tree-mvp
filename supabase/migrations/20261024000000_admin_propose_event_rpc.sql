-- ==============================================================================
-- ADMIN PROPOSE VALUE EVENT RPC (MAKER-CHECKER DUAL SIGN-OFF SUITE)
-- Enables administrators to record / propose a value event in-app with
-- Approver 1 stamped as the maker.
-- The event is created in 'pending_confirmation' status, requiring a distinct
-- second administrator (the checker) to review and co-sign before reward shares
-- are minted and the event is confirmed.
-- ==============================================================================

CREATE OR REPLACE FUNCTION public.admin_propose_value_event(
    p_actor_id UUID,
    p_amount NUMERIC,
    p_reference TEXT DEFAULT NULL,
    p_description TEXT DEFAULT NULL,
    p_currency TEXT DEFAULT NULL
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
    v_caller_auth_id UUID;
    v_caller_member_id UUID;
    v_caller_is_admin BOOLEAN;
    v_actor RECORD;
    v_currency TEXT;
    v_event_id UUID;
    v_metadata JSONB;
BEGIN
    -- 1. Verify caller is authenticated
    v_caller_auth_id := auth.uid();
    IF v_caller_auth_id IS NULL THEN
        RAISE EXCEPTION 'Authentication required' USING ERRCODE = 'insufficient_privilege';
    END IF;

    -- 2. Verify caller is active admin
    v_caller_is_admin := public.is_admin();
    IF NOT v_caller_is_admin THEN
        RAISE EXCEPTION 'Not authorized: only administrators can propose value events'
            USING ERRCODE = 'insufficient_privilege';
    END IF;

    -- 3. Resolve caller member ID
    SELECT id INTO v_caller_member_id
    FROM public.member
    WHERE auth_id = v_caller_auth_id AND status = 'active';

    IF v_caller_member_id IS NULL THEN
        RAISE EXCEPTION 'No active member record found for this admin'
            USING ERRCODE = 'insufficient_privilege';
    END IF;

    -- 4. Validate actor exists and is active
    SELECT id, full_name, status INTO v_actor
    FROM public.member
    WHERE id = p_actor_id;

    IF v_actor IS NULL THEN
        RAISE EXCEPTION 'Actor member not found'
            USING ERRCODE = 'no_data_found';
    END IF;

    IF v_actor.status <> 'active' THEN
        RAISE EXCEPTION 'Actor member is not active (current status: %)', v_actor.status
            USING ERRCODE = 'restrict_violation';
    END IF;

    -- 5. Maker cannot be the actor (anti-self-dealing constraint)
    IF p_actor_id = v_caller_member_id THEN
        RAISE EXCEPTION 'You cannot propose a value event where you are the actor'
            USING ERRCODE = 'restrict_violation';
    END IF;

    -- 6. Validate amount
    IF p_amount IS NULL OR p_amount <= 0 THEN
        RAISE EXCEPTION 'Amount must be greater than zero'
            USING ERRCODE = 'check_violation';
    END IF;

    -- 7. Resolve currency
    v_currency := COALESCE(NULLIF(TRIM(p_currency), ''), public.active_currency(), 'KES');

    -- 8. Build metadata
    v_metadata := jsonb_build_object(
        'event_reference', COALESCE(NULLIF(TRIM(p_reference), ''), 'ADMIN-DIRECT'),
        'description', COALESCE(NULLIF(TRIM(p_description), ''), 'Value event recorded by admin'),
        'proposed_by_admin', v_caller_member_id,
        'actor_name', v_actor.full_name
    );

    -- 9. Insert into value_event (approver_1_id set to maker, approver_2_id null, pending_confirmation)
    v_event_id := gen_random_uuid();
    INSERT INTO public.value_event (
        id,
        actor_id,
        amount,
        currency,
        approver_1_id,
        approver_2_id,
        status,
        metadata
    ) VALUES (
        v_event_id,
        p_actor_id,
        p_amount,
        v_currency,
        v_caller_member_id,
        NULL,
        'pending_confirmation',
        v_metadata
    );

    -- 10. Record into append-only approval ledger
    INSERT INTO public.value_event_approval (
        value_event_id,
        approver_id,
        approval_slot,
        approval_type
    ) VALUES (
        v_event_id,
        v_caller_member_id,
        'approver_1_id',
        'admin'
    );

    RETURN jsonb_build_object(
        'success', true,
        'message', 'Value event proposed successfully. Awaiting second admin co-signature.',
        'event_id', v_event_id,
        'status', 'pending_confirmation',
        'approver_1_id', v_caller_member_id
    );
END;
$$;

COMMENT ON FUNCTION public.admin_propose_value_event(UUID, NUMERIC, TEXT, TEXT, TEXT) IS
    'Allows an active admin to record a pending value event with Approver 1 stamped. Awaiting Approver 2 co-sign.';

REVOKE EXECUTE ON FUNCTION public.admin_propose_value_event(UUID, NUMERIC, TEXT, TEXT, TEXT) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.admin_propose_value_event(UUID, NUMERIC, TEXT, TEXT, TEXT) TO authenticated, service_role;

NOTIFY pgrst, 'reload schema';
