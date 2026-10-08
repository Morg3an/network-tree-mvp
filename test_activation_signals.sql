-- ==============================================================================
-- ACTIVATION & IDENTITY SIGNAL SUITE (plan week 3/4 — audit §4.3, §6)
-- Run after `supabase db reset`:
--   docker exec -i supabase_db_network-tree-mvp \
--     psql -U postgres -d postgres -v ON_ERROR_STOP=1 < test_activation_signals.sql
--
-- Covers: activate_member authorization (admin-only, pending-only,
-- no existence probe for non-admins), member_select_admin RLS,
-- identity_signal append-only enforcement, client-role write lockdown,
-- and the email_verified signal recorded by redeem_invitation.
-- ==============================================================================

BEGIN;

CREATE OR REPLACE FUNCTION pg_temp.act_expect_error(
    p_sql TEXT, p_sqlstate TEXT, p_label TEXT
)
RETURNS void
LANGUAGE plpgsql
AS $fn$
DECLARE
    v_raised  BOOLEAN := false;
    v_state   TEXT;
    v_message TEXT;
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
    v_admin1_mem  UUID;
    v_plain_auth  UUID := '9eeeeeee-eeee-4eee-aeee-eeeeeeeeee21'::uuid;
    v_plain_mem   UUID;
    v_target_auth UUID := '9eeeeeee-eeee-4eee-aeee-eeeeeeeeee22'::uuid;
    v_target_mem  UUID;
    v_result      JSONB;
    v_token       TEXT;
    v_red_auth    UUID;
    v_red_mem     UUID;
