-- ==============================================================================
-- SECURITY HARDENING MIGRATION (P0 fixes from AUDIT.md, 6 Oct 2026)
--
-- 1. value_event.status domain + sign-off consistency constraints
-- 2. Database-enforced webhook idempotency (unique index on ERPNext deal ref)
-- 3. EXECUTE lockdown on SECURITY DEFINER functions (anon revoked)
-- 4. Client-role write revokes on all ledger tables (writes only via service
--    role / SECURITY DEFINER RPCs)
-- 5. Append-only trigger now allowlists internal writes via a
--    transaction-local GUC instead of ALTER TABLE DISABLE TRIGGER
-- 6. confirm_value_event rewritten:
--      - only admins (or pre-designated approvers) may sign off
--      - only pending events can be signed
--      - actor can never approve own event (kept)
--      - concurrent-safe slot fill (WHERE guard + row-count check)
-- ==============================================================================

-- ------------------------------------------------------------------------------
-- 1. Status domain + consistency constraints
-- ------------------------------------------------------------------------------
ALTER TABLE public.value_event
    DROP CONSTRAINT IF EXISTS value_event_status_valid;

ALTER TABLE public.value_event
    ADD CONSTRAINT value_event_status_valid
    CHECK (status IN ('pending_confirmation', 'confirmed', 'rejected'));

-- Directional (not biconditional) so the webhook may still insert a
-- pending event with pre-designated approver slots populated.
ALTER TABLE public.value_event
    DROP CONSTRAINT IF EXISTS value_event_signoff_consistency;

ALTER TABLE public.value_event
    ADD CONSTRAINT value_event_signoff_consistency
    CHECK (
        status <> 'confirmed'
        OR (approver_1_id IS NOT NULL AND approver_2_id IS NOT NULL)
    );

-- ------------------------------------------------------------------------------
-- 2. Database-enforced webhook idempotency + fast idempotency lookup.
--    Partial index: only rows that actually carry an ERPNext deal ref are
--    indexed, so legacy/manual rows without one can never collide. The
--    webhook 400s earlier when no deal reference is present.
-- ------------------------------------------------------------------------------
CREATE UNIQUE INDEX IF NOT EXISTS value_event_erpnext_deal_id_key
    ON public.value_event ((metadata->>'erpnext_deal_id'))
    WHERE metadata->>'erpnext_deal_id' IS NOT NULL;

-- ------------------------------------------------------------------------------
-- 3. EXECUTE lockdown on SECURITY DEFINER functions
--    confirm_value_event: authenticated only (authorization enforced inside).
--    is_admin: authenticated only (prevents anonymous admin-status probing).
--    current_member_id: authenticated only (defense in depth).
-- ------------------------------------------------------------------------------
REVOKE EXECUTE ON FUNCTION public.confirm_value_event(UUID) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.confirm_value_event(UUID) TO authenticated, service_role;

REVOKE EXECUTE ON FUNCTION public.is_admin() FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.is_admin() TO authenticated, service_role;

REVOKE EXECUTE ON FUNCTION public.current_member_id() FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.current_member_id() TO authenticated, service_role;

-- ------------------------------------------------------------------------------
-- 4. Ledger tables are written exclusively by the service role (webhook) and
--    SECURITY DEFINER RPCs. Client roles get read-only access; RLS SELECT
--    policies continue to apply on top of these grants.
-- ------------------------------------------------------------------------------
REVOKE INSERT, UPDATE ON
    public.member,
    public.joining_edge,
    public.backing,
    public.value_event,
    public.value_event_approval,
    public.reward_share
FROM anon, authenticated;

-- ------------------------------------------------------------------------------
-- 5. Append-only trigger: transaction-scoped internal-write allowlist.
--    SECURITY DEFINER RPCs (and the service role) set
--    app.ledger_internal_write = 'on' with set_config(..., is_local => true),
--    so the flag dies with the transaction — no leaked shared state, no
--    DISABLE TRIGGER races.
--
--    Security note: a client session that sets this GUC itself still cannot
--    write, because client roles have INSERT/UPDATE revoked (section 4). The
--    GUC only matters for roles that already hold the grant.
-- ------------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.enforce_append_only()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
BEGIN
    -- Allowlisted internal write (SECURITY DEFINER RPCs). Must RETURN NEW:
    -- in a BEFORE trigger, RETURN NULL would silently CANCEL the row
    -- operation rather than allow it.
    -- DELETEs are never allowlisted: the ledger has no internal delete path.
    IF TG_OP = 'UPDATE'
       AND current_setting('app.ledger_internal_write', true) = 'on' THEN
        RETURN NEW;
    END IF;

    RAISE EXCEPTION 'Cryptographic ledger violation: Table % is strictly append-only. % operations are forbidden.',
        TG_TABLE_NAME, TG_OP
        USING ERRCODE = 'restrict_violation';
END;
$$;

-- ------------------------------------------------------------------------------
-- 6. confirm_value_event — authorization-hardened rewrite
-- ------------------------------------------------------------------------------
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
    v_updated_count INT := 0;
    v_reward_shares INT := 0;
