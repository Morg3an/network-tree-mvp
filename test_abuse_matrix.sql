-- ==============================================================================
-- ABUSE METHOD MATRIX (PLAN.md S3 — the plan's six abuse methods, executable)
-- Run after `supabase db reset`:
--   docker exec -i supabase_db_network-tree-mvp \
--     psql -U postgres -d postgres -v ON_ERROR_STOP=1 < test_abuse_matrix.sql
--
-- Each abuse method the plan demands is asserted to FAIL with the documented
-- SQLSTATE. Positive controls prove legitimate use still works under all the
-- locks. Known documented gap (audit §3.4, NOT asserted here): share
-- conservation is per-row only — Σ(levels) ≤ amount is not database-enforced.
-- ==============================================================================

BEGIN;

CREATE OR REPLACE FUNCTION pg_temp.am_expect_error(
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

DO $$
DECLARE
    v_admin1_auth UUID := 'a1111111-1111-4111-a111-111111111111'::uuid;
    v_admin2_auth UUID := 'a2222222-2222-4222-a222-222222222222'::uuid;
    v_admin1_mem  UUID := 'b1111111-1111-4111-b111-111111111111'::uuid;
    v_admin2_mem  UUID := 'b2222222-2222-4222-b222-222222222222'::uuid;
    v_partner_mem UUID := 'b3333333-3333-4333-b333-333333333333'::uuid;
    v_partner_auth UUID;
    v_event_id    UUID;
    v_token1      TEXT;
    v_token2      TEXT;
    v_token3      TEXT;
    v_token4      TEXT;
    v_check       JSONB;
    v_cnt         INT;
    v_denied      BOOLEAN;
    v_tabname     TEXT;
BEGIN
    SELECT auth_id INTO v_partner_auth FROM public.member WHERE id = v_partner_mem;

    -----------------------------------------------------------------------------
    -- METHOD 1 — Duplicate-account identity / rejoin under new details
    -----------------------------------------------------------------------------
    -- 1a (positive): a member joins exactly once via their invite.
    PERFORM pg_temp.set_caller(v_admin1_auth);
    v_token1 := (public.create_invitation('dup-abuse@test.internal')->>'token');

    PERFORM pg_temp.set_caller(NULL);
    PERFORM public.redeem_invitation(v_token1, 'StrongPass123!');
    -- the invitation is now redeemed; the new member row exists as pending.

    SELECT count(*) INTO v_cnt FROM public.invitation WHERE email = 'dup-abuse@test.internal';
    IF v_cnt IS DISTINCT FROM 1 THEN
        RAISE EXCEPTION 'FAIL [1-setup]: unexpected invitation count %', v_cnt;
    END IF;

    -- 1a: token replay → refused
    PERFORM pg_temp.am_expect_error(
        'SELECT public.redeem_invitation(''' || v_token1 || ''', ''StrongPass123!'')',
        '22023',
        '1a: replayed invitation token refused');

    -- 1b: same member rejoining via a fresh invite for the same email → the
    --     joining_edge (invitee UNIQUE) makes the second join fail atomically.
    --     Note: creation works because the first invite is no longer pending —
    --     but redemption must refuse.
    PERFORM pg_temp.set_caller(v_admin1_auth);
    v_token2 := (public.create_invitation('dup-abuse@test.internal')->>'token');
    PERFORM pg_temp.am_expect_error(
        'SELECT public.redeem_invitation(''' || v_token2 || ''', ''StrongPass123!'')',
        '23505',
        '1b: duplicate-account rejoin refused by joining_edge uniqueness');

    -- 1c: clients cannot mint constituent rows directly (grant level).
    PERFORM pg_temp.set_caller(v_partner_auth);
    EXECUTE 'SET LOCAL ROLE authenticated';
    PERFORM pg_temp.am_expect_error(
        'INSERT INTO public.joining_edge (inviter_id, invitee_id) VALUES ('''
            || v_admin1_mem || ''', ''' || v_partner_mem || ''')',
        '42501',
        '1c: direct joining_edge INSERT denied to members');
    EXECUTE 'RESET ROLE';

    RAISE NOTICE '✓ METHOD 1 blocked: single-join per person, replay refused, no direct row minting';

    -----------------------------------------------------------------------------
    -- METHOD 2 — Self-backing and backing cycles
    -----------------------------------------------------------------------------
    PERFORM pg_temp.am_expect_error(
        'INSERT INTO public.backing (backer_id, backed_id) VALUES ('''
            || v_partner_mem || ''', ''' || v_partner_mem || ''')',
        '23514',
        '2a: self-backing refused');

    -- cycle: admin1 backs admin2 succeeds (positive control — their chain
    -- stock is installed once here and re-used by METHOD 4's fixture);
    -- then admin2 backing admin1 back creates a cycle → refused.
    INSERT INTO public.backing (backer_id, backed_id)
    VALUES (v_admin1_mem, v_admin2_mem);

    PERFORM pg_temp.am_expect_error(
        'INSERT INTO public.backing (backer_id, backed_id) VALUES ('''
            || v_admin2_mem || ''', ''' || v_admin1_mem || ''')',
        '23514',
        '2b: backing cycle refused');

    RAISE NOTICE '✓ METHOD 2 blocked: self-backing and cycles refused';

    -----------------------------------------------------------------------------
    -- METHOD 3 — Collusive sign-off gaming
    -----------------------------------------------------------------------------
    PERFORM pg_temp.set_caller(v_partner_auth);
    PERFORM pg_temp.am_expect_error(
        'SELECT public.confirm_value_event(''e1111111-1111-4111-e111-111111111111'')',
        '42501',
        '3a: non-admin actor cannot sign off own event (no probe)');

    PERFORM pg_temp.am_expect_error(
        'SELECT public.confirm_value_event(gen_random_uuid())',
        '42501',
        '3b: unknown event uuid indistinguishable from unauthorized (no probe)');

    -- anon cannot even EXECUTE the sign-off RPCs.
    IF has_function_privilege('anon', 'public.confirm_value_event(uuid)', 'EXECUTE') THEN
        RAISE EXCEPTION 'FAIL [3c]: anon can EXECUTE confirm_value_event';
    END IF;
    IF has_function_privilege('anon', 'public.is_admin()', 'EXECUTE') THEN
        RAISE EXCEPTION 'FAIL [3d]: anon can EXECUTE is_admin';
    END IF;
    IF has_function_privilege('anon', 'public.activate_member(uuid)', 'EXECUTE') THEN
        RAISE EXCEPTION 'FAIL [3e]: anon can EXECUTE activate_member';
    END IF;
    IF has_function_privilege('anon', 'public.suspend_member(uuid,text)', 'EXECUTE') THEN
        RAISE EXCEPTION 'FAIL [3f]: anon can EXECUTE suspend_member';
    END IF;
    IF has_function_privilege('anon', 'public.revoke_member(uuid,text)', 'EXECUTE') THEN
        RAISE EXCEPTION 'FAIL [3g]: anon can EXECUTE revoke_member';
    END IF;
    IF has_function_privilege('anon', 'public.decide_sanction(uuid,bool)', 'EXECUTE') THEN
        RAISE EXCEPTION 'FAIL [3h]: anon can EXECUTE decide_sanction';
    END IF;
    IF has_function_privilege('anon', 'public.open_sanctions()', 'EXECUTE') THEN
        RAISE EXCEPTION 'FAIL [3i]: anon can EXECUTE open_sanctions';
    END IF;

    RAISE NOTICE '✓ METHOD 3 blocked: sign-off admin/designated only, actor-blocked, no probes, anon exec-locked';

    -----------------------------------------------------------------------------
    -- METHOD 4 — Value event inflation / share overflow
    -----------------------------------------------------------------------------
    PERFORM pg_temp.am_expect_error(
        'INSERT INTO public.value_event (actor_id, amount, currency, status, metadata) '
        || 'VALUES (''' || v_partner_mem || ''', 0, ''KES'', ''pending_confirmation'', ''{}''::jsonb)',
        '23514',
        '4a: zero-amount value event refused');

    PERFORM pg_temp.am_expect_error(
        'INSERT INTO public.value_event (actor_id, amount, currency, status, metadata) '
        || 'VALUES (''' || v_partner_mem || ''', -5, ''KES'', ''pending_confirmation'', ''{}''::jsonb)',
        '23514',
        '4b: negative-amount value event refused');

    -- Share-path conservation: the chain admin1→admin2 was installed by
    -- METHOD 2; add admin2→partner so partner's events pay L1 admin2, L2 admin1.
    INSERT INTO public.backing (backer_id, backed_id)
    VALUES (v_admin2_mem, v_partner_mem)
    ON CONFLICT (backed_id) DO NOTHING; -- admin2 backs partner (L2 = admin1)

    INSERT INTO public.value_event (id, actor_id, amount, currency, status, metadata)
    VALUES (gen_random_uuid(), v_partner_mem, 1000, 'KES', 'pending_confirmation',
            jsonb_build_object('event_reference', 'AB-METHOD-4'))
    RETURNING id INTO v_event_id;

    -- Sign-off path creates L1 (admin2, 700) and L2 (admin1, 300) — conserved.
    PERFORM pg_temp.set_caller(v_admin1_auth);
    PERFORM public.confirm_value_event(v_event_id);
    PERFORM pg_temp.set_caller(v_admin2_auth);
    PERFORM public.confirm_value_event(v_event_id);

    PERFORM pg_temp.set_caller(NULL);

    -- Direct attempts to mint extra shares: chain-aligned rows that pass the
    -- Rule 2 trigger still hit the (event, level) unique slot; chain-DE-aligned
    -- or mathematically-impossible rows hit the trigger first. Note: the
    -- Σ(levels) ≤ amount cap is a documented audit §3.4 gap and is NOT asserted.
    PERFORM pg_temp.am_expect_error(
        'INSERT INTO public.reward_share (value_event_id, recipient_id, level, amount) '
        || 'VALUES (''' || v_event_id || ''', ''' || v_admin2_mem || ''', 1, 800)',
        '23505', -- valid chain data; the L1 slot is already taken
        '4c: second share on a taken (event, level) slot refused');

    PERFORM pg_temp.am_expect_error(
        'INSERT INTO public.reward_share (value_event_id, recipient_id, level, amount) '
        || 'VALUES (''' || v_event_id || ''', ''' || v_admin1_mem || ''', 2, 900)',
        '23514', -- Rule 2 fires first: L2 (900) ≥ L1 (700)
        '4d: L2 share not mathematically smaller than L1 refused');

    -- Direct share minting is DEF-whatever: authenticated INSERT revoked.
    PERFORM pg_temp.set_caller(v_partner_auth);
    EXECUTE 'SET LOCAL ROLE authenticated';
    PERFORM pg_temp.am_expect_error(
        'INSERT INTO public.reward_share (value_event_id, recipient_id, level, amount) '
        || 'VALUES (''' || v_event_id || ''', ''' || v_admin1_mem || ''', 1, 100)',
        '42501',
        '4e: direct reward_share INSERT denied to members');
    EXECUTE 'RESET ROLE';

    RAISE NOTICE '✓ METHOD 4 blocked: non-positive amounts refused, slots unique, client writes denied (Σ-gap documented in audit §3.4)';

    -----------------------------------------------------------------------------
    -- METHOD 5 — Invitation abuse (harvesting / replay / expiry / binding)
    -----------------------------------------------------------------------------
    -- 5a: expiry beats the token
    v_token3 := (public.create_invitation('expired-ab@test.internal')->>'token');
    UPDATE public.invitation SET expires_at = now() - interval '1 second'
    WHERE email = 'expired-ab@test.internal';

    PERFORM pg_temp.am_expect_error(
        'SELECT public.redeem_invitation(''' || v_token3 || ''', ''StrongPass123!'')',
        '22023',
        '5a: expired invitation refused');

    -- 5b: tokens are hashed at rest (the raw token is never a column value).
    IF EXISTS (
        SELECT 1 FROM public.invitation WHERE token_hash = v_token3
    ) THEN
        RAISE EXCEPTION 'FAIL [5b]: raw token stored in the token_hash column';
    END IF;

    -- 5c: inviter cannot hold two live invitations for the same email
    PERFORM pg_temp.set_caller(v_admin1_auth);
    PERFORM public.create_invitation('pending-ab@test.internal');
    PERFORM pg_temp.am_expect_error(
        'SELECT public.create_invitation(''pending-ab@test.internal'')',
        '23505',
        '5c: two live invitations for the same (inviter, email) refused');

    -- 5d: token validator is anonymous-safe and never leaks state
    PERFORM pg_temp.am_expect_error(
        'SELECT public.validate_invitation_token(''short'')',
        '22023',
        '5d-1: validator rejects malformed tokens');
    PERFORM pg_temp.am_expect_error(
        'SELECT public.validate_invitation_token(''totally-bogus-token-aaaaaaaaaaaaaaaaaaaaa'')',
        '22023',
        '5d-2: validator returns the same error for unknown tokens');
    PERFORM pg_temp.am_expect_error(
        'SELECT public.validate_invitation_token(''' || v_token3 || ''')',
        '22023',
        '5d-3: expired invitations rejected identically (no state oracle)');
    PERFORM pg_temp.set_caller(v_admin1_auth);
    v_token4 := (public.create_invitation('validate-ab@test.internal')->>'token');
    v_check := public.validate_invitation_token(v_token4);
    IF v_check->>'email' IS DISTINCT FROM 'validate-ab@test.internal' THEN
        RAISE EXCEPTION 'FAIL [5d-4]: validator returned wrong bound email';
    END IF;
    IF v_check ? 'status' OR v_check ? 'token_hash' OR v_check ? 'id' THEN
        RAISE EXCEPTION 'FAIL [5d-5]: validator leaks invitation internals';
    END IF;

    RAISE NOTICE '✓ METHOD 5 blocked: expiry, hash-at-rest, inviter dedup, safe validator enforced';

    -----------------------------------------------------------------------------
    -- METHOD 6 — Privilege escalation through client-side grants
    -----------------------------------------------------------------------------
    EXECUTE 'SET LOCAL ROLE authenticated';
    FOREACH v_tabname IN ARRAY ARRAY['member', 'joining_edge', 'backing', 'value_event',
                                 'reward_share', 'identity_signal', 'status_history',
                                 'sanction', 'member_role', 'rule_config'] LOOP
        v_denied := NOT has_table_privilege(
            'authenticated', 'public.' || v_tabname, 'INSERT');
        IF NOT v_denied THEN
            EXECUTE 'RESET ROLE';
            RAISE EXCEPTION 'FAIL [6]: authenticated holds INSERT on %', v_tabname;
        END IF;
    END LOOP;
    EXECUTE 'RESET ROLE';

    IF NOT has_table_privilege('authenticated', 'public.my_rewards', 'SELECT') THEN
        RAISE EXCEPTION 'FAIL [6b]: legitimate member lost read access to my_rewards';
    END IF;

    RAISE NOTICE '✓ METHOD 6 blocked: writes stay definer/service-only across every table; legit reads intact';

    RAISE NOTICE '>>> ALL SIX ABUSE METHODS BLOCKED. <<<';
END $$;

ROLLBACK;