BEGIN
    SELECT id INTO v_admin1_mem FROM public.member WHERE auth_id = v_admin1_auth;
    IF v_admin1_mem IS NULL THEN
        RAISE EXCEPTION 'Seed data missing: run `supabase db reset` first';
    END IF;

    -- Fixtures: an active plain member and a pending member
    INSERT INTO auth.users (id, email) VALUES
        (v_plain_auth,  'act-plain@test.internal'),
        (v_target_auth, 'act-pending@test.internal')
    ON CONFLICT (id) DO NOTHING;

    INSERT INTO public.member (auth_id, status, metadata)
    VALUES (v_plain_auth, 'active', '{"role":"member"}'::jsonb)
    RETURNING id INTO v_plain_mem;

    INSERT INTO public.member (auth_id, status, metadata)
    VALUES (v_target_auth, 'pending', '{"role":"member"}'::jsonb)
    RETURNING id INTO v_target_mem;

    RAISE NOTICE '── Fixtures ready ──────────────────────────────────────────────';

    -- -------------------------------------------------------------------------
    -- A. activate_member authorization
    -- -------------------------------------------------------------------------
    -- A1: anon cannot activate
    PERFORM set_config('request.jwt.claims', '', false);
    PERFORM set_config('request.jwt.claim.sub', '', false);
    PERFORM pg_temp.act_expect_error(
        'SELECT public.activate_member(''' || v_target_mem || ''')',
        '42501', 'A1: anon cannot activate members');

    -- A2: a non-admin member cannot activate (and cannot probe existence)
    PERFORM set_config('request.jwt.claims',
        json_build_object('sub', v_plain_auth)::text, false);
    PERFORM set_config('request.jwt.claim.sub', v_plain_auth::text, false);
    PERFORM pg_temp.act_expect_error(
        'SELECT public.activate_member(''' || v_target_mem || ''')',
        '42501', 'A2: non-admin cannot activate');

    PERFORM pg_temp.act_expect_error(
        'SELECT public.activate_member(''' || gen_random_uuid()::text || ''')',
        '42501', 'A2b: non-admin cannot probe member existence');

    -- A3: admin activates the pending member; signal appended
    PERFORM set_config('request.jwt.claims',
        json_build_object('sub', v_admin1_auth)::text, false);
    PERFORM set_config('request.jwt.claim.sub', v_admin1_auth::text, false);

    v_result := public.activate_member(v_target_mem);
    IF (v_result->>'success')::boolean IS NOT TRUE THEN
        RAISE EXCEPTION 'FAIL [A3]: activation failed: %', v_result;
    END IF;

    IF (SELECT status FROM public.member WHERE id = v_target_mem)
        IS DISTINCT FROM 'active' THEN
        RAISE EXCEPTION 'FAIL [A3b]: member status not flipped to active';
    END IF;

    IF NOT EXISTS (SELECT 1 FROM public.identity_signal
                   WHERE member_id = v_target_mem
                     AND signal = 'member_activated'
                     AND source = 'admin') THEN
        RAISE EXCEPTION 'FAIL [A3c]: member_activated signal missing';
    END IF;
    RAISE NOTICE '✓ A. Admin-only activation flips pending → active + signal';

    -- A4: re-activation of a non-pending member rejected
    PERFORM pg_temp.act_expect_error(
        'SELECT public.activate_member(''' || v_target_mem || ''')',
        '22023', 'A4: re-activation rejected');

    -- A5: unknown member id → clean error (admin caller)
    PERFORM pg_temp.act_expect_error(
        'SELECT public.activate_member(''' || gen_random_uuid()::text || ''')',
        'P0002', 'A5: unknown member reported as not found');

    -- -------------------------------------------------------------------------
    -- B. member_select_admin RLS (genuine role-switch: PostgREST runs clients
    --    as `authenticated`, which RLS applies to — postgres would bypass it)
    -- -------------------------------------------------------------------------
    -- B1: as the admin session, all members are visible
    PERFORM set_config('request.jwt.claims',
        json_build_object('sub', v_admin1_auth)::text, false);
    PERFORM set_config('request.jwt.claim.sub', v_admin1_auth::text, false);
    EXECUTE 'SET LOCAL ROLE authenticated';
    IF (SELECT count(*) FROM public.member) < 3 THEN
        EXECUTE 'RESET ROLE';
        RAISE EXCEPTION 'FAIL [B1]: admin cannot list all member records';
    END IF;
    EXECUTE 'RESET ROLE';

    -- B2: as the plain member, only their own record is visible
    PERFORM set_config('request.jwt.claims',
        json_build_object('sub', v_plain_auth)::text, false);
    PERFORM set_config('request.jwt.claim.sub', v_plain_auth::text, false);
    EXECUTE 'SET LOCAL ROLE authenticated';
    IF (SELECT count(*) FROM public.member) IS DISTINCT FROM 1 THEN
        EXECUTE 'RESET ROLE';
        RAISE EXCEPTION 'FAIL [B2]: plain member can see records beyond their own';
    END IF;
    EXECUTE 'RESET ROLE';
    RAISE NOTICE '✓ B. Admin sees all members; plain member sees only their own';

    -- -------------------------------------------------------------------------
    -- C. identity_signal integrity
    -- -------------------------------------------------------------------------
    -- C1: authenticated client INSERT revoked (permission denied, grant level)
    PERFORM set_config('request.jwt.claims',
        json_build_object('sub', v_plain_auth)::text, false);
    PERFORM set_config('request.jwt.claim.sub', v_plain_auth::text, false);
    EXECUTE 'SET LOCAL ROLE authenticated';
    PERFORM pg_temp.act_expect_error(
        'INSERT INTO public.identity_signal (member_id, signal, source) VALUES ('''
            || v_plain_mem || ''', ''email_verified'', ''app'')',
        '42501', 'C1: client INSERT revoked');
    EXECUTE 'RESET ROLE';

    -- C2: append-only UPDATE blocked
    PERFORM pg_temp.act_expect_error(
        'UPDATE public.identity_signal SET source = ''tampered'' WHERE member_id = '''
            || v_target_mem || '''',
        '23001', 'C2: append-only UPDATE blocked');

    -- C3: duplicate (member, signal) insert rejected (email_verified is not
    --     used by the A3 activation fixture, so this is a clean first insert)
    PERFORM set_config('request.jwt.claims', '', false);
    PERFORM set_config('request.jwt.claim.sub', '', false);
    INSERT INTO public.identity_signal (member_id, signal, source)
    VALUES (v_target_mem, 'email_verified', 'app');
    PERFORM pg_temp.act_expect_error(
        'INSERT INTO public.identity_signal (member_id, signal, source) VALUES ('''
            || v_target_mem || ''', ''email_verified'', ''app'')',
        '23505', 'C3: duplicate signal rejected');

    -- ON CONFLICT idempotency (the path RPCs and the webhook take)
    INSERT INTO public.identity_signal (member_id, signal, source)
    VALUES (v_target_mem, 'email_verified', 'app')
    ON CONFLICT (member_id, signal) DO NOTHING;
    IF (SELECT count(*) FROM public.identity_signal
        WHERE member_id = v_target_mem AND signal = 'email_verified') <> 1 THEN
        RAISE EXCEPTION 'FAIL [C4]: ON CONFLICT path multiplied rows';
    END IF;
    RAISE NOTICE '✓ C. identity_signal append-only, client-locked, idempotent';

    -- -------------------------------------------------------------------------
    -- D. redeem_invitation records email_verified
    -- -------------------------------------------------------------------------
    PERFORM set_config('request.jwt.claims',
        json_build_object('sub', v_plain_auth)::text, false);
    PERFORM set_config('request.jwt.claim.sub', v_plain_auth::text, false);

    v_result := public.create_invitation('act-verif@test.internal');
    v_token  := v_result->>'token';

    PERFORM set_config('request.jwt.claims', '', false);
    PERFORM set_config('request.jwt.claim.sub', '', false);
    v_result := public.redeem_invitation(v_token, 'Str0ngPass!123');
    v_red_auth := (v_result->>'auth_user_id')::uuid;
    v_red_mem  := (v_result->>'member_id')::uuid;

    IF v_red_mem IS NULL THEN
        RAISE EXCEPTION 'FAIL [D1]: redemption failed: %', v_result;
    END IF;

    IF (SELECT status FROM public.member WHERE id = v_red_mem)
        IS DISTINCT FROM 'pending' THEN
        RAISE EXCEPTION 'FAIL [D2]: redeemed member should start pending';
    END IF;

    IF NOT EXISTS (SELECT 1 FROM public.identity_signal
                   WHERE member_id = v_red_mem
                     AND signal = 'email_verified'
                     AND source = 'auth') THEN
        RAISE EXCEPTION 'FAIL [D3]: email_verified signal missing after redemption';
    END IF;
    RAISE NOTICE '✓ D. Redemption proves email ownership → email_verified signal';

    RAISE NOTICE '>>> ALL ACTIVATION & IDENTITY SIGNAL TESTS PASSED. <<<';
END $$;

ROLLBACK;
