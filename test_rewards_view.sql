-- ==============================================================================
-- MY REWARDS VIEW SUITE (PLAN.md F1)
-- Run after `supabase db reset`:
--   docker exec -i supabase_db_network-tree-mvp \
--     psql -U postgres -d postgres -v ON_ERROR_STOP=1 < test_rewards_view.sql
--
-- Covers: view grant posture (client SELECT-only, no anon), definer options,
-- and the exact row filter (recipient rows + actor rows; zero for an unrelated
-- third party) through a genuine authenticated role switch — matching the
-- RLS discipline rather than trusting the superuser bypass.
-- ==============================================================================

BEGIN;

DO $$
DECLARE
    v_admin1_auth UUID := 'a1111111-1111-4111-a111-111111111111'::uuid;
    v_admin2_auth UUID := 'a2222222-2222-4222-a222-222222222222'::uuid;
    v_admin2_auth_verified UUID;
    v_partner_auth UUID := 'a3333333-3334-4333-a333-333333333333'::uuid; -- resolved below
    v_partner_mem  UUID := 'b3333333-3333-4333-b333-333333333333'::uuid;
    v_other_auth   UUID := gen_random_uuid();
    v_other_mem    UUID := gen_random_uuid();
    v_event        UUID;
    v_count        INT;
