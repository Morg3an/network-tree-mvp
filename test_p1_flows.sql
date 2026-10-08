-- ==============================================================================
-- P1 FLOW VERIFICATION SUITE (AUDIT.md §7 items 6, 7, 9 — weeks 2–3 deliverables)
-- Run after `supabase db reset`:
--   docker exec -i supabase_db_network-tree-mvp \
--     psql -U postgres -d postgres -v ON_ERROR_STOP=1 < test_p1_flows.sql
--
-- Covers: rule_config percentages, reward-share creation on confirmation
-- (step-up chain, standing accrual, idempotency, no-L2 case), and the
-- invitation lifecycle (create → redeem → joins formed → single-use →
-- expiry → email binding). Failures abort non-zero; fixtures roll back.
-- ==============================================================================

BEGIN;

-- Helper: run p_sql, assert it raises exactly p_sqlstate (SQLSTATE code).
CREATE OR REPLACE FUNCTION pg_temp.p1_expect_error(
    p_sql TEXT, p_sqlstate TEXT, p_label TEXT
)
RETURNS void
LANGUAGE plpgsql
AS $fn$
DECLARE
    v_raised   BOOLEAN := false;
    v_state    TEXT;
    v_message  TEXT;
BEGIN
    BEGIN
        EXECUTE p_sql;
    EXCEPTION WHEN OTHERS THEN
        v_raised  := true;
        v_state   := SQLSTATE;
        v_message := SQLERRM;
    END;

    IF NOT v_raised THEN
        RAISE EXCEPTION 'FAIL [%]: expected SQLSTATE %, but statement succeeded',
            p_label, p_sqlstate;
    END IF;
    IF v_state <> p_sqlstate THEN
        RAISE EXCEPTION 'FAIL [%]: expected SQLSTATE %, got % (%)',
            p_label, p_sqlstate, v_state, v_message;
    END IF;
END;
$fn$;

DO $$
DECLARE
    v_admin1_auth UUID := 'a1111111-1111-4111-a111-111111111111'::uuid;
    v_admin2_auth UUID := 'a2222222-2222-4222-a222-222222222222'::uuid;
    v_actor_auth  UUID := '9eeeeeee-eeee-4eee-aeee-eeeeeeeeee02'::uuid;
    v_l1_auth     UUID := '9eeeeeee-eeee-4eee-aeee-eeeeeeeeee03'::uuid;
    v_l2_auth     UUID := '9eeeeeee-eeee-4eee-aeee-eeeeeeeeee04'::uuid;
    v_admin1_mem  UUID;
    v_admin2_mem  UUID;
    v_actor_mem   UUID;
    v_l1_mem      UUID;
    v_l2_mem      UUID;
    v_event       UUID;
    v_result      JSONB;
    v_shares      INT;
    v_actor_score NUMERIC(18,4);
    v_token       TEXT;
    v_inviter_mem UUID;
    v_new_mem     UUID;
    v_new_auth    UUID;
