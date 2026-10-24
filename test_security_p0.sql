-- ==============================================================================
-- P0 SECURITY VERIFICATION SUITE (AUDIT.md section 2 — Criticals 1–3, Highs 4–6)
-- Run after `supabase db reset` against the local stack:
--   docker exec -i supabase_db_network-tree-mvp \
--     psql -U postgres -d postgres -v ON_ERROR_STOP=1 < test_security_p0.sql
--
-- Simulates callers by setting the request.jwt claims GUCs that auth.uid()
-- reads, then calls the SECURITY DEFINER RPC as postgres.
--
-- Error model: every assertion failure ABORTS the script (psql exits non-zero
-- via ON_ERROR_STOP). Fixtures are discarded by the explicit ROLLBACK below.
-- (Deliberately NOT the old `RAISE EXCEPTION '...' USING ERRCODE = '00000'`
-- rollback trick: in PL/pgSQL, `WHEN SQLSTATE '00000'` handlers catch ALL
-- exceptions, which silently swallowed real failures.)
-- ==============================================================================

BEGIN;

-- Helper: run p_sql, assert it raises exactly p_sqlstate (a SQLSTATE code such
-- as '42501', '23514', '23001', '23505'). Re-raises on any mismatch.
CREATE OR REPLACE FUNCTION pg_temp.p0_expect_error(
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
    -- Fixture auth IDs (admins reuse the seeded accounts from seed.sql)
    v_admin1_auth UUID := 'a1111111-1111-4111-a111-111111111111'::uuid;
    v_admin2_auth UUID := 'a2222222-2222-4222-a222-222222222222'::uuid;
    v_plain_auth  UUID := '9eeeeeee-eeee-4eee-aeee-eeeeeeeeee01'::uuid; -- non-admin member
    v_actor_auth  UUID := '9eeeeeee-eeee-4eee-aeee-eeeeeeeeee02'::uuid; -- event actor

    v_admin1_mem  UUID;
    v_admin2_mem  UUID;
    v_plain_mem   UUID;
    v_actor_mem   UUID;

    v_event_pending UUID; -- fully unsigned pending event
    v_event_design  UUID; -- event with pre-designated non-admin approver slot
    v_result        JSONB;
BEGIN
    -- Resolve seeded admin member IDs (created by supabase/seed.sql)
    SELECT id INTO v_admin1_mem FROM public.member WHERE auth_id = v_admin1_auth;
    SELECT id INTO v_admin2_mem FROM public.member WHERE auth_id = v_admin2_auth;
    IF v_admin1_mem IS NULL OR v_admin2_mem IS NULL THEN
        RAISE EXCEPTION 'Seed data missing: run `supabase db reset` first (seeded admins not found)';
    END IF;

    -- Fixture members
    INSERT INTO auth.users (id, email) VALUES
        (v_plain_auth, 'p0-plain@test.internal'),
        (v_actor_auth, 'p0-actor@test.internal')
    ON CONFLICT (id) DO NOTHING;

    INSERT INTO public.member (auth_id, standing_score, status, metadata)
    VALUES (v_plain_auth, 0, 'active', '{"role": "member", "full_name": "P0 Plain Member"}'::jsonb)
    RETURNING id INTO v_plain_mem;

    INSERT INTO public.member (auth_id, standing_score, status, metadata)
    VALUES (v_actor_auth, 0, 'active', '{"role": "member", "full_name": "P0 Actor"}'::jsonb)
    RETURNING id INTO v_actor_mem;

    -- Fixture events
    INSERT INTO public.value_event (actor_id, amount, currency, approver_1_id, approver_2_id, status, metadata)
    VALUES (v_actor_mem, 1000, 'KES', NULL, NULL, 'pending_confirmation',
            '{"erpnext_deal_id": "P0-TEST-DEAL-1", "description": "P0 pending event"}'::jsonb)
    RETURNING id INTO v_event_pending;

    INSERT INTO public.value_event (actor_id, amount, currency, approver_1_id, approver_2_id, status, metadata)
    VALUES (v_actor_mem, 500, 'KES', v_plain_mem, NULL, 'pending_confirmation',
            '{"erpnext_deal_id": "P0-TEST-DEAL-2", "description": "P0 designated-approver event"}'::jsonb)
    RETURNING id INTO v_event_design;

    RAISE NOTICE '── Fixtures ready ──────────────────────────────────────────────';

    -----------------------------------------------------------------------------
    -- A. EXECUTE lockdown on SECURITY DEFINER functions (High 5 / Critical 1)
    -----------------------------------------------------------------------------
    IF has_function_privilege('anon', 'public.confirm_value_event(uuid)', 'EXECUTE') THEN
        RAISE EXCEPTION 'FAIL [A1]: anon can EXECUTE confirm_value_event';
    END IF;
    IF NOT has_function_privilege('authenticated', 'public.confirm_value_event(uuid)', 'EXECUTE') THEN
        RAISE EXCEPTION 'FAIL [A2]: authenticated lost EXECUTE on confirm_value_event';
    END IF;
    IF has_function_privilege('anon', 'public.is_admin()', 'EXECUTE') THEN
        RAISE EXCEPTION 'FAIL [A3]: anon can EXECUTE is_admin';
    END IF;
    IF has_function_privilege('anon', 'public.current_member_id()', 'EXECUTE') THEN
        RAISE EXCEPTION 'FAIL [A4]: anon can EXECUTE current_member_id';
    END IF;
    RAISE NOTICE '✓ A. SECURITY DEFINER EXECUTE revoked from anon, held by authenticated';

    -----------------------------------------------------------------------------
    -- B. Client-role write revokes (High 5)
    -----------------------------------------------------------------------------
    IF has_table_privilege('anon', 'public.value_event', 'INSERT')
       OR has_table_privilege('authenticated', 'public.value_event', 'INSERT') THEN
        RAISE EXCEPTION 'FAIL [B1]: INSERT grant survived on value_event';
    END IF;
    IF has_table_privilege('anon', 'public.member', 'INSERT')
       OR has_table_privilege('authenticated', 'public.member', 'INSERT') THEN
        RAISE EXCEPTION 'FAIL [B2]: INSERT grant survived on member';
    END IF;
    IF has_table_privilege('authenticated', 'public.value_event', 'UPDATE')
       OR has_table_privilege('authenticated', 'public.reward_share', 'UPDATE') THEN
        RAISE EXCEPTION 'FAIL [B3]: UPDATE grant survived on ledger tables';
    END IF;
    IF has_table_privilege('anon', 'public.value_event_approval', 'INSERT')
       OR has_table_privilege('authenticated', 'public.value_event_approval', 'INSERT')
       OR has_table_privilege('authenticated', 'public.value_event_approval', 'UPDATE')
       OR has_table_privilege('authenticated', 'public.value_event_approval', 'DELETE') THEN
        RAISE EXCEPTION 'FAIL [B3b]: write grant survived on value_event_approval';
    END IF;
    IF NOT has_table_privilege('authenticated', 'public.value_event', 'SELECT') THEN
        RAISE EXCEPTION 'FAIL [B4]: authenticated lost SELECT (RLS read path broken)';
    END IF;
    RAISE NOTICE '✓ B. anon/authenticated are read-only on all ledger tables';

    -----------------------------------------------------------------------------
    -- C. Append-only trigger + GUC allowlist (Critical 2)
    --    NOTE: ERRCODE restrict_violation == SQLSTATE '23001'
    -----------------------------------------------------------------------------
    PERFORM pg_temp.p0_expect_error(
        'UPDATE public.value_event SET amount = 2 WHERE id = ''' || v_event_pending || '''',
        '23001',
        'C1: append-only trigger blocks UPDATE without GUC');

    -- With the flag set (simulating an internal RPC context) the write must
    -- actually LAND (a BEFORE trigger returning NULL would cancel the row):
    DECLARE
        v_new_amount NUMERIC(18,4);
    BEGIN
        PERFORM set_config('app.ledger_internal_write', 'on', true);
        UPDATE public.value_event SET amount = amount + 1
        WHERE id = v_event_pending
        RETURNING amount INTO v_new_amount;
        PERFORM set_config('app.ledger_internal_write', 'off', true);

        IF v_new_amount IS DISTINCT FROM 1001 THEN
            RAISE EXCEPTION 'FAIL [C2]: allowlisted UPDATE did not land (amount=%)', v_new_amount;
        END IF;
    END;
    RAISE NOTICE '✓ C. Append-only bypass is GUC-gated and the write actually lands';

    -----------------------------------------------------------------------------
    -- D. Status domain + sign-off consistency constraints (High 6)
    --    NOTE: ERRCODE check_violation == SQLSTATE '23514'
    -----------------------------------------------------------------------------
    PERFORM pg_temp.p0_expect_error(
        'INSERT INTO public.value_event (actor_id, amount, currency, status, metadata)
         VALUES (''' || v_actor_mem || ''', 100, ''KES'', ''bogus_status'', ''{}''::jsonb)',
        '23514',
        'D1: status CHECK rejects unknown status');

    PERFORM pg_temp.p0_expect_error(
        'INSERT INTO public.value_event (actor_id, amount, currency, status, approver_1_id, metadata)
         VALUES (''' || v_actor_mem || ''', 100, ''KES'', ''confirmed'', NULL, ''{}''::jsonb)',
        '23514',
        'D2: confirmed without both approvers is impossible');

    RAISE NOTICE '✓ D. value_event status domain enforced by constraints';

    -----------------------------------------------------------------------------
    -- E. RPC authorization (Critical 1)
    -----------------------------------------------------------------------------
    -- E1: plain member, not designated, pending event → insufficient_privilege
    PERFORM set_config('request.jwt.claims',
        json_build_object('sub', v_plain_auth)::text, false);
    PERFORM set_config('request.jwt.claim.sub', v_plain_auth::text, false);

    PERFORM pg_temp.p0_expect_error(
        'SELECT public.confirm_value_event(''' || v_event_pending || ''')',
        '42501',
        'E1: non-admin/non-designated member cannot sign off');

    -- E2: probing a NON-EXISTENT uuid returns the SAME 42501 (no existence leak
    --     through the SECURITY DEFINER bypass)
    PERFORM pg_temp.p0_expect_error(
        'SELECT public.confirm_value_event(gen_random_uuid())',
        '42501',
        'E2: probe of random uuid is indistinguishable from unauthorized');

    -- E3: the event ACTOR cannot self-approve even when holding the admin role
    -- (granted through member_role — the free-text metadata channel is dead post-S1)
    INSERT INTO public.member_role (member_id, role, granted_by)
    SELECT id, 'admin', id FROM public.member WHERE id = v_actor_mem
    ON CONFLICT (member_id) DO UPDATE
        SET granted_by = EXCLUDED.granted_by,
            granted_at = now(),
            revoked_by = NULL,
            revoked_at = NULL;
    PERFORM set_config('request.jwt.claims',
        json_build_object('sub', v_actor_auth)::text, false);
    PERFORM set_config('request.jwt.claim.sub', v_actor_auth::text, false);

    PERFORM pg_temp.p0_expect_error(
        'SELECT public.confirm_value_event(''' || v_event_pending || ''')',
        '23001',
        'E3: actor cannot approve own event even as admin');
    UPDATE public.member_role
    SET revoked_by = granted_by, revoked_at = now()
    WHERE member_id = v_actor_mem;

    -- E4: admin #1 signs → approver_1 filled, fully_confirmed false
    PERFORM set_config('request.jwt.claims',
        json_build_object('sub', v_admin1_auth)::text, false);
    PERFORM set_config('request.jwt.claim.sub', v_admin1_auth::text, false);

    v_result := public.confirm_value_event(v_event_pending);
    IF (v_result->>'success')::boolean IS NOT TRUE
       OR (v_result->>'approved_as') IS DISTINCT FROM 'approver_1_id'
       OR (v_result->>'fully_confirmed')::boolean IS NOT FALSE THEN
        RAISE EXCEPTION 'FAIL [E4]: admin1 first sign-off unexpected result: %', v_result;
    END IF;

    -- E5: admin #1 repeats → idempotent already_approved
    v_result := public.confirm_value_event(v_event_pending);
    IF (v_result->>'already_approved')::boolean IS NOT TRUE THEN
        RAISE EXCEPTION 'FAIL [E5]: repeat sign-off not idempotent: %', v_result;
    END IF;

    -- E6: admin #2 signs → fully confirmed, status flipped in the DB
    PERFORM set_config('request.jwt.claims',
        json_build_object('sub', v_admin2_auth)::text, false);
    PERFORM set_config('request.jwt.claim.sub', v_admin2_auth::text, false);

    v_result := public.confirm_value_event(v_event_pending);
    IF (v_result->>'fully_confirmed')::boolean IS NOT TRUE THEN
        RAISE EXCEPTION 'FAIL [E6]: second sign-off did not report fully_confirmed: %', v_result;
    END IF;
    IF (SELECT status FROM public.value_event WHERE id = v_event_pending) IS DISTINCT FROM 'confirmed' THEN
        RAISE EXCEPTION 'FAIL [E6b]: status not confirmed after dual sign-off';
    END IF;
    IF (SELECT count(*) FROM public.value_event_approval WHERE value_event_id = v_event_pending) IS DISTINCT FROM 2 THEN
        RAISE EXCEPTION 'FAIL [E6c]: value_event_approval did not record both sign-offs';
    END IF;

    -- E7: a pre-designated NON-admin approver is AUTHORIZED (their slot is
    --     pre-filled by designation, so the RPC reports it as already signed)
    PERFORM set_config('request.jwt.claims',
        json_build_object('sub', v_plain_auth)::text, false);
    PERFORM set_config('request.jwt.claim.sub', v_plain_auth::text, false);

    v_result := public.confirm_value_event(v_event_design);
    IF (v_result->>'success')::boolean IS NOT TRUE THEN
        RAISE EXCEPTION 'FAIL [E7]: designated non-admin approver rejected: %', v_result;
    END IF;

    RAISE NOTICE '✓ E. confirm_value_event: admins/designated only, actor-blocked, idempotent, probe-safe';

    -----------------------------------------------------------------------------
    -- F. Database-enforced webhook idempotency (audit recommendation)
    -----------------------------------------------------------------------------
    IF NOT EXISTS (
        SELECT 1
        FROM pg_index ix
        JOIN pg_class ic ON ic.oid = ix.indexrelid
        JOIN pg_class tc ON tc.oid = ix.indrelid
        JOIN pg_namespace n ON n.oid = tc.relnamespace
        WHERE n.nspname  = 'public'
          AND tc.relname = 'value_event'
          AND ic.relname = 'value_event_erpnext_deal_id_key'
          AND ix.indisunique
    ) THEN
        RAISE EXCEPTION 'FAIL [F1]: unique idempotency index missing';
    END IF;

    -- NOTE: ERRCODE unique_violation == SQLSTATE '23505'
    PERFORM pg_temp.p0_expect_error(
        'INSERT INTO public.value_event (actor_id, amount, currency, status, metadata)
         VALUES (''' || v_actor_mem || ''', 100, ''KES'', ''pending_confirmation'',
                 ''{"erpnext_deal_id": "P0-TEST-DEAL-1"}''::jsonb)',
        '23505',
        'F2: duplicate ERPNext deal ref rejected by unique index');

    RAISE NOTICE '✓ F. Database-enforced webhook idempotency index in place';

    RAISE NOTICE '>>> ALL P0 SECURITY TESTS PASSED. <<<';
END $$;

ROLLBACK;