BEGIN
    -- Resolve the partner's actual auth id (seeded).
    SELECT auth_id INTO v_partner_auth FROM public.member WHERE id = v_partner_mem;
    SELECT auth_id INTO v_admin2_auth_verified FROM public.member
        WHERE id = 'b2222222-2222-4222-b222-222222222222'::uuid;

    -----------------------------------------------------------------------------
    -- A. Grant posture
    -----------------------------------------------------------------------------
    IF has_table_privilege('anon', 'public.my_rewards', 'SELECT') THEN
        RAISE EXCEPTION 'FAIL [A1]: anon must not read my_rewards';
    END IF;

    IF has_table_privilege('authenticated', 'public.my_rewards', 'INSERT')
       OR has_table_privilege('authenticated', 'public.my_rewards', 'UPDATE')
       OR has_table_privilege('authenticated', 'public.my_rewards', 'DELETE') THEN
        RAISE EXCEPTION 'FAIL [A2]: authenticated write grants exist on my_rewards';
    END IF;

    IF NOT EXISTS (
        SELECT 1 FROM pg_class
        WHERE relname = 'my_rewards'
          AND relnamespace = 'public'::regnamespace
          AND reloptions @> ARRAY['security_barrier=true', 'security_invoker=false']
    ) THEN
        RAISE EXCEPTION 'FAIL [A3]: my_rewards must be a DEFINER (security_invoker=false) view';
    END IF;

    RAISE NOTICE '✓ A. my_rewards: client read-only, definer-owned';

    -----------------------------------------------------------------------------
    -- B. Fixture: fresh unrelated member + a two-level chain + confirmed event
    --    Chain: admin1 backs admin2, admin2 backs partner.
    --    Event: partner actor, 1000 KES → L1 admin2 (700), L2 admin1 (300).
    -----------------------------------------------------------------------------
    INSERT INTO auth.users (
        instance_id, id, aud, role, email, encrypted_password,
        email_confirmed_at, raw_app_meta_data, raw_user_meta_data,
        created_at, updated_at, is_sso_user, is_anonymous,
        confirmation_token, recovery_token, email_change_token_new,
        email_change_token_current, email_change, phone_change,
        phone_change_token, reauthentication_token
    ) VALUES (
        '00000000-0000-0000-0000-000000000000'::uuid,
        v_other_auth, 'authenticated', 'authenticated', 'rv-other@test.internal',
        crypt('Password123!', gen_salt('bf', 10)), now(),
        '{"provider": "email", "providers": ["email"]}'::jsonb, '{}'::jsonb,
        now(), now(), false, false, '', '', '', '', '', '', '', ''
    );

    INSERT INTO public.member (id, auth_id, status, metadata)
    VALUES (v_other_mem, v_other_auth, 'active', jsonb_build_object('email', 'rv-other@test.internal'));

    INSERT INTO public.backing (backer_id, backed_id)
    VALUES ('b1111111-1111-4111-b111-111111111111'::uuid,
            'b2222222-2222-4222-b222-222222222222'::uuid)
    ON CONFLICT (backed_id) DO NOTHING; -- admin1 → admin2
    INSERT INTO public.backing (backer_id, backed_id)
    VALUES ('b2222222-2222-4222-b222-222222222222'::uuid,
            v_partner_mem)
    ON CONFLICT (backed_id) DO NOTHING; -- admin2 → partner

    INSERT INTO public.value_event (id, actor_id, amount, currency, status, metadata)
    VALUES (gen_random_uuid(), v_partner_mem, 1000, 'KES', 'pending_confirmation',
            jsonb_build_object('event_reference', 'RV-TEST'))
    RETURNING id INTO v_event;

    -- Dual sign-off: admin1, then admin2.
    PERFORM set_config('request.jwt.claims',
        json_build_object('sub', v_admin1_auth)::text, false);
    PERFORM set_config('request.jwt.claim.sub', v_admin1_auth::text, false);
    PERFORM public.confirm_value_event(v_event);

    PERFORM set_config('request.jwt.claims',
        json_build_object('sub', v_admin2_auth_verified)::text, false);
    PERFORM set_config('request.jwt.claim.sub', v_admin2_auth_verified::text, false);
    v_count := (SELECT count(*) FROM public.reward_share WHERE value_event_id = v_event);
    PERFORM public.confirm_value_event(v_event);

    IF (SELECT status FROM public.value_event WHERE id = v_event)
       IS DISTINCT FROM 'confirmed' THEN
        RAISE EXCEPTION 'FAIL [B1]: fixture event was not confirmed';
    END IF;
    IF (SELECT count(*) FROM public.reward_share WHERE value_event_id = v_event) <> 2 THEN
        RAISE EXCEPTION 'FAIL [B2]: expected 2 shares (L1+L2), got %',
            (SELECT count(*) FROM public.reward_share WHERE value_event_id = v_event);
    END IF;

    RAISE NOTICE '✓ B. fixture ready: confirmed two-level chain paid both shares';

    -----------------------------------------------------------------------------
    -- C. Row filtering through the view per role
    -----------------------------------------------------------------------------
    -- C1: unrelated active member sees ZERO rows
    PERFORM set_config('request.jwt.claims',
        json_build_object('sub', v_other_auth)::text, false);
    PERFORM set_config('request.jwt.claim.sub', v_other_auth::text, false);
    EXECUTE 'SET LOCAL ROLE authenticated';
    SELECT count(*) INTO v_count FROM public.my_rewards;
    EXECUTE 'RESET ROLE';
    IF v_count IS DISTINCT FROM 0 THEN
        RAISE EXCEPTION 'FAIL [C1]: unrelated member sees % my_rewards rows', v_count;
    END IF;

    -- C2: partner (ACTOR) sees both share rows, incoming=false for both
    PERFORM set_config('request.jwt.claims',
        json_build_object('sub', v_partner_auth)::text, false);
    PERFORM set_config('request.jwt.claim.sub', v_partner_auth::text, false);
    EXECUTE 'SET LOCAL ROLE authenticated';
    SELECT count(*) INTO v_count FROM public.my_rewards WHERE value_event_id = v_event AND incoming = true;
    IF v_count IS DISTINCT FROM 0 THEN
        EXECUTE 'RESET ROLE';
        RAISE EXCEPTION 'FAIL [C2a]: actor wrongly flagged as incoming recipient';
    END IF;
    SELECT count(*) INTO v_count FROM public.my_rewards WHERE value_event_id = v_event;
    IF v_count IS DISTINCT FROM 2 THEN
        EXECUTE 'RESET ROLE';
        RAISE EXCEPTION 'FAIL [C2b]: actor sees % rows, expected 2 (both levels)', v_count;
    END IF;
    EXECUTE 'RESET ROLE';

    -- C3: admin2 (L1 recipient) sees exactly one incoming level-1 row
    PERFORM set_config('request.jwt.claims',
        json_build_object('sub', v_admin2_auth_verified)::text, false);
    PERFORM set_config('request.jwt.claim.sub', v_admin2_auth_verified::text, false);
    EXECUTE 'SET LOCAL ROLE authenticated';
    SELECT count(*) INTO v_count
    FROM public.my_rewards WHERE value_event_id = v_event AND incoming = true AND level = 1;
    IF v_count IS DISTINCT FROM 1 THEN
        EXECUTE 'RESET ROLE';
        RAISE EXCEPTION 'FAIL [C3a]: L1 recipient sees % level-1 rows, expected 1', v_count;
    END IF;
    SELECT count(*) INTO v_count FROM public.my_rewards WHERE value_event_id = v_event;
    IF v_count IS DISTINCT FROM 1 THEN
        EXECUTE 'RESET ROLE';
        RAISE EXCEPTION 'FAIL [C3b]: L1 recipient sees % total rows, expected 1', v_count;
    END IF;
    EXECUTE 'RESET ROLE';

    -- C4: admin1 (L2 recipient) sees exactly one incoming level-2 row
    PERFORM set_config('request.jwt.claims',
        json_build_object('sub', v_admin1_auth)::text, false);
    PERFORM set_config('request.jwt.claim.sub', v_admin1_auth::text, false);
    EXECUTE 'SET LOCAL ROLE authenticated';
    SELECT count(*) INTO v_count
    FROM public.my_rewards WHERE value_event_id = v_event AND incoming = true AND level = 2;
    IF v_count IS DISTINCT FROM 1 THEN
        EXECUTE 'RESET ROLE';
        RAISE EXCEPTION 'FAIL [C4a]: L2 recipient sees % level-2 rows, expected 1', v_count;
    END IF;
    SELECT count(*) INTO v_count FROM public.my_rewards WHERE value_event_id = v_event;
    IF v_count IS DISTINCT FROM 1 THEN
        EXECUTE 'RESET ROLE';
        RAISE EXCEPTION 'FAIL [C4b]: L2 recipient sees % total rows, expected 1', v_count;
    END IF;
    EXECUTE 'RESET ROLE';

    RAISE NOTICE '✓ C. row filter exact per role: actor sees own-level detail, recipients see only theirs';

    RAISE NOTICE '>>> ALL MY REWARDS VIEW TESTS PASSED. <<<';
END $$;

ROLLBACK;
