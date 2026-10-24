-- ==============================================================================
-- RBAC SUITE (PLAN.md S1 — admin status as enforced data)
-- Run after `supabase db reset`:
--   docker exec -i supabase_db_network-tree-mvp \
--     psql -U postgres -d postgres -v ON_ERROR_STOP=1 < test_rbac.sql
--
-- Covers: member_role posture (no client writes, admin-only SELECT via genuine
-- role switch, no exec for anon), is_admin() semantics on member_role (dead
-- metadata channel), grant_admin / revoke_admin authorization curves
-- (admin-only, no self-service, ≥2-admin floor, no existence probing for
-- non-admins), and redeem_invitation no longer minting a `role` key in
-- member.metadata.
-- ==============================================================================

BEGIN;

CREATE OR REPLACE FUNCTION pg_temp.rbac_expect_error(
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

-- Set the caller identity consistently: auth.uid() reads request.jwt.claim.sub
-- (preferring it over the claims document), so BOTH must reflect the caller.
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

-- Fixture factory: auth.users + auth.identities + active member.
CREATE OR REPLACE FUNCTION pg_temp.make_member(
    p_auth UUID, p_email TEXT, p_id UUID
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
    VALUES (p_id, p_auth, 'active', jsonb_build_object('email', p_email));
END;
$fn$;

DO $$
DECLARE
    v_admin1_auth UUID := 'a1111111-1111-4111-a111-111111111111'::uuid;
    v_admin2_auth UUID := 'a2222222-2222-4222-a222-222222222222'::uuid;
    v_admin1_mem  UUID := 'b1111111-1111-4111-b111-111111111111'::uuid;
    v_admin2_mem  UUID := 'b2222222-2222-4222-b222-222222222222'::uuid;
    v_x_auth      UUID := gen_random_uuid(); -- fixture member (subject)
    v_x_mem       UUID := gen_random_uuid();
    v_y_auth      UUID := gen_random_uuid(); -- second fixture (never admin)
    v_y_mem       UUID := gen_random_uuid();
    v_result      JSONB;
    v_flag        BOOLEAN;
BEGIN
    PERFORM pg_temp.make_member(v_x_auth, 'rbac-x@test.internal', v_x_mem);
    PERFORM pg_temp.make_member(v_y_auth, 'rbac-y@test.internal', v_y_mem);

    -----------------------------------------------------------------------------
    -- A. member_role table posture
    -----------------------------------------------------------------------------
    IF has_table_privilege('anon', 'public.member_role', 'SELECT')
       OR has_table_privilege('anon', 'public.member_role', 'INSERT')
       OR has_table_privilege('anon', 'public.member_role', 'UPDATE') THEN
        RAISE EXCEPTION 'FAIL [A1]: anon must hold NO privileges on member_role';
    END IF;
    IF has_table_privilege('authenticated', 'public.member_role', 'INSERT')
       OR has_table_privilege('authenticated', 'public.member_role', 'UPDATE') THEN
        RAISE EXCEPTION 'FAIL [A2]: authenticated must hold no write privileges on member_role';
    END IF;

    -- RLS: the plain member sees nothing; admins see all rows.
    -- (Role switch is genuine: RLS applies to `authenticated`, not to the
    -- bypassing postgres superuser this script runs as.)
    PERFORM pg_temp.set_caller(v_x_auth);
    EXECUTE 'SET LOCAL ROLE authenticated';
    IF EXISTS (
        SELECT 1 FROM public.member_role r
        JOIN public.member m ON m.id = r.member_id
        WHERE m.auth_id = v_admin1_auth
    ) THEN
        EXECUTE 'RESET ROLE';
        RAISE EXCEPTION 'FAIL [A3]: non-admin can read member_role rows (RLS fail-open)';
    END IF;
    EXECUTE 'RESET ROLE';

    PERFORM pg_temp.set_caller(v_admin1_auth);
    EXECUTE 'SET LOCAL ROLE authenticated';
    IF NOT EXISTS (SELECT 1 FROM public.member_role WHERE member_id = v_admin2_mem) THEN
        EXECUTE 'RESET ROLE';
        RAISE EXCEPTION 'FAIL [A4]: admin cannot read member_role rows';
    END IF;
    EXECUTE 'RESET ROLE';

    RAISE NOTICE '✓ A. member_role posture: client write-locked, admin-only SELECT';

    -----------------------------------------------------------------------------
    -- B. is_admin() semantics — the metadata channel is dead
    -----------------------------------------------------------------------------
    PERFORM pg_temp.set_caller(v_x_auth);

    IF public.is_admin() THEN
        RAISE EXCEPTION 'FAIL [B1]: plain member reports as admin';
    END IF;

    -- Prove the free-text channel is dead: a live metadata role string plus
    -- NO member_role row must NOT authorise.
    UPDATE public.member
    SET metadata = metadata || '{"role": "admin"}'::jsonb
    WHERE id = v_x_mem;

    IF public.is_admin() THEN
        RAISE EXCEPTION 'FAIL [B2]: stale metadata role string still grants admin (S1 failed)';
    END IF;

    -- Cleanup the dead string so later checks measure member_role alone.
    UPDATE public.member SET metadata = metadata - 'role' WHERE id = v_x_mem;

    PERFORM pg_temp.set_caller(v_admin1_auth);
    IF NOT public.is_admin() THEN
        RAISE EXCEPTION 'FAIL [B3]: seeded admin no longer admin (member_role backfill broken)';
    END IF;

    PERFORM pg_temp.set_caller(v_admin2_auth);
    IF NOT public.is_admin() THEN
        RAISE EXCEPTION 'FAIL [B4]: seeded admin2 no longer admin (member_role backfill broken)';
    END IF;

    RAISE NOTICE '✓ B. is_admin() reads member_role; metadata role string is dead data';

    -----------------------------------------------------------------------------
    -- C. grant_admin / revoke_admin authorization curves
    --    Live admin set during C: starts {admin1, admin2}; x joins at C4.
    -----------------------------------------------------------------------------
    -- C1: non-admin cannot grant (authorization BEFORE target lookup → no probe)
    PERFORM pg_temp.set_caller(v_x_auth);

    PERFORM pg_temp.rbac_expect_error(
        'SELECT public.grant_admin(gen_random_uuid())',
        '42501',
        'C1: non-admin grant rejected without existence leak');

    -- C2: non-admin cannot revoke either
    PERFORM pg_temp.rbac_expect_error(
        'SELECT public.revoke_admin(gen_random_uuid())',
        '42501',
        'C2: non-admin revoke rejected without existence leak');

    -- C3: admin cannot grant/revoke themselves
    PERFORM pg_temp.set_caller(v_admin1_auth);

    PERFORM pg_temp.rbac_expect_error(
        'SELECT public.grant_admin(''' || v_admin1_mem || ''')',
        '23001',
        'C3a: admin cannot grant themselves');

    PERFORM pg_temp.rbac_expect_error(
        'SELECT public.revoke_admin(''' || v_admin1_mem || ''')',
        '23001',
        'C3b: admin cannot revoke themselves');

    -- C4: grant works; target becomes admin; grant is idempotent for live rows
    v_result := public.grant_admin(v_x_mem);
    IF (v_result->>'success')::boolean IS NOT TRUE THEN
        RAISE EXCEPTION 'FAIL [C4a]: grant_admin failed: %', v_result;
    END IF;

    PERFORM pg_temp.set_caller(v_x_auth);
    IF NOT public.is_admin() THEN
        RAISE EXCEPTION 'FAIL [C4b]: granted member does not report is_admin';
    END IF;

    PERFORM pg_temp.set_caller(v_admin1_auth);
    v_result := public.grant_admin(v_x_mem); -- already live → still success
    IF (v_result->>'success')::boolean IS NOT TRUE THEN
        RAISE EXCEPTION 'FAIL [C4c]: idempotent re-grant failed: %', v_result;
    END IF;

    -- C5: ≥2-admin floor — revoke admin2 → {admin1, x} remain → OK.
    v_result := public.revoke_admin(v_admin2_mem);
    IF (v_result->>'remaining_admins')::int IS DISTINCT FROM 2 THEN
        RAISE EXCEPTION 'FAIL [C5a]: unexpected remaining_admins: %', v_result;
    END IF;

    PERFORM pg_temp.set_caller(v_admin2_auth);
    IF public.is_admin() THEN
        RAISE EXCEPTION 'FAIL [C5b]: revoked admin still reports is_admin';
    END IF;

    PERFORM pg_temp.set_caller(v_admin1_auth);

    -- Revoking x now would leave exactly admin1 → the floor must refuse it.
    PERFORM pg_temp.rbac_expect_error(
        'SELECT public.revoke_admin(''' || v_x_mem || ''')',
        '23001',
        'C5c: revoking the second-to-last admin hits the ≥2-admin floor');

    -- C6: revoking a member who never held the role → P0002 not-found.
    PERFORM pg_temp.rbac_expect_error(
        'SELECT public.revoke_admin(''' || v_y_mem || ''')',
        'P0002',
        'C6: revoking a non-admin rejected');

    -- C7: revive path — grant_admin on a revoked row re-activates it;
    --     a later revoke then succeeds again.
    v_result := public.grant_admin(v_admin2_mem); -- revoke→re-grant revive
    IF (v_result->>'success')::boolean IS NOT TRUE THEN
        RAISE EXCEPTION 'FAIL [C7a]: revive of revoked role failed: %', v_result;
    END IF;

    PERFORM pg_temp.set_caller(v_admin2_auth);
    IF NOT public.is_admin() THEN
        RAISE EXCEPTION 'FAIL [C7b]: revived admin does not report is_admin';
    END IF;

    PERFORM pg_temp.set_caller(v_admin1_auth);

    v_result := public.revoke_admin(v_x_mem); -- 3 live admins → leaves 2 → OK
    IF (v_result->>'success')::boolean IS NOT TRUE
       OR (v_result->>'remaining_admins')::int IS DISTINCT FROM 2 THEN
        RAISE EXCEPTION 'FAIL [C7c]: expected successful revoke leaving 2 admins: %', v_result;
    END IF;

    RAISE NOTICE '✓ C. grant/revoke curves: admin-only, no self-service, no probing, ≥2-admin floor';

    -----------------------------------------------------------------------------
    -- D. redeem_invitation no longer writes a role key into member.metadata
    -----------------------------------------------------------------------------
    SELECT exists(
        SELECT 1 FROM pg_proc
        WHERE proname = 'redeem_invitation'
          AND prosrc LIKE '%jsonb_build_object(''role''%'
    ) INTO v_flag;

    IF v_flag THEN
        RAISE EXCEPTION 'FAIL [D1]: redeem_invitation still writes a role key into metadata';
    END IF;

    RAISE NOTICE '✓ D. redeem_invitation metadata is role-key-free (dead channel stays dead)';

    RAISE NOTICE '>>> ALL RBAC TESTS PASSED. <<<';
END $$;

ROLLBACK;
