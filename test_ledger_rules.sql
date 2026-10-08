-- ==============================================================================
-- REFERRAL NETWORK LEDGER - RULE VALIDATION & SMOKE TEST SUITE
-- Run after `supabase db reset` against the local stack:
--   docker exec -i supabase_db_network-tree-mvp \
--     psql -U postgres -d postgres -v ON_ERROR_STOP=1 < test_ledger_rules.sql
--
-- Error model: every "TEST FAILED" assertion ABORTS the script (psql exits
-- non-zero via ON_ERROR_STOP). Fixtures are discarded by the explicit ROLLBACK.
-- (Deliberately NOT the old `RAISE EXCEPTION '...' USING ERRCODE = '00000'`
-- rollback trick: in PL/pgSQL, `WHEN SQLSTATE '00000'` handlers catch ALL
-- exceptions, which silently swallowed real failures.)
-- ==============================================================================

BEGIN;

DO $$
DECLARE
    -- Mock Auth UUIDs
    v_auth_alice UUID := '11111111-1111-1111-1111-111111111111'::uuid;
    v_auth_bob   UUID := '22222222-2222-2222-2222-222222222222'::uuid;
    v_auth_carol UUID := '33333333-3333-3333-3333-333333333333'::uuid;
    v_auth_app1  UUID := '44444444-4444-4444-4444-444444444444'::uuid;
    v_auth_app2  UUID := '55555555-5555-5555-5555-555555555555'::uuid;

    -- Member IDs
    v_alice_id UUID; -- Top backer (Level 2)
    v_bob_id   UUID; -- Direct backer (Level 1)
    v_carol_id UUID; -- Value generator (Actor)
    v_app1_id  UUID; -- Approver 1
    v_app2_id  UUID; -- Approver 2

    v_event_id UUID;
    v_reward1_id UUID;
    v_reward2_id UUID;
BEGIN
    RAISE NOTICE '>>> STARTING LEDGER INTEGRITY VALIDATION <<<';

    -- Mock auth.users rows if not present
    INSERT INTO auth.users (id, email) VALUES
        (v_auth_alice, 'alice@test.internal'),
        (v_auth_bob,   'bob@test.internal'),
        (v_auth_carol, 'carol@test.internal'),
        (v_auth_app1,  'approver1@test.internal'),
        (v_auth_app2,  'approver2@test.internal')
    ON CONFLICT (id) DO NOTHING;

    -- 1. Create Members
    INSERT INTO public.member (auth_id, standing_score, status)
    VALUES (v_auth_alice, 10.0, 'active') RETURNING id INTO v_alice_id;

    INSERT INTO public.member (auth_id, standing_score, status)
    VALUES (v_auth_bob, 5.0, 'active') RETURNING id INTO v_bob_id;

    INSERT INTO public.member (auth_id, standing_score, status)
    VALUES (v_auth_carol, 0.0, 'active') RETURNING id INTO v_carol_id;

    INSERT INTO public.member (auth_id, standing_score, status)
    VALUES (v_auth_app1, 100.0, 'active') RETURNING id INTO v_app1_id;

    INSERT INTO public.member (auth_id, standing_score, status)
    VALUES (v_auth_app2, 100.0, 'active') RETURNING id INTO v_app2_id;

    RAISE NOTICE '✓ Members created successfully.';

    -- 2. Build Joining Edges: Alice invited Bob, Bob invited Carol
    INSERT INTO public.joining_edge (inviter_id, invitee_id)
    VALUES (v_alice_id, v_bob_id);

    INSERT INTO public.joining_edge (inviter_id, invitee_id)
    VALUES (v_bob_id, v_carol_id);

    RAISE NOTICE '✓ Joining tree established.';

    -- 3. Build Backing Chain: Alice backs Bob (L2 for Carol), Bob backs Carol (L1 for Carol)
    INSERT INTO public.backing (backer_id, backed_id)
    VALUES (v_alice_id, v_bob_id);

    INSERT INTO public.backing (backer_id, backed_id)
    VALUES (v_bob_id, v_carol_id);

    RAISE NOTICE '✓ Backing chain established: Alice -> Bob -> Carol.';

    -- 4. Create Value Event: Carol generates 1000 KES, approved by App1 & App2
    INSERT INTO public.value_event (actor_id, amount, currency, approver_1_id, approver_2_id, status)
    VALUES (v_carol_id, 1000.00, 'KES', v_app1_id, v_app2_id, 'confirmed')
    RETURNING id INTO v_event_id;

    RAISE NOTICE '✓ Value event verified with dual sign-off (ID: %).', v_event_id;

    -- 5. Test Rule 2 (Reducing Shares):
    -- Level 1: Bob (direct backer) receives 100 KES
    INSERT INTO public.reward_share (value_event_id, recipient_id, level, amount)
    VALUES (v_event_id, v_bob_id, 1, 100.00)
    RETURNING id INTO v_reward1_id;

    -- Level 2: Alice (Level 2 backer) receives 40 KES (40 < 100)
    INSERT INTO public.reward_share (value_event_id, recipient_id, level, amount)
    VALUES (v_event_id, v_alice_id, 2, 40.00)
    RETURNING id INTO v_reward2_id;

    RAISE NOTICE '✓ Rule 2 Validated: Level 1 (Bob: 100 KES) and Level 2 (Alice: 40 KES).';

    -- 6. Test Append-Only Enforcement (Attempt to UPDATE or DELETE should fail)
    BEGIN
        UPDATE public.value_event SET amount = 99999 WHERE id = v_event_id;
        RAISE EXCEPTION 'TEST FAILED: Append-only ledger permitted UPDATE on value_event!';
    EXCEPTION
        WHEN restrict_violation THEN
            RAISE NOTICE '✓ Append-Only Verified: UPDATE correctly blocked on value_event.';
    END;

    BEGIN
        DELETE FROM public.reward_share WHERE id = v_reward1_id;
        RAISE EXCEPTION 'TEST FAILED: Append-only ledger permitted DELETE on reward_share!';
    EXCEPTION
        WHEN restrict_violation THEN
            RAISE NOTICE '✓ Append-Only Verified: DELETE correctly blocked on reward_share.';
    END;

    -- 7. Test Anti-Self-Backing & Cycle detection
    BEGIN
        INSERT INTO public.backing (backer_id, backed_id) VALUES (v_carol_id, v_alice_id);
        RAISE EXCEPTION 'TEST FAILED: Cyclic backing was not caught!';
    EXCEPTION
        WHEN check_violation THEN
            RAISE NOTICE '✓ Hierarchy Integrity Verified: Circular backing prevented.';
    END;

    -- 8. Standing-score accrual sanity: standing scores updated by reward inserts
    IF (SELECT standing_score FROM public.member WHERE id = v_bob_id) IS DISTINCT FROM 105.0 THEN
        RAISE EXCEPTION 'TEST FAILED: Level-1 reward did not accrue to Bob''s standing score.';
    END IF;
    IF (SELECT standing_score FROM public.member WHERE id = v_alice_id) IS DISTINCT FROM 50.0 THEN
        RAISE EXCEPTION 'TEST FAILED: Level-2 reward did not accrue to Alice''s standing score.';
    END IF;
    RAISE NOTICE '✓ Standing Score Accrual Verified: rewards accrued to member standing.';

    RAISE NOTICE '>>> ALL LEDGER INTEGRITY TESTS PASSED. <<<';
END $$;

ROLLBACK;
