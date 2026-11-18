-- ==============================================================================
-- Lock down reward-share minting (P0, found 2026-11-09)
-- ==============================================================================
-- create_reward_shares_for_event(uuid) is SECURITY DEFINER and carried the
-- default EXECUTE grant to PUBLIC, anon, authenticated and service_role since
-- it was created (no migration ever revoked it). It performs no authorization
-- and no status check, so any caller -- including `anon` with the public
-- anon key via PostgREST /rest/v1/rpc/create_reward_shares_for_event -- could
-- mint PAYABLE L1/L2 shares for a pending_confirmation event, bypassing dual
-- sign-off (AGENTS.md §9.4) and inflating liquid_standing for redemption.
--
-- Fix, two layers:
--   1. EXECUTE only for the owner. Its sole caller is confirm_value_event
--      (SECURITY DEFINER, same owner), which keeps working.
--   2. The function refuses any event that is not 'confirmed' (23001), so a
--      future grant mistake or a new definer caller cannot mint early.
--      confirm_value_event sets status = 'confirmed' before calling it.
--
-- Detection query for databases that ran with the old grant (run as owner):
--   SELECT rs.* FROM public.reward_share rs
--     JOIN public.value_event ve ON ve.id = rs.value_event_id
--    WHERE ve.status <> 'confirmed'
--       OR (SELECT count(*) FROM public.value_event_approval a
--            WHERE a.value_event_id = ve.id) < 2;
-- Idempotent: CREATE OR REPLACE + REVOKE.
-- ==============================================================================

CREATE OR REPLACE FUNCTION public.create_reward_shares_for_event(p_event_id UUID)
RETURNS INTEGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
    v_actor_id     UUID;
    v_event_amount NUMERIC(18,4);
    v_status       TEXT;
    v_backer_l1    UUID;
    v_backer_l2    UUID;
    v_pct_l1       NUMERIC(6,4);
    v_pct_l2       NUMERIC(6,4);
    v_amount_l1    NUMERIC(18,4);
    v_amount_l2    NUMERIC(18,4);
    v_inserted     INTEGER := 0;
    v_rows         INTEGER;
BEGIN
    -- Event context
    SELECT actor_id, amount, status INTO v_actor_id, v_event_amount, v_status
    FROM public.value_event
    WHERE id = p_event_id;

    IF NOT FOUND THEN
        RAISE EXCEPTION 'create_reward_shares_for_event: value event % not found', p_event_id
            USING ERRCODE = 'no_data_found';
    END IF;

    -- Shares exist only for fully signed-off events (§9.4).
    IF v_status IS DISTINCT FROM 'confirmed' THEN
        RAISE EXCEPTION 'create_reward_shares_for_event: value event % is not confirmed', p_event_id
            USING ERRCODE = 'restrict_violation';
    END IF;

    -- Active configured percentages (fall back to the plan's 70/30)
    SELECT (value->>'level_1')::numeric, (value->>'level_2')::numeric
    INTO v_pct_l1, v_pct_l2
    FROM public.rule_config
    WHERE key = 'reward_percentages' AND is_active
    LIMIT 1;

    IF v_pct_l1 IS NULL OR v_pct_l2 IS NULL THEN
        v_pct_l1 := 0.70;
        v_pct_l2 := 0.30;
    END IF;

    -- Resolve the step-up chain from `backing`:
    --   L1 = direct backer of the actor, L2 = backer of the L1 backer.
    SELECT backer_id INTO v_backer_l1 FROM public.backing
    WHERE backed_id = v_actor_id LIMIT 1;

    IF v_backer_l1 IS NOT NULL THEN
        SELECT backer_id INTO v_backer_l2 FROM public.backing
        WHERE backed_id = v_backer_l1 LIMIT 1;
    END IF;

    -- Level 1 share (payable immediately: MVP holds are enforced upstream by
    -- the dual sign-off and standing rules, not by a share-maturity clock).
    IF v_backer_l1 IS NOT NULL THEN
        v_amount_l1 := round(v_event_amount * v_pct_l1, 4);
        IF v_amount_l1 > 0 THEN
            INSERT INTO public.reward_share (value_event_id, recipient_id, level, amount, status)
            VALUES (p_event_id, v_backer_l1, 1, v_amount_l1, 'payable')
            ON CONFLICT (value_event_id, level) DO NOTHING;
            GET DIAGNOSTICS v_inserted = ROW_COUNT;
        END IF;
    END IF;

    -- Level 2 share (only when the chain has a second level)
    IF v_backer_l2 IS NOT NULL THEN
        v_amount_l2 := round(v_event_amount * v_pct_l2, 4);
        IF v_amount_l2 > 0 THEN
            INSERT INTO public.reward_share (value_event_id, recipient_id, level, amount, status)
            VALUES (p_event_id, v_backer_l2, 2, v_amount_l2, 'payable')
            ON CONFLICT (value_event_id, level) DO NOTHING;
            GET DIAGNOSTICS v_rows = ROW_COUNT;
            v_inserted := v_inserted + v_rows;
        END IF;
    END IF;

    RETURN v_inserted;
END;
$$;

REVOKE ALL ON FUNCTION public.create_reward_shares_for_event(UUID)
    FROM PUBLIC, anon, authenticated, service_role;

COMMENT ON FUNCTION public.create_reward_shares_for_event(UUID) IS
    'Internal: mints L1/L2 reward shares for a CONFIRMED value event (23001 otherwise). Owner-only EXECUTE; called by confirm_value_event in the final sign-off transaction (20261109000000).';

NOTIFY pgrst, 'reload schema';
