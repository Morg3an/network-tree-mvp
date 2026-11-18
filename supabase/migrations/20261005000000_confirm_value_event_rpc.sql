-- ==============================================================================
-- CONFIRM VALUE EVENT RPC & APPROVAL LEDGER SUITE (P0 SECURITY FIX)
-- 1. Introduces the append-only public.value_event_approval ledger table for dual sign-offs.
-- 2. Eliminates ALTER TABLE DISABLE TRIGGER bypass completely.
-- 3. Restricts approval authority to administrators (public.is_admin() = true) or designated approvers.
-- 4. Preserves cryptographic append-only integrity across all ledger tables.
-- ==============================================================================

-- 1. Helper function: Determine if current session belongs to an active administrator
-- NOTE (migration-chain fix): this interim body consults only member metadata.
-- It is re-emitted in its final member_role-based form by
-- 20261013000001_rbac_admin_role.sql, which is also where public.member_role
-- is created. Referencing member_role here would fail body validation on a
-- fresh chain replay, because the table does not exist yet at this point.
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

-- 2. Update enforce_append_only() to allow internal writes gated by transaction-scoped GUC
--    This completely replaces the hazardous ALTER TABLE DISABLE TRIGGER bypass pattern.
CREATE OR REPLACE FUNCTION public.enforce_append_only()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
BEGIN
    IF TG_OP = 'UPDATE'
       AND current_setting('app.ledger_internal_write', true) = 'on' THEN
        RETURN NEW;
    END IF;

    RAISE EXCEPTION 'Cryptographic ledger violation: Table % is strictly append-only. % operations are forbidden.',
        TG_TABLE_NAME, TG_OP
        USING ERRCODE = 'restrict_violation';
END;
$$;

-- 3. Dedicated Append-Only Approval Table: value_event_approval
CREATE TABLE IF NOT EXISTS public.value_event_approval (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    value_event_id UUID NOT NULL REFERENCES public.value_event(id) ON DELETE RESTRICT,
    approver_id UUID NOT NULL REFERENCES public.member(id) ON DELETE RESTRICT,
    approval_slot TEXT NOT NULL CHECK (approval_slot IN ('approver_1_id', 'approver_2_id')),
    approval_type TEXT NOT NULL DEFAULT 'admin' CHECK (approval_type IN ('admin', 'designated')),
    created_at TIMESTAMPTZ NOT NULL DEFAULT timezone('utc'::text, now()),
    CONSTRAINT uq_event_approver UNIQUE (value_event_id, approver_id),
    CONSTRAINT uq_event_slot UNIQUE (value_event_id, approval_slot)
);

COMMENT ON TABLE public.value_event_approval IS
    'Dedicated append-only ledger of value event sign-offs. Replaces mutable trigger-disabling updates on value_event. Exactly two distinct approvals confirm an event.';

CREATE INDEX IF NOT EXISTS idx_value_event_approval_event ON public.value_event_approval(value_event_id);
CREATE INDEX IF NOT EXISTS idx_value_event_approval_approver ON public.value_event_approval(approver_id);

ALTER TABLE public.value_event_approval ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.value_event_approval FROM anon, authenticated, PUBLIC;
GRANT SELECT ON public.value_event_approval TO authenticated, service_role;
GRANT INSERT ON public.value_event_approval TO service_role;

DROP POLICY IF EXISTS value_event_approval_select ON public.value_event_approval;
CREATE POLICY value_event_approval_select ON public.value_event_approval
    FOR SELECT TO authenticated
    USING (
        approver_id = public.current_member_id()
        OR public.is_admin()
        OR EXISTS (
            SELECT 1 FROM public.value_event ve
            WHERE ve.id = value_event_id
              AND (ve.actor_id = public.current_member_id()
                   OR EXISTS (
                       SELECT 1 FROM public.reward_share rs
                       WHERE rs.value_event_id = ve.id
                         AND rs.recipient_id = public.current_member_id()
                   ))
        )
    );

DROP TRIGGER IF EXISTS trg_append_only_value_event_approval ON public.value_event_approval;
CREATE TRIGGER trg_append_only_value_event_approval
    BEFORE UPDATE OR DELETE ON public.value_event_approval
    FOR EACH ROW
    EXECUTE FUNCTION public.enforce_append_only();

-- 4. Update value_event RLS policy to allow active admins to review pending events for sign-off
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

