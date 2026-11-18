-- ==============================================================================
-- PRACTICE GROUPS RULE CONFIG (AGENTS.md §8.1: admin-defined groups)
--
-- 1. Widens the rule_config key domain with 'practice_groups': the
--    admin-maintained group catalogue rendered read-only on /groups by
--    every partner (positive-only visibility applies).
-- 2. Re-emits update_rule_config with the same authorization discipline
--    (admin-only, authorize BEFORE structural details) plus a structural
--    validation branch for the new key. Fail loudly, never drift silently.
-- ==============================================================================

-- ------------------------------------------------------------------------------
-- 1. rule_config: widen the key domain
-- ------------------------------------------------------------------------------
ALTER TABLE public.rule_config
    DROP CONSTRAINT IF EXISTS rule_config_key_valid;

ALTER TABLE public.rule_config
    ADD CONSTRAINT rule_config_key_valid
    CHECK (key IN ('reward_percentages', 'currency_default', 'score_decay', 'cash_redemption', 'practice_groups'));

-- No seed row: an absent practice_groups key means "no groups published yet"
-- and the /groups page renders its positive empty state.

-- ------------------------------------------------------------------------------
-- 2. update_rule_config — re-emitted with practice_groups support.
-- ------------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.update_rule_config(p_key TEXT, p_value JSONB)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
    v_caller_member_id UUID;
    v_group JSONB;
    v_score JSONB;
BEGIN
    IF auth.uid() IS NULL THEN
        RAISE EXCEPTION 'Authentication required' USING ERRCODE = 'insufficient_privilege';
    END IF;

    SELECT id INTO v_caller_member_id
    FROM public.member
    WHERE auth_id = auth.uid() AND status = 'active';

    IF v_caller_member_id IS NULL OR NOT public.is_admin() THEN
        RAISE EXCEPTION
            'Not authorized: only administrators can change system rules'
            USING ERRCODE = 'insufficient_privilege';
    END IF;

    IF p_key NOT IN ('reward_percentages', 'currency_default', 'score_decay', 'cash_redemption', 'practice_groups') THEN
        RAISE EXCEPTION 'Unknown rule key: %', p_key USING ERRCODE = 'invalid_parameter_value';
    END IF;

    -- Structural validation per rule key (fail loudly, never drift silently).
    IF p_key = 'currency_default' THEN
        IF jsonb_typeof(p_value) <> 'string'
           OR NOT (p_value#>>'{}') ~ '^[A-Z0-9]{3,10}$' THEN
            RAISE EXCEPTION
                'currency_default must be a 3-10 letter/digit code (e.g. "KES")'
                USING ERRCODE = 'invalid_parameter_value';
        END IF;
    ELSIF p_key = 'reward_percentages' THEN
        IF jsonb_typeof(p_value) <> 'object'
           OR p_value->>'level_1' IS NULL
           OR p_value->>'level_2' IS NULL
           OR NOT (p_value->>'level_1')::numeric >= 0
           OR NOT (p_value->>'level_2')::numeric >= 0
           OR NOT ((p_value->>'level_1')::numeric + (p_value->>'level_2')::numeric) <= 1 THEN
            RAISE EXCEPTION
                'reward_percentages must be an object with non-negative level_1/level_2 summing to at most 1.0'
                USING ERRCODE = 'invalid_parameter_value';
        END IF;
    ELSIF p_key = 'score_decay' THEN
        IF jsonb_typeof(p_value) <> 'object'
           OR p_value->>'decay_percent' IS NULL
           OR NOT (p_value->>'decay_percent')::numeric BETWEEN 0 AND 1
           OR p_value->>'period_days' IS NULL
           OR NOT (p_value->>'period_days')::numeric > 0
           OR NOT ((p_value->>'vouch_grace_days' IS NULL)
                   OR (p_value->>'vouch_grace_days')::numeric >= 0) THEN
            RAISE EXCEPTION
                'score_decay must be an object: {decay_percent: 0..1, period_days: >0, vouch_grace_days?: >=0}'
                USING ERRCODE = 'invalid_parameter_value';
        END IF;
    ELSIF p_key = 'practice_groups' THEN
        IF jsonb_typeof(p_value) <> 'array'
           OR jsonb_array_length(p_value) > 50 THEN
            RAISE EXCEPTION
                'practice_groups must be an array of at most 50 groups'
                USING ERRCODE = 'invalid_parameter_value';
        END IF;
        FOR v_group IN SELECT * FROM jsonb_array_elements(p_value) LOOP
            IF jsonb_typeof(v_group) <> 'object'
               OR v_group->>'name' IS NULL
               OR char_length(v_group->>'name') = 0
               OR char_length(v_group->>'name') > 100
               OR v_group->>'benefit' IS NULL
               OR char_length(v_group->>'benefit') = 0
               OR char_length(v_group->>'benefit') > 250 THEN
                RAISE EXCEPTION
                    'every practice_group needs a name (1-100 chars) and a benefit (1-250 chars)'
                    USING ERRCODE = 'invalid_parameter_value';
            END IF;
            v_score := v_group->'minimum_own_score';
            IF NOT (
                v_score IS NULL
                OR (jsonb_typeof(v_score) = 'number' AND (v_score#>>'{}')::numeric >= 0)
            ) THEN
                RAISE EXCEPTION
                    'minimum_own_score must be null or a non-negative number'
                    USING ERRCODE = 'invalid_parameter_value';
            END IF;
        END LOOP;
    ELSE -- cash_redemption
        IF jsonb_typeof(p_value) <> 'object'
           OR p_value->>'conversion_rate' IS NULL
           OR NOT (p_value->>'conversion_rate')::numeric > 0
           OR NOT ((p_value->>'min_points' IS NULL)
                   OR (p_value->>'min_points')::numeric >= 0) THEN
            RAISE EXCEPTION
                'cash_redemption must be an object: {conversion_rate: >0, min_points?: >=0}'
                USING ERRCODE = 'invalid_parameter_value';
        END IF;
    END IF;

    -- Versioned swap: deactivate the live row, activate the new one.
    UPDATE public.rule_config
    SET is_active = false
    WHERE key = p_key AND is_active;

    INSERT INTO public.rule_config (key, value, is_active)
    VALUES (p_key, p_value, true);

    RETURN jsonb_build_object(
        'success', true,
        'key', p_key,
        'value', p_value,
        'updated_by', v_caller_member_id
    );
END;
$$;

REVOKE ALL ON FUNCTION public.update_rule_config(TEXT, JSONB) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.update_rule_config(TEXT, JSONB) TO authenticated, service_role;
