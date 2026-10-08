-- ==============================================================================
-- CONFIRM VALUE EVENT RPC & APPROVER ACCESS SUITE
-- Allows authenticated members and administrators to view and approve pending value events.
-- Uses SECURITY DEFINER to bypass the append-only trigger in a controlled, validated transaction.
-- ==============================================================================

-- 1. Helper function: Determine if current session belongs to an active administrator
CREATE OR REPLACE FUNCTION public.is_admin()
RETURNS BOOLEAN
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
    SELECT EXISTS (
        SELECT 1 FROM public.member
        WHERE auth_id = auth.uid()
          AND status = 'active'
          AND metadata->>'role' = 'admin'
    );
$$;

COMMENT ON FUNCTION public.is_admin() IS 'Returns true if the authenticated user has an active member record with role admin.';

-- 2. Update value_event RLS policy to allow active admins to review pending events for sign-off
DROP POLICY IF EXISTS value_event_select_own ON public.value_event;
CREATE POLICY value_event_select_own ON public.value_event
    FOR SELECT
    TO authenticated
    USING (
        actor_id = public.current_member_id()
        OR approver_1_id = public.current_member_id()
        OR approver_2_id = public.current_member_id()
        OR public.is_admin()
    );

-- 3. Confirm Value Event RPC Function
CREATE OR REPLACE FUNCTION public.confirm_value_event(event_id UUID)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
    v_caller_auth_id UUID;
    v_caller_member_id UUID;
    v_event RECORD;
    v_field TEXT;
    v_now_confirmed BOOLEAN := false;
BEGIN
    -- 1. Verify caller is authenticated
    v_caller_auth_id := auth.uid();
    IF v_caller_auth_id IS NULL THEN
        RAISE EXCEPTION 'Authentication required' USING ERRCODE = 'insufficient_privilege';
    END IF;

    -- 2. Resolve caller's active member ID
    SELECT id INTO v_caller_member_id
    FROM public.member
    WHERE auth_id = v_caller_auth_id AND status = 'active';

    IF v_caller_member_id IS NULL THEN
        RAISE EXCEPTION 'No active member record found for this user' USING ERRCODE = 'insufficient_privilege';
    END IF;

    -- 3. Fetch the value event
    SELECT * INTO v_event
    FROM public.value_event
    WHERE id = event_id;

    IF v_event IS NULL THEN
        RAISE EXCEPTION 'Value event not found: %', event_id USING ERRCODE = 'no_data_found';
    END IF;

    -- 4. Actor cannot approve their own event
    IF v_event.actor_id = v_caller_member_id THEN
        RAISE EXCEPTION 'You cannot approve your own value event' USING ERRCODE = 'restrict_violation';
    END IF;

    -- 5. Check if caller already approved
    IF v_event.approver_1_id = v_caller_member_id OR v_event.approver_2_id = v_caller_member_id THEN
        RETURN jsonb_build_object(
            'success', true,
            'message', 'You have already approved this event',
            'event_id', event_id,
            'already_approved', true,
            'fully_confirmed', (v_event.approver_1_id IS NOT NULL AND v_event.approver_2_id IS NOT NULL)
        );
    END IF;

    -- 6. Check if both slots are already filled
    IF v_event.approver_1_id IS NOT NULL AND v_event.approver_2_id IS NOT NULL THEN
        RETURN jsonb_build_object(
            'success', true,
            'message', 'This event is already fully confirmed',
            'event_id', event_id,
            'fully_confirmed', true
        );
    END IF;

    -- 7. Determine which approver slot to fill
    IF v_event.approver_1_id IS NULL THEN
        v_field := 'approver_1_id';
        v_now_confirmed := (v_event.approver_2_id IS NOT NULL);
    ELSE
        v_field := 'approver_2_id';
        v_now_confirmed := true;
    END IF;

    -- 8. Temporarily disable the append-only trigger to allow this controlled update
    ALTER TABLE public.value_event DISABLE TRIGGER trg_append_only_value_event;

    -- 9. Perform the update
    IF v_field = 'approver_1_id' THEN
        UPDATE public.value_event
        SET approver_1_id = v_caller_member_id,
            status = CASE
                WHEN approver_2_id IS NOT NULL THEN 'confirmed'
                ELSE status
            END
        WHERE id = event_id AND approver_1_id IS NULL;
    ELSE
        UPDATE public.value_event
        SET approver_2_id = v_caller_member_id,
            status = CASE
                WHEN approver_1_id IS NOT NULL THEN 'confirmed'
                ELSE status
            END
        WHERE id = event_id AND approver_2_id IS NULL;
    END IF;

    -- 10. Re-enable the append-only trigger
    ALTER TABLE public.value_event ENABLE TRIGGER trg_append_only_value_event;

    RETURN jsonb_build_object(
        'success', true,
        'message', 'Value event approved successfully',
        'event_id', event_id,
        'approved_as', v_field,
        'approved_by', v_caller_member_id,
        'fully_confirmed', v_now_confirmed
    );

EXCEPTION WHEN OTHERS THEN
    -- Ensure the trigger is re-enabled even on error
    ALTER TABLE public.value_event ENABLE TRIGGER trg_append_only_value_event;
    RAISE;
END;
$$;

-- Grant execute to authenticated users (PostgREST exposes it as an RPC)
GRANT EXECUTE ON FUNCTION public.is_admin() TO authenticated;
GRANT EXECUTE ON FUNCTION public.confirm_value_event(UUID) TO authenticated;

-- Notify PostgREST to reload schema
NOTIFY pgrst, 'reload schema';