BEGIN
    -- 1. Caller must be authenticated
    v_caller_auth_id := auth.uid();
    IF v_caller_auth_id IS NULL THEN
        RAISE EXCEPTION 'Authentication required' USING ERRCODE = 'insufficient_privilege';
    END IF;

    -- 2. Caller must resolve to an active member
    SELECT id INTO v_caller_member_id
    FROM public.member
    WHERE auth_id = v_caller_auth_id AND status = 'active';

    IF v_caller_member_id IS NULL THEN
        RAISE EXCEPTION 'No active member record found for this user'
            USING ERRCODE = 'insufficient_privilege';
    END IF;

    v_caller_is_admin := public.is_admin();

    -- 3. Fetch the event. Not-found and not-authorized MUST be
    --    indistinguishable: this function is SECURITY DEFINER, so a
    --    pre-authorization error here would let any authenticated member
    --    probe arbitrary event UUIDs for existence.
    SELECT * INTO v_event
    FROM public.value_event
    WHERE id = event_id;

    -- 4. AUTHORIZATION: only an active admin, or a member recorded in a
    --    pre-designated approver slot, may interact with sign-off.
    --    Enforced BEFORE any state-dependent early return so the response
    --    never leaks an event's existence or confirmation state to
    --    unauthorized callers.
    IF v_event IS NULL
       OR (
            NOT v_caller_is_admin
            AND v_event.approver_1_id IS DISTINCT FROM v_caller_member_id
            AND v_event.approver_2_id IS DISTINCT FROM v_caller_member_id
       ) THEN
        RAISE EXCEPTION
            'Not authorized: only administrators or designated approvers can sign off value events'
            USING ERRCODE = 'insufficient_privilege';
    END IF;

    -- 5. The actor can never approve their own event (even as admin)
    IF v_event.actor_id = v_caller_member_id THEN
        RAISE EXCEPTION 'You cannot approve your own value event'
            USING ERRCODE = 'restrict_violation';
    END IF;

    -- 6. Idempotent early return for already-confirmed events
    IF v_event.status = 'confirmed' THEN
        RETURN jsonb_build_object(
            'success', true,
            'message', 'This event is already fully confirmed',
            'event_id', event_id,
            'fully_confirmed', true,
            'reward_shares_created', 0
        );
    END IF;

    -- 7. Caller already signed (designated slot filled by them)
    IF v_event.approver_1_id = v_caller_member_id
       OR v_event.approver_2_id = v_caller_member_id THEN
        RETURN jsonb_build_object(
            'success', true,
            'message', 'You have already approved this event',
            'event_id', event_id,
            'already_approved', true,
            'fully_confirmed', (v_event.approver_1_id IS NOT NULL AND v_event.approver_2_id IS NOT NULL),
            'reward_shares_created', 0
        );
    END IF;

    -- 8. Both slots filled but status still pending (legacy/designation data):
    --    admins repair the status; non-admins get an idempotent success.
    IF v_event.approver_1_id IS NOT NULL AND v_event.approver_2_id IS NOT NULL THEN
        IF v_caller_is_admin THEN
            PERFORM set_config('app.ledger_internal_write', 'on', true);
            UPDATE public.value_event
            SET status = 'confirmed'
            WHERE id = event_id AND status = 'pending_confirmation';
            -- Reward shares are created with the confirmation (audit High 7)
            v_reward_shares := public.create_reward_shares_for_event(event_id);
        END IF;
        RETURN jsonb_build_object(
            'success', true,
            'message', 'This event is already fully confirmed',
            'event_id', event_id,
            'fully_confirmed', true,
            'reward_shares_created', v_reward_shares
        );
    END IF;

    -- 9. Fill the open slot. The WHERE guard makes the fill atomic against
    --    concurrent approvals; the GUC allowlists this write for the
    --    append-only trigger and is transaction-local (auto-cleared).
    PERFORM set_config('app.ledger_internal_write', 'on', true);

    IF v_event.approver_1_id IS NULL THEN
        v_field := 'approver_1_id';
        UPDATE public.value_event
        SET approver_1_id = v_caller_member_id,
            status = CASE WHEN approver_2_id IS NOT NULL THEN 'confirmed' ELSE status END
        WHERE id = event_id AND approver_1_id IS NULL;
    ELSE
        v_field := 'approver_2_id';
        UPDATE public.value_event
        SET approver_2_id = v_caller_member_id,
            status = CASE WHEN approver_1_id IS NOT NULL THEN 'confirmed' ELSE status END
        WHERE id = event_id AND approver_2_id IS NULL;
    END IF;

    GET DIAGNOSTICS v_updated_count = ROW_COUNT;
    IF v_updated_count = 0 THEN
        RAISE EXCEPTION 'Concurrent update detected: the approver slot was filled during approval. No change made.'
            USING ERRCODE = 'serialization_failure';
    END IF;

    -- Record into append-only value_event_approval ledger table
    INSERT INTO public.value_event_approval (
        value_event_id, approver_id, approval_slot, approval_type
    ) VALUES (
        event_id, v_caller_member_id, v_field,
        CASE WHEN v_caller_is_admin THEN 'admin' ELSE 'designated' END
    ) ON CONFLICT (value_event_id, approver_id) DO NOTHING;

    -- Reward shares are created in the SAME transaction as the final sign-off
    -- (audit High 7). Percentages come from rule_config; idempotent per event.
    IF v_field = 'approver_2_id' OR v_event.approver_2_id IS NOT NULL THEN
        v_reward_shares := public.create_reward_shares_for_event(event_id);
    END IF;

    RETURN jsonb_build_object(
        'success', true,
        'message', 'Value event approved successfully',
        'event_id', event_id,
        'approved_as', v_field,
        'approved_by', v_caller_member_id,
        -- Complete iff the OTHER slot was already set before this fill:
        --   fill approver_2  => approver_1 was necessarily set => complete.
        --   fill approver_1  => complete only if approver_2 was pre-assigned.
        'fully_confirmed',
        (v_field = 'approver_2_id' OR v_event.approver_2_id IS NOT NULL),
        'reward_shares_created', v_reward_shares
    );
END;
$$;

NOTIFY pgrst, 'reload schema';