-- 5. Confirm Value Event RPC Function (P0 Security Rewrite)
CREATE OR REPLACE FUNCTION public.confirm_value_event(event_id UUID)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
    v_caller_auth_id UUID;
    v_caller_member_id UUID;
    v_caller_is_admin BOOLEAN;
    v_event RECORD;
    v_field TEXT;
    v_now_confirmed BOOLEAN := false;
    v_updated_count INT := 0;
    v_reward_shares INT := 0;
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

    v_caller_is_admin := public.is_admin();

    -- 3. Fetch the event. Not-found and not-authorized MUST be indistinguishable
    --    to prevent UUID existence probing by unauthorized callers.
    SELECT * INTO v_event
    FROM public.value_event
    WHERE id = event_id;

    -- 4. AUTHORIZATION: only active admins or pre-designated approvers can sign off
    IF v_event IS NULL
       OR (
           NOT v_caller_is_admin
           AND v_event.approver_1_id IS DISTINCT FROM v_caller_member_id
           AND v_event.approver_2_id IS DISTINCT FROM v_caller_member_id
       ) THEN
        RAISE EXCEPTION 'Not authorized: only administrators or designated approvers can sign off value events'
            USING ERRCODE = 'insufficient_privilege';
    END IF;

    -- 5. Actor cannot approve their own event
    IF v_event.actor_id = v_caller_member_id THEN
        RAISE EXCEPTION 'You cannot approve your own value event' USING ERRCODE = 'restrict_violation';
    END IF;

    -- 6. Idempotent return if already confirmed
    IF v_event.status = 'confirmed' THEN
        RETURN jsonb_build_object(
            'success', true,
            'message', 'This event is already fully confirmed',
            'event_id', event_id,
            'fully_confirmed', true,
            'reward_shares_created', 0
        );
    END IF;

    -- 7. Check if caller already approved (in value_event_approval or pre-assigned slot)
    IF v_event.approver_1_id = v_caller_member_id OR v_event.approver_2_id = v_caller_member_id
       OR EXISTS (
           SELECT 1 FROM public.value_event_approval
           WHERE value_event_id = event_id AND approver_id = v_caller_member_id
       ) THEN
        -- If designated slot was pre-filled on insert, ensure approval ledger row exists
        IF NOT EXISTS (
            SELECT 1 FROM public.value_event_approval
            WHERE value_event_id = event_id AND approver_id = v_caller_member_id
        ) THEN
            INSERT INTO public.value_event_approval (
                value_event_id, approver_id, approval_slot, approval_type
            ) VALUES (
                event_id, v_caller_member_id,
                CASE WHEN v_event.approver_1_id = v_caller_member_id THEN 'approver_1_id' ELSE 'approver_2_id' END,
                CASE WHEN v_caller_is_admin THEN 'admin' ELSE 'designated' END
            ) ON CONFLICT (value_event_id, approver_id) DO NOTHING;
        END IF;

        RETURN jsonb_build_object(
            'success', true,
            'message', 'You have already approved this event',
            'event_id', event_id,
            'already_approved', true,
            'fully_confirmed', (v_event.approver_1_id IS NOT NULL AND v_event.approver_2_id IS NOT NULL),
            'reward_shares_created', 0
        );
    END IF;

    -- 8. Both slots already filled but status pending (legacy / edge state)
    IF v_event.approver_1_id IS NOT NULL AND v_event.approver_2_id IS NOT NULL THEN
        IF v_caller_is_admin THEN
            PERFORM set_config('app.ledger_internal_write', 'on', true);
            UPDATE public.value_event
            SET status = 'confirmed'
            WHERE id = event_id AND status = 'pending_confirmation';

            IF to_regproc('public.create_reward_shares_for_event') IS NOT NULL THEN
                EXECUTE 'SELECT public.create_reward_shares_for_event($1)' INTO v_reward_shares USING event_id;
            END IF;
        END IF;

        RETURN jsonb_build_object(
            'success', true,
            'message', 'This event is already fully confirmed',
            'event_id', event_id,
            'fully_confirmed', true,
            'reward_shares_created', v_reward_shares
        );
    END IF;

    -- 9. Determine which approver slot to fill
    IF v_event.approver_1_id IS NULL AND NOT EXISTS (
        SELECT 1 FROM public.value_event_approval
        WHERE value_event_id = event_id AND approval_slot = 'approver_1_id'
    ) THEN
        v_field := 'approver_1_id';
        v_now_confirmed := (v_event.approver_2_id IS NOT NULL OR EXISTS (
            SELECT 1 FROM public.value_event_approval
            WHERE value_event_id = event_id AND approval_slot = 'approver_2_id'
        ));
    ELSE
        v_field := 'approver_2_id';
        v_now_confirmed := true;
    END IF;

    -- 10. Record into append-only approval ledger table
    INSERT INTO public.value_event_approval (
        value_event_id, approver_id, approval_slot, approval_type
    ) VALUES (
        event_id, v_caller_member_id, v_field,
        CASE WHEN v_caller_is_admin THEN 'admin' ELSE 'designated' END
    );

    -- 11. Controlled internal sync of value_event (gated by local GUC, no DISABLE TRIGGER)
    PERFORM set_config('app.ledger_internal_write', 'on', true);

    IF v_field = 'approver_1_id' THEN
        UPDATE public.value_event
        SET approver_1_id = v_caller_member_id,
            status = CASE WHEN approver_2_id IS NOT NULL THEN 'confirmed' ELSE status END
        WHERE id = event_id AND approver_1_id IS NULL;
    ELSE
        UPDATE public.value_event
        SET approver_2_id = v_caller_member_id,
            status = CASE WHEN approver_1_id IS NOT NULL THEN 'confirmed' ELSE status END
        WHERE id = event_id AND approver_2_id IS NULL;
    END IF;

    GET DIAGNOSTICS v_updated_count = ROW_COUNT;
    IF v_updated_count = 0 THEN
        RAISE EXCEPTION 'Concurrent update detected: approver slot was filled during approval'
            USING ERRCODE = 'serialization_failure';
    END IF;

    -- 12. Create reward shares in the same transaction upon final confirmation
    IF v_now_confirmed AND to_regproc('public.create_reward_shares_for_event') IS NOT NULL THEN
        EXECUTE 'SELECT public.create_reward_shares_for_event($1)' INTO v_reward_shares USING event_id;
    END IF;

    RETURN jsonb_build_object(
        'success', true,
        'message', 'Value event approved successfully',
        'event_id', event_id,
        'approved_as', v_field,
        'approved_by', v_caller_member_id,
        'fully_confirmed', v_now_confirmed,
        'reward_shares_created', v_reward_shares
    );
END;
$$;

-- Grant execute to authenticated users (PostgREST exposes it as an RPC)
REVOKE EXECUTE ON FUNCTION public.confirm_value_event(UUID) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.confirm_value_event(UUID) TO authenticated, service_role;

REVOKE EXECUTE ON FUNCTION public.is_admin() FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.is_admin() TO authenticated, service_role;

-- Notify PostgREST to reload schema
NOTIFY pgrst, 'reload schema';
