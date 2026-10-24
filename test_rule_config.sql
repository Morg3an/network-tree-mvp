-- ==============================================================================
-- RULE CONFIG SUITE (PLAN.md F2 — configurable default currency)
-- Run after `supabase db reset`:
--   docker exec -i supabase_db_network-tree-mvp \
--     psql -U postgres -d postgres -v ON_ERROR_STOP=1 < test_rule_config.sql
--
-- Covers: the currency_default rule key domain, active_currency()/get_active_rules()
-- helpers, rotation semantics (deactivate + re-activate a new value), client-role
-- lockdown of rule_config, and the removed hard-coded column default
-- (inserts without an explicit currency now fail rather than defaulting).
-- ==============================================================================

BEGIN;

CREATE OR REPLACE FUNCTION pg_temp.rc_expect_error(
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

DO $$
DECLARE
    v_currency      TEXT;
    v_rules         JSONB;
    v_seed_admin1   UUID := 'a1111111-1111-4111-a111-111111111111'::uuid;
    v_actor_mem     UUID := 'b3333333-3333-4333-b333-333333333333'::uuid;
BEGIN
    -----------------------------------------------------------------------------
    -- A. Helpers return the seeded rule
    -----------------------------------------------------------------------------
    SELECT public.active_currency() INTO v_currency;
    IF v_currency IS DISTINCT FROM 'KES' THEN
        RAISE EXCEPTION 'FAIL [A1]: active_currency() = %, expected KES', v_currency;
    END IF;

    SELECT public.get_active_rules() INTO v_rules;
    IF (v_rules->'currency_default'#>>'{}') IS DISTINCT FROM 'KES' THEN
        RAISE EXCEPTION 'FAIL [A2]: get_active_rules missing currency_default: %', v_rules;
    END IF;
    IF (v_rules->'reward_percentages'->>'level_1')::numeric IS DISTINCT FROM 0.70 THEN
        RAISE EXCEPTION 'FAIL [A3]: get_active_rules missing reward percentages: %', v_rules;
    END IF;

    RAISE NOTICE '✓ A. active helpers return the active rules';

    -----------------------------------------------------------------------------
    -- B. Rotation semantics: deactivate + re-activate a new value
    -----------------------------------------------------------------------------
    UPDATE public.rule_config SET is_active = false
    WHERE key = 'currency_default';

    IF public.active_currency() IS NOT NULL THEN
        RAISE EXCEPTION 'FAIL [B1]: inactive rule must not resolve';
    END IF;

    INSERT INTO public.rule_config (key, value, is_active)
    VALUES ('currency_default', '"USD"'::jsonb, true);

    IF public.active_currency() IS DISTINCT FROM 'USD' THEN
        RAISE EXCEPTION 'FAIL [B2]: rotated rule not honored';
    END IF;

    -- Only one active row per key (partial unique index)
    PERFORM pg_temp.rc_expect_error(
        'INSERT INTO public.rule_config (key, value, is_active) VALUES (''currency_default'', ''"EUR"''::jsonb, true)',
        '23505',
        'B3: second active row for a key refused');

    -- Unknown keys are outside the domain
    PERFORM pg_temp.rc_expect_error(
        'INSERT INTO public.rule_config (key, value, is_active) VALUES (''evil_key'', ''"x"''::jsonb, true)',
        '23514',
        'B4: unknown rule key refused');

    SELECT public.active_currency() INTO v_currency; -- capture for later sections

    RAISE NOTICE '✓ B. rotation: deactivation hides the rule; re-activation applies the new value';

    -----------------------------------------------------------------------------
    -- C. Client-role lockdown of rule_config
    -----------------------------------------------------------------------------
    IF has_table_privilege('anon', 'public.rule_config', 'SELECT')
       OR has_table_privilege('authenticated', 'public.rule_config', 'SELECT')
       OR has_table_privilege('authenticated', 'public.rule_config', 'INSERT') THEN
        RAISE EXCEPTION 'FAIL [C1]: client roles must hold no direct rule_config privileges';
    END IF;

    RAISE NOTICE '✓ C. rule_config stays server-side only (read via get_active_rules)';

    -----------------------------------------------------------------------------
    -- D. The hard-coded default is gone: inserts without currency fail
    -----------------------------------------------------------------------------
    PERFORM pg_temp.rc_expect_error(
        'INSERT INTO public.value_event (actor_id, amount, currency, status, metadata) '
        || 'VALUES (''' || v_actor_mem || ''', 10, NULL, ''pending_confirmation'', ''{}''::jsonb)',
        '23502',
        'D1: inserting a value event without an explicit currency fails (no default)');

    -- Meanwhile explicit currencies still work.
    INSERT INTO public.value_event (actor_id, amount, currency, status, metadata)
    VALUES (v_actor_mem, 10, 'KES', 'pending_confirmation', '{}'::jsonb);

    RAISE NOTICE '✓ D. value_event.currency has no default; explicit writers unaffected';

    RAISE NOTICE '>>> ALL RULE CONFIG TESTS PASSED. <<<';
END $$;

ROLLBACK;
