-- ==============================================================================
-- SUSPENSION & SANCTION SUITE (PLAN.md E1)
-- Run after `supabase db reset`:
--   docker exec -i supabase_db_network-tree-mvp \
--     psql -U postgres -d postgres -v ON_ERROR_STOP=1 < test_suspension_flow.sql
--
-- Covers: flag/suspend/decide/reactivate/revoke authorization curves,
-- maker-checker (raiser ≠ suspend-decider, raiser ≠ sanction-decider, distinct
-- reactivate admin), transition legality, no existence probing for non-admins,
-- integration with the five rules (suspended member cannot sign off), and the
-- append-only/immutable posture of status_history + sanction.
-- ==============================================================================

BEGIN;

CREATE OR REPLACE FUNCTION pg_temp.sf_expect_error(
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
        RAISE EXCEPTION 'FAIL [%]: expected SQLSTATE %, got %',
            p_label, p_sqlstate, v_state || ' (' || v_message || ')';
    END IF;
END;
$fn$;

CREATE OR REPLACE FUNCTION pg_temp.set_caller(p_auth UUID)
RETURNS void
LANGUAGE plpgsql
AS $fn$
BEGIN
    PERFORM set_config('request.jwt.claims',
        json_build_object('sub', p_auth)::text, false);
    PERFORM set_config('request.jwt.claim.sub', p_auth::text, false);
END;
$fn$;

CREATE OR REPLACE FUNCTION pg_temp.make_member(
    p_auth UUID, p_email TEXT, p_id UUID, p_status TEXT
)
RETURNS void
LANGUAGE plpgsql
AS $fn$
BEGIN
    INSERT INTO auth.users (
        instance_id, id, aud, role, email, encrypted_password,
        email_confirmed_at, raw_app_meta_data, raw_user_meta_data,
        created_at, updated_at, is_sso_user, is_anonymous,
        confirmation_token, recovery_token, email_change_token_new,
        email_change_token_current, email_change, phone_change,
        phone_change_token, reauthentication_token
    ) VALUES (
        '00000000-0000-0000-0000-000000000000'::uuid,
        p_auth, 'authenticated', 'authenticated', p_email,
        crypt('Password123!', gen_salt('bf', 10)),
        timezone('utc'::text, now()),
        '{"provider": "email", "providers": ["email"]}'::jsonb,
        '{}'::jsonb,
        timezone('utc'::text, now()), timezone('utc'::text, now()),
        false, false, '', '', '', '', '', '', '', ''
    );

    INSERT INTO auth.identities (
        id, user_id, identity_data, provider, provider_id,
        last_sign_in_at, created_at, updated_at
    ) VALUES (
        p_auth, p_auth,
        jsonb_build_object('sub', p_auth::text, 'email', p_email),
        'email', p_email,
        timezone('utc'::text, now()), timezone('utc'::text, now()), timezone('utc'::text, now())
    );

    INSERT INTO public.member (id, auth_id, status, metadata)
    VALUES (p_id, p_auth, p_status, jsonb_build_object('email', p_email));
END;
$fn$;

DO $$
DECLARE
    v_admin1_auth UUID := 'a1111111-1111-4111-a111-111111111111'::uuid;
    v_admin2_auth UUID := 'a2222222-2222-4222-a222-222222222222'::uuid;
    v_admin1_mem  UUID := 'b1111111-1111-4111-b111-111111111111'::uuid;
    v_admin2_mem  UUID := 'b2222222-2222-4222-b222-222222222222'::uuid;
    -- partner is the seeded actor for value events
    v_partner_mem UUID := 'b3333333-3333-4333-b333-333333333333'::uuid;
    v_x_auth      UUID := gen_random_uuid(); -- x: flagged admin2, later suspended
    v_x_mem       UUID := gen_random_uuid();
    v_y_auth      UUID := gen_random_uuid(); -- y: sanctioned by admin1, later revoked
    v_y_mem       UUID := gen_random_uuid();
    v_z_auth      UUID := gen_random_uuid(); -- z: never activated (pending)
    v_z_mem       UUID := gen_random_uuid();
    v_s_x_admin2  UUID; -- open sanction: x flags admin2
    v_s_admin1_y  UUID; -- open sanction: admin1 flags y
    v_result      JSONB;
    v_count       INT;
BEGIN
    PERFORM pg_temp.make_member(v_x_auth, 'sf-x@test.internal', v_x_mem, 'active');
    PERFORM pg_temp.make_member(v_y_auth, 'sf-y@test.internal', v_y_mem, 'active');
    PERFORM pg_temp.make_member(v_z_auth, 'sf-z@test.internal', v_z_mem, 'pending');

    -----------------------------------------------------------------------------
    -- A. flag_member — raising sanctions
    -----------------------------------------------------------------------------
    PERFORM pg_temp.set_caller(v_x_auth);

    PERFORM pg_temp.sf_expect_error(
        'SELECT public.flag_member(''' || v_x_mem || ''', ''I flag myself because yes'')',
        '23001',
        'A1: self-flag refused');

    PERFORM pg_temp.sf_expect_error(
        'SELECT public.flag_member(''' || v_admin2_mem || ''', ''too short'')',
        '22023',
        'A2: reason below 10 chars refused');

    -- A3: flagging admin2 works; a second open flag on the same member refuses
    v_result := public.flag_member(v_admin2_mem,
        'Repeated questionable sign-offs on unrelated events');
    IF (v_result->>'state') IS DISTINCT FROM 'raised' THEN
        RAISE EXCEPTION 'FAIL [A3a]: flag did not create sanction: %', v_result;
    END IF;
    v_s_x_admin2 := (v_result->>'sanction_id')::uuid;

    PERFORM pg_temp.sf_expect_error(
        'SELECT public.flag_member(''' || v_admin2_mem || ''', ''Second open flag attempt'')',
        '23505',
        'A3b: second open sanction for the same member refused');

    PERFORM pg_temp.sf_expect_error(
        'SELECT public.flag_member(gen_random_uuid(), ''Flagging an unknown member'')',
        'P0002',
        'A4: unknown target member reported as not found');

    RAISE NOTICE '✓ A. flag_member: no self-flag, reason floor, one open sanction per member';

    -----------------------------------------------------------------------------
    -- B. suspend_member — admin-only + maker-checker on open flags
    -----------------------------------------------------------------------------
    -- B1: non-admin cannot suspend (guard runs before target lookup → no probe)
    PERFORM pg_temp.set_caller(v_x_auth);

    PERFORM pg_temp.sf_expect_error(
        'SELECT public.suspend_member(gen_random_uuid(), ''Suspend anyone please'')',
        '42501',
        'B1: non-admin suspend rejected without existence leak');

    -- B2: admin1 flags y — then admin1 cannot suspend on their own flag; admin2 can.
    PERFORM pg_temp.set_caller(v_admin1_auth);
    v_result := public.flag_member(v_y_mem,
        'Backed a suspicious chain of duplicate accounts');
    v_s_admin1_y := (v_result->>'sanction_id')::uuid;

    PERFORM pg_temp.sf_expect_error(
        'SELECT public.suspend_member(''' || v_y_mem || ''', ''Suspending on my own flag'')',
        '23001',
        'B2a: the flap raiser cannot suspend on their own flag (maker-checker)');

    PERFORM pg_temp.set_caller(v_admin2_auth);
    v_result := public.suspend_member(v_y_mem, 'Suspension on the open sanction from admin1');
    IF (v_result->>'status') IS DISTINCT FROM 'suspended' THEN
        RAISE EXCEPTION 'FAIL [B2b]: admin2 suspension failed: %', v_result;
    END IF;

    -- B3: x has no open sanction — admin1 suspends x directly (reason suffices)
    PERFORM pg_temp.set_caller(v_admin1_auth);
    v_result := public.suspend_member(v_x_mem, 'Direct administrative suspension of sf-x');
    IF (v_result->>'status') IS DISTINCT FROM 'suspended' THEN
        RAISE EXCEPTION 'FAIL [B3]: direct suspension failed: %', v_result;
    END IF;

    -- B4: re-suspending a suspended member refused
    PERFORM pg_temp.sf_expect_error(
        'SELECT public.suspend_member(''' || v_x_mem || ''', ''Suspending again for testing'')',
        '22023',
        'B4: only active members can be suspended');

    -- B5: pending member cannot be suspended
    PERFORM pg_temp.sf_expect_error(
        'SELECT public.suspend_member(''' || v_z_mem || ''', ''Suspending a pending member'')',
        '22023',
        'B5: pending members are not suspensible');

    RAISE NOTICE '✓ B. suspend_member: admin-only, raiser≠suspender, legal transitions only';

    -----------------------------------------------------------------------------
    -- C. Integration: a suspended member fails the five-rule gates
    -----------------------------------------------------------------------------
    -- x is suspended from B3: caller resolution inside confirm_value_event
    -- requires an active member → 42501 regardless of event state.
    PERFORM pg_temp.set_caller(v_x_auth);

    PERFORM pg_temp.sf_expect_error(
        'SELECT public.confirm_value_event(''e1111111-1111-4111-e111-111111111111'')',
        '42501',
        'C1: suspended member cannot confirm value events');

    -- RLS: the suspended member still reads only their own record.
    EXECUTE 'SET LOCAL ROLE authenticated';
    SELECT count(*) INTO v_count FROM public.member;
    IF v_count IS DISTINCT FROM 1 THEN
        EXECUTE 'RESET ROLE';
        RAISE EXCEPTION 'FAIL [C2]: suspended member member-RLS leak (count=%)', v_count;
    END IF;
    EXECUTE 'RESET ROLE';

    -- Pending members never got pub. member-access either (C3: pending stuck
    -- without admin action is the existing behavior; not asserted here).

    RAISE NOTICE '✓ C. suspended member blocked from sign-off; member RLS intact';

    -----------------------------------------------------------------------------
    -- D. status_history / sanction write posture
    -----------------------------------------------------------------------------
    PERFORM pg_temp.set_caller(v_admin1_auth);
    EXECUTE 'SET LOCAL ROLE authenticated';
    PERFORM pg_temp.sf_expect_error(
        'UPDATE public.status_history SET reason = ''tampered reason!!''', '42501',
        'D1: client UPDATE on status_history denied (immutable)');
    PERFORM pg_temp.sf_expect_error(
        'DELETE FROM public.status_history', '42501',
        'D2: client DELETE on status_history denied');

    EXECUTE 'RESET ROLE';

    -- Even the internal-write allowlist cannot mutate history: run this check
    -- as the script-owner (postgres) so the only candidate gate left is the
    -- immutable trigger itself.
    PERFORM set_config('app.ledger_internal_write', 'on', true);
    PERFORM pg_temp.sf_expect_error(
        'UPDATE public.status_history SET reason = ''tampered reason!!'' WHERE member_id = ''' || v_x_mem || '''', '23001',
        'D3: internal GUC does NOT allow status_history UPDATE (immutable)');
    PERFORM set_config('app.ledger_internal_write', 'off', true);

    -- Client UPDATE on sanction denied (grant level)
    EXECUTE 'SET LOCAL ROLE authenticated';
    PERFORM pg_temp.sf_expect_error(
        'UPDATE public.sanction SET state = ''dismissed''', '42501',
        'D4: client UPDATE on sanction denied');
    EXECUTE 'RESET ROLE';

    RAISE NOTICE '✓ D. status_history immutable (even internally); sanction client write-locked';

    -----------------------------------------------------------------------------
    -- E. decide_sanction — second admin decides
    -----------------------------------------------------------------------------
    -- E1: non-admin cannot decide
    PERFORM pg_temp.set_caller(v_x_auth);
    PERFORM pg_temp.sf_expect_error(
        'SELECT public.decide_sanction(''' || v_s_x_admin2 || ''', true)',
        '42501',
        'E1: non-admin decide refused');

    -- E2: the raiser cannot decide own flag (admin1 flagged y)
    PERFORM pg_temp.set_caller(v_admin1_auth);
    PERFORM pg_temp.sf_expect_error(
        'SELECT public.decide_sanction(''' || v_s_admin1_y || ''', true)',
        '23001',
        'E2: sanction raiser cannot decide (maker-checker)');

    -- E3: admin2 upholds admin1's sanction on y
    PERFORM pg_temp.set_caller(v_admin2_auth);
    v_result := public.decide_sanction(v_s_admin1_y, true);
    IF (v_result->>'state') IS DISTINCT FROM 'upheld' THEN
        RAISE EXCEPTION 'FAIL [E3a]: uphold failed: %', v_result;
    END IF;

    -- E4: deciding again refuses
    PERFORM pg_temp.sf_expect_error(
        'SELECT public.decide_sanction(''' || v_s_admin1_y || ''', false)',
        '22023',
        'E4: decided sanction cannot be re-decided');

    -- E5: unknown sanction
    PERFORM pg_temp.sf_expect_error(
        'SELECT public.decide_sanction(gen_random_uuid(), true)',
        'P0002',
        'E5: unknown sanction reported as not found');

    RAISE NOTICE '✓ E. decide_sanction: second-admin only, raiser excluded, single decision';

    -----------------------------------------------------------------------------
    -- F. reactivate_member — distinct from the suspender
    -----------------------------------------------------------------------------
    -- F1: non-admin refused
    PERFORM pg_temp.set_caller(v_x_auth);
    PERFORM pg_temp.sf_expect_error(
        'SELECT public.reactivate_member(''' || v_x_mem || ''', ''Reactivate me please!'')',
        '42501',
        'F1: non-admin reactivate refused');

    -- F2: admin1 suspended x in B3 → admin1 cannot reactivate x (distinct decider)
    PERFORM pg_temp.set_caller(v_admin1_auth);
    PERFORM pg_temp.sf_expect_error(
        'SELECT public.reactivate_member(''' || v_x_mem || ''', ''The suspending admin tries again'')',
        '23001',
        'F2: suspender cannot reactivate (distinct-decider)');

    -- F3: admin2 reactives x successfully
    PERFORM pg_temp.set_caller(v_admin2_auth);
    v_result := public.reactivate_member(v_x_mem, 'Reviewed; suspension lifted by second admin');
    IF (v_result->>'status') IS DISTINCT FROM 'active' THEN
        RAISE EXCEPTION 'FAIL [F3]: reactivate failed: %', v_result;
    END IF;

    -- F4: revoking an active member refused ('only suspended allowed' is false
    -- here — revoke_member accepts active; but reactivate of an ACTIVE member
    -- must refuse)
    PERFORM pg_temp.sf_expect_error(
        'SELECT public.reactivate_member(''' || v_x_mem || ''', ''Reactivate an active member'')',
        '22023',
        'F4: only suspended members can be reactivated');

    RAISE NOTICE '✓ F. reactivate_member: admin-only, suspended-only, distinct suspender';

    -----------------------------------------------------------------------------
    -- G. revoke_member — terminal, non-admin targets only, never self
    -----------------------------------------------------------------------------
    -- G1: non-admin refused without probe
    PERFORM pg_temp.set_caller(v_x_auth);
    PERFORM pg_temp.sf_expect_error(
        'SELECT public.revoke_member(gen_random_uuid(), ''Random revoke attempt'')',
        '42501',
        'G1: non-admin revoke rejected without existence leak');

    PERFORM pg_temp.set_caller(v_admin2_auth);
    -- G2: cannot revoke self
    PERFORM pg_temp.sf_expect_error(
        'SELECT public.revoke_member(''' || v_admin2_mem || ''', ''Revoking myself here'')',
        '23001',
        'G2: admin cannot revoke themselves');

    -- G3: cannot revoke a live admin (revoke_admin is the right path)
    PERFORM pg_temp.sf_expect_error(
        'SELECT public.revoke_member(''' || v_admin1_mem || ''', ''Revoking an active admin'')',
        '23001',
        'G3: live admin membership revoke refused');

    -- G4: revoke y (suspended since B2, never an admin) → success
    v_result := public.revoke_member(v_y_mem, 'Terminal removal after upheld sanction');
    IF (v_result->>'status') IS DISTINCT FROM 'revoked' THEN
        RAISE EXCEPTION 'FAIL [G4]: revoke failed: %', v_result;
    END IF;

    -- G5: y cannot be regarded → revoke again refused
    PERFORM pg_temp.sf_expect_error(
        'SELECT public.revoke_member(''' || v_y_mem || ''', ''Revoking an already revoked'')',
        '22023',
        'G5: already-revoked member cannot be revoked again');

    -- G6: pending member not revocable
    PERFORM pg_temp.sf_expect_error(
        'SELECT public.revoke_member(''' || v_z_mem || ''', ''Revoking a pending member'')',
        '22023',
        'G6: pending members are not revocable');

    RAISE NOTICE '✓ G. revoke_member: terminal, self-safe, admin-floor respected';

    -----------------------------------------------------------------------------
    -- H. open_sanctions reader: non-admins get an EMPTY set (no error, no leak);
    --     admins see the still-open sanction on admin2.
    PERFORM pg_temp.set_caller(v_x_auth);
    SELECT count(*) INTO v_count FROM public.open_sanctions();
    IF v_count IS DISTINCT FROM 0 THEN
        RAISE EXCEPTION 'FAIL [H1]: non-admin sees % open sanctions (should be hidden)', v_count;
    END IF;

    PERFORM pg_temp.set_caller(v_admin1_auth);
    SELECT count(*) INTO v_count
    FROM public.open_sanctions() WHERE sanction_id = v_s_x_admin2;
    IF v_count IS DISTINCT FROM 1 THEN
        RAISE EXCEPTION 'FAIL [H2]: admin cannot read the open sanction queue';
    END IF;

    RAISE NOTICE '>>> ALL SUSPENSION FLOW TESTS PASSED. <<<';
END $$;

ROLLBACK;
