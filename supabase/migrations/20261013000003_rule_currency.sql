-- ==============================================================================
-- F2 — CONFIGURABLE DEFAULT CURRENCY VIA rule_config (PLAN.md §4)
--
-- Removes the hard-coded 'KES' default in three places:
--   • value_event.currency column DEFAULT (the webhook now always passes an
--     explicit currency resolved from rule_config),
--   • the webhook's `|| 'KES'` fallback code,
--   • the frontend's `?? "KES"` display fallbacks.
-- The default becomes DATA: an active rule_config row. Scope fencing: this is
-- the DEFAULT only — per-org currency (organisation/org_membership) stays
-- phase 1b per the plan.
-- ==============================================================================

-- ------------------------------------------------------------------------------
-- 1. Extend the rule_config key domain and seed the default
-- ------------------------------------------------------------------------------
ALTER TABLE public.rule_config
    DROP CONSTRAINT IF EXISTS rule_config_key_valid;

ALTER TABLE public.rule_config
    ADD CONSTRAINT rule_config_key_valid
    CHECK (key IN ('reward_percentages', 'currency_default'));

INSERT INTO public.rule_config (key, value, is_active)
VALUES ('currency_default', '"KES"'::jsonb, true)
ON CONFLICT DO NOTHING;

-- ------------------------------------------------------------------------------
-- 2. Definer helpers
--    active_currency(): the active default (NULL when unconfigured — callers
--    decide their failure semantics; no silent strings in code).
-- ------------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.active_currency()
RETURNS TEXT
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
    SELECT value#>>'{}' -- strip the jsonb scalar to plain text
    FROM public.rule_config
    WHERE key = 'currency_default' AND is_active
    LIMIT 1;
$$;

COMMENT ON FUNCTION public.active_currency() IS
    'Active currency_default rule value, or NULL when unconfigured (callers must fail explicitly).';

-- get_active_rules(): the read snapshot the frontend shows on /settings.
-- rule_config is not readable by client roles, so this DEFINER view of the
-- two live rules is the sanctioned surface.
CREATE OR REPLACE FUNCTION public.get_active_rules()
RETURNS JSONB
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
    SELECT jsonb_object_agg(key, value)
    FROM public.rule_config
    WHERE is_active;
$$;

REVOKE ALL ON FUNCTION public.active_currency() FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.active_currency() TO authenticated, service_role;
REVOKE ALL ON FUNCTION public.get_active_rules() FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.get_active_rules() TO authenticated, service_role;

-- ------------------------------------------------------------------------------
-- 3. Drop the hard-coded column default; currency becomes fully explicit.
--    Direct inserts (seed, tests) already pass a currency; the webhook resolves
--    the payload currency first and rule_config second.
-- ------------------------------------------------------------------------------
ALTER TABLE public.value_event
    ALTER COLUMN currency DROP DEFAULT;

COMMENT ON COLUMN public.value_event.currency IS
    'Configurable ISO currency code or asset token symbol. Always provided explicitly by the writer; the default lives in rule_config (currency_default).';

NOTIFY pgrst, 'reload schema';