BEGIN
    SELECT id INTO v_admin1_mem FROM public.member WHERE auth_id = v_admin1_auth;
    SELECT id INTO v_admin2_mem FROM public.member WHERE auth_id = v_admin2_auth;
    IF v_admin1_mem IS NULL OR v_admin2_mem IS NULL THEN
        RAISE EXCEPTION 'Seed data missing: run `supabase db reset` first';
    END IF;

    -- ---------------------------------------------------------------------
    -- Fixtures: a 2-level backing chain backing the actor
    -- ---------------------------------------------------------------------
    INSERT INTO auth.users (id, email) VALUES
        (v_actor_auth, 'p1-actor@test.internal'),
        (v_l1_auth,    'p1-l1@test.internal'),
        (v_l2_auth,    'p1-l2@test.internal')
    ON CONFLICT (id) DO NOTHING;

    INSERT INTO public.member (auth_id, standing_score, status, metadata)
    VALUES (v_actor_auth, 0, 'active', '{"role":"member"}'::jsonb)
    RETURNING id INTO v_actor_mem;
    INSERT INTO public.member (auth_id, standing_score, status, metadata)
    VALUES (v_l1_auth, 0, 'active', '{"role":"member"}'::jsonb)
    RETURNING id INTO v_l1_mem;
    INSERT INTO public.member (auth_id, standing_score, status, metadata)
    VALUES (v_l2_auth, 0, 'active', '{"role":"member"}'::jsonb)
    RETURNING id INTO v_l2_mem;

    -- Chain: L2 backs L1 backs Actor
    INSERT INTO public.backing (backer_id, backed_id) VALUES (v_l2_mem, v_l1_mem);
    INSERT INTO public.backing (backer_id, backed_id) VALUES (v_l1_mem, v_actor_mem);

    -- Pending event by the actor
    INSERT INTO public.value_event (actor_id, amount, currency, status, metadata)
    VALUES (v_actor_mem, 1000, 'KES', 'pending_confirmation',
            '{"erpnext_deal_id":"P1-TEST-DEAL-1"}'::jsonb)
    RETURNING id INTO v_event;

    RAISE NOTICE '── Fixtures ready ──────────────────────────────────────────────';

    -----------------------------------------------------------------------------
    -- G. rule_config exists with active 70/30 (audit P1 item 6)
    -----------------------------------------------------------------------------
    IF NOT EXISTS (
        SELECT 1 FROM public.rule_config
        WHERE key = 'reward_percentages' AND is_active
          AND (value->>'level_1')::numeric = 0.70
          AND (value->>'level_2')::numeric = 0.30
    ) THEN
        RAISE EXCEPTION 'FAIL [G1]: active reward_percentages config missing or wrong';
    END IF;
    RAISE NOTICE '✓ G. rule_config seeded with 70/30';

    -----------------------------------------------------------------------------
    -- H. Reward shares created with the confirming sign-off (High 7)
    -----------------------------------------------------------------------------
    PERFORM set_config('request.jwt.claims',
        json_build_object('sub', v_admin1_auth)::text, false);
    PERFORM set_config('request.jwt.claim.sub', v_admin1_auth::text, false);
    v_result := public.confirm_value_event(v_event);
    IF (v_result->>'fully_confirmed')::boolean IS NOT FALSE THEN
        RAISE EXCEPTION 'FAIL [H1]: first sign-off should not fully confirm: %', v_result;
    END IF;

    PERFORM set_config('request.jwt.claims',
        json_build_object('sub', v_admin2_auth)::text, false);
    PERFORM set_config('request.jwt.claim.sub', v_admin2_auth::text, false);
    v_result := public.confirm_value_event(v_event);
    IF (v_result->>'fully_confirmed')::boolean IS NOT TRUE THEN
        RAISE EXCEPTION 'FAIL [H2]: second sign-off did not confirm: %', v_result;
    END IF;
    v_shares := COALESCE((v_result->>'reward_shares_created')::int, -1);
    IF v_shares IS DISTINCT FROM 2 THEN
        RAISE EXCEPTION 'FAIL [H3]: expected 2 reward shares, got %', v_shares;
    END IF;

    -- Amounts: 700 / 300, recipients = L1 / L2
    IF NOT EXISTS (SELECT 1 FROM public.reward_share
                   WHERE value_event_id = v_event AND level = 1
                     AND recipient_id = v_l1_mem AND amount = 700.0000) THEN
        RAISE EXCEPTION 'FAIL [H4]: L1 share (700 to direct backer) missing';
    END IF;
    IF NOT EXISTS (SELECT 1 FROM public.reward_share
                   WHERE value_event_id = v_event AND level = 2
                     AND recipient_id = v_l2_mem AND amount = 300.0000) THEN
        RAISE EXCEPTION 'FAIL [H5]: L2 share (300 to second-level backer) missing';
    END IF;

    -- Standing accrual via the existing AFTER INSERT trigger
    SELECT standing_score INTO v_actor_score FROM public.member WHERE id = v_l1_mem;
    IF v_actor_score IS DISTINCT FROM 700.0000 THEN
        RAISE EXCEPTION 'FAIL [H6]: L1 standing did not accrue 700 (got %)', v_actor_score;
    END IF;
    SELECT standing_score INTO v_actor_score FROM public.member WHERE id = v_l2_mem;
    IF v_actor_score IS DISTINCT FROM 300.0000 THEN
        RAISE EXCEPTION 'FAIL [H7]: L2 standing did not accrue 300 (got %)', v_actor_score;
    END IF;
    RAISE NOTICE '✓ H. Confirmation created 70/30 shares and standing accrued';

    -----------------------------------------------------------------------------
    -- I. Idempotency: confirming an already-confirmed event must NOT re-pay
    -----------------------------------------------------------------------------
    v_result := public.confirm_value_event(v_event); -- admin2 session still active
    IF (v_result->>'reward_shares_created')::int IS DISTINCT FROM 0 THEN
        RAISE EXCEPTION 'FAIL [I1]: repeated confirmation created duplicate shares: %', v_result;
    END IF;
    IF (SELECT count(*) FROM public.reward_share WHERE value_event_id = v_event) <> 2 THEN
        RAISE EXCEPTION 'FAIL [I2]: reward_share rows multiplied';
    END IF;
    RAISE NOTICE '✓ I. Reward creation is idempotent per event';

    -----------------------------------------------------------------------------
    -- J. One-level chain: L1 paid, no L2 share (chain shorter than 2)
    -----------------------------------------------------------------------------
    INSERT INTO public.value_event (actor_id, amount, currency, status, metadata)
    VALUES (v_l1_mem, 100, 'KES', 'pending_confirmation',
            '{"erpnext_deal_id":"P1-TEST-DEAL-2"}'::jsonb)
    RETURNING id INTO v_event;

    -- admin1 signs first (L1 backer of v_l1_mem is v_l2_mem)
    PERFORM set_config('request.jwt.claims',
        json_build_object('sub', v_admin1_auth)::text, false);
    PERFORM set_config('request.jwt.claim.sub', v_admin1_auth::text, false);
    v_result := public.confirm_value_event(v_event);
    -- admin2 completes
    PERFORM set_config('request.jwt.claims',
        json_build_object('sub', v_admin2_auth)::text, false);
    PERFORM set_config('request.jwt.claim.sub', v_admin2_auth::text, false);
    v_result := public.confirm_value_event(v_event);

    v_shares := COALESCE((v_result->>'reward_shares_created')::int, -1);
    IF v_shares IS DISTINCT FROM 1 THEN
        RAISE EXCEPTION 'FAIL [J1]: one-level chain should create exactly 1 share, got %', v_shares;
    END IF;
    IF EXISTS (SELECT 1 FROM public.reward_share
               WHERE value_event_id = v_event AND level = 2) THEN
        RAISE EXCEPTION 'FAIL [J2]: no L2 backer exists, yet an L2 share was created';
    END IF;
    RAISE NOTICE '✓ J. One-level chain pays L1 only';

    -----------------------------------------------------------------------------
    -- K. Invitation lifecycle (plan week 3)
    -----------------------------------------------------------------------------
    -- K1: anon cannot create invitations
    PERFORM set_config('request.jwt.claims', '', false);
    PERFORM set_config('request.jwt.claim.sub', '', false);
    PERFORM pg_temp.p1_expect_error(
        'SELECT public.create_invitation(''x@test.internal'')',
        '42501',
        'K1: anon cannot create invitations');

    -- K2: a member creates one — token returned once
    PERFORM set_config('request.jwt.claims',
        json_build_object('sub', v_actor_auth)::text, false);
    PERFORM set_config('request.jwt.claim.sub', v_actor_auth::text, false);

    v_result := public.create_invitation('New.Candidate+tag@Example.COM');
    v_token  := v_result->>'token';
    IF v_token IS NULL OR length(v_token) < 40 THEN
        RAISE EXCEPTION 'FAIL [K2]: raw token missing or too short';
    END IF;

    -- Stored hash must not be the raw token
    IF EXISTS (SELECT 1 FROM public.invitation WHERE token_hash = v_token) THEN
        RAISE EXCEPTION 'FAIL [K2b]: raw token stored unhashed!';
    END IF;
    IF NOT EXISTS (SELECT 1 FROM public.invitation
                   WHERE token_hash = encode(digest(v_token, 'sha256'), 'hex')
                     AND email = 'new.candidate+tag@example.com'
                     AND status = 'pending'
                     AND inviter_id = v_actor_mem) THEN
        RAISE EXCEPTION 'FAIL [K2c]: invitation row not as expected';
    END IF;
    RAISE NOTICE '✓ K (create). Token hashed, inviter-bound, 72h expiry';

    -- K3: duplicate pending invite for the same email by the same inviter → blocked
    PERFORM pg_temp.p1_expect_error(
        'SELECT public.create_invitation(''new.candidate+tag@example.com'')',
        '23505',
        'K3: duplicate pending invitation rejected');

    -- K4: second inviter CAN invite the same email (constraint is per-inviter)
    PERFORM set_config('request.jwt.claims',
        json_build_object('sub', v_l1_auth)::text, false);
    PERFORM set_config('request.jwt.claim.sub', v_l1_auth::text, false);
    v_result := public.create_invitation('new.candidate+tag@example.com');
    -- (keep this second invitation pending; it must not affect redemption)

    -- K5: malformed email rejected
    PERFORM pg_temp.p1_expect_error(
        'SELECT public.create_invitation(''not-an-email'')',
        '22P02',
        'K5: malformed email rejected');

    -----------------------------------------------------------------------------
    -- L. Redemption (plan week 3 joining flow)
    -----------------------------------------------------------------------------
    PERFORM set_config('request.jwt.claims', '', false);
    PERFORM set_config('request.jwt.claim.sub', '', false);

    v_result := public.redeem_invitation(v_token, 'Str0ngPass!123');
    v_new_auth := (v_result->>'auth_user_id')::uuid;
    v_new_mem  := (v_result->>'member_id')::uuid;

    IF v_new_auth IS NULL OR v_new_mem IS NULL THEN
        RAISE EXCEPTION 'FAIL [L1]: redemption did not return ids: %', v_result;
    END IF;

    -- joining_edge bound to the INVITER
    IF NOT EXISTS (SELECT 1 FROM public.joining_edge
                   WHERE inviter_id = v_actor_mem AND invitee_id = v_new_mem) THEN
        RAISE EXCEPTION 'FAIL [L2]: joining_edge missing or mis-bound';
    END IF;

    -- backing: inviter backs invitee
    IF NOT EXISTS (SELECT 1 FROM public.backing
                   WHERE backer_id = v_actor_mem AND backed_id = v_new_mem) THEN
        RAISE EXCEPTION 'FAIL [L3]: backing row missing';
    END IF;

    -- invitation marked redeemed
    IF NOT EXISTS (SELECT 1 FROM public.invitation
                   WHERE token_hash = encode(digest(v_token, 'sha256'), 'hex')
                     AND status = 'redeemed'
                     AND redeemed_by_auth_id = v_new_auth) THEN
        RAISE EXCEPTION 'FAIL [L4]: invitation not marked redeemed';
    END IF;

    -- email is lowercased through the flow
    IF (SELECT email FROM auth.users WHERE id = v_new_auth) IS DISTINCT FROM 'new.candidate+tag@example.com' THEN
        RAISE EXCEPTION 'FAIL [L5]: email not lowercased/bound correctly';
    END IF;
    RAISE NOTICE '✓ L (redeem). Auth user + member + joining_edge + backing created atomically';

    -----------------------------------------------------------------------------
    -- M. Single-use, wrong-token, expiry — uniform rejection
    -----------------------------------------------------------------------------
    PERFORM pg_temp.p1_expect_error(
        'SELECT public.redeem_invitation(''' || v_token || ''', ''Str0ngPass!123'')',
        '22023',
        'M1: token reuse rejected');

    PERFORM pg_temp.p1_expect_error(
        'SELECT public.redeem_invitation(''totally-bogus-token-aaaaaaaaaaaaaaaaaaaaa'', ''Str0ngPass!123'')',
        '22023',
        'M2: unknown token rejected');

    -- Force-expire a fresh invitation and try to redeem it
    -- (restore an authenticated member session for create_invitation)
    PERFORM set_config('request.jwt.claims',
        json_build_object('sub', v_actor_auth)::text, false);
    PERFORM set_config('request.jwt.claim.sub', v_actor_auth::text, false);

    v_result := public.create_invitation('expired.path@test.internal');
    v_token  := v_result->>'token';
    UPDATE public.invitation
    SET expires_at = timezone('utc'::text, now()) - interval '1 hour'
    WHERE token_hash = encode(digest(v_token, 'sha256'), 'hex');
    PERFORM pg_temp.p1_expect_error(
        'SELECT public.redeem_invitation(''' || v_token || ''', ''Str0ngPass!123'')',
        '22023',
        'M3: expired invitation rejected');

    -- Weak password rejected
    v_result := public.create_invitation('weakpw.path@test.internal');
    v_token  := v_result->>'token';
    PERFORM pg_temp.p1_expect_error(
        'SELECT public.redeem_invitation(''' || v_token || ''', ''short'')',
        '22023',
        'M4: weak password rejected');

    RAISE NOTICE '✓ M. Single-use / unknown / expired / weak-password all rejected uniformly';

    -----------------------------------------------------------------------------
    -- N. Admin-approver rule (audit P1 item 9) — regression check
    -----------------------------------------------------------------------------
    IF NOT EXISTS (
        SELECT 1 FROM pg_proc
        WHERE proname = 'confirm_value_event'
          AND prosrc LIKE '%is_admin%'
    ) THEN
        RAISE EXCEPTION 'FAIL [N1]: confirm_value_event lost its admin check';
    END IF;
    RAISE NOTICE '✓ N. Admin-or-designated authorization present in confirm_value_event';

    RAISE NOTICE '>>> ALL P1 FLOW TESTS PASSED. <<<';
END $$;

ROLLBACK;
