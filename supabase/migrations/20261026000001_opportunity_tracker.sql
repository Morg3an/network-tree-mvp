-- ==============================================================================
-- OPPORTUNITY TRACKER — MUTABLE CRM STAGING (AGENTS.md §5.6, §3, §7.3)
--
-- Pipeline staging table that bridges the partner UI and the ERPNext CRM:
--   1. Partners stage opportunities here (status 'Submitted').
--   2. The submit-opportunity Edge Function relays them to ERPNext.
--   3. Lightweight webhooks move the status ('In Review', 'Negotiating',
--      'Converted', 'Lost') so partners have dashboard visibility.
--   4. ONLY the erpnext-webhook path ever converts a won deal into an
--      immutable value_event row (AGENTS.md §3 step 5) — this table NEVER
--      touches the ledger.
--
-- This is the ONLY table related to deals that may be updated freely by
-- webhooks. It is deliberately NOT append-only; webhooks act through the
-- service_role, which bypasses RLS.
--
-- RLS matrix (§6.2, fail-closed DENY ALL):
--   - Members: SELECT + INSERT their own rows only.
--   - Admins (public.is_admin()): SELECT + INSERT + UPDATE all rows.
--   - Members never UPDATE: pipeline status belongs to the CRM/admin
--     console, never to the submitter. No DELETE grant for anyone.
-- ==============================================================================

-- ------------------------------------------------------------------------------
-- 1. Table
-- ------------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.opportunity_tracker (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    member_id UUID NOT NULL REFERENCES public.member(id) ON DELETE RESTRICT,
    -- Authorized MVP options only (AGENTS.md §4: A, B, D, E).
    opportunity_type TEXT NOT NULL
        CONSTRAINT opportunity_tracker_type_valid
            CHECK (opportunity_type IN ('A', 'B', 'D', 'E')),
    title TEXT NOT NULL
        CONSTRAINT opportunity_tracker_title_len
            CHECK (char_length(title) BETWEEN 3 AND 200),
    estimated_value NUMERIC(18, 4)
        CONSTRAINT opportunity_tracker_estimate_positive
            CHECK (estimated_value IS NULL OR estimated_value > 0),
    currency TEXT
        CONSTRAINT opportunity_tracker_currency_format
            CHECK (currency IS NULL OR currency ~ '^[A-Z0-9]{3,10}$'),
    notes TEXT
        CONSTRAINT opportunity_tracker_notes_len
            CHECK (notes IS NULL OR char_length(notes) <= 2000),
    -- Deal-specific attribution (AGENTS.md §7.3): resolved member UUIDs of
    -- co-referrers. Validation of id ownership happens in the Edge Function
    -- BEFORE submission; this is a staging projection, not a financial column.
    referred_by_contact_ids UUID[] NOT NULL DEFAULT ARRAY[]::uuid[]
        CONSTRAINT opportunity_tracker_referrers_cap
            CHECK (cardinality(referred_by_contact_ids) <= 10),
    -- Free-form pipeline status owned by webhooks/admins.
    status TEXT NOT NULL DEFAULT 'Submitted'
        CONSTRAINT opportunity_tracker_status_valid
            CHECK (status IN ('Submitted', 'In Review', 'Negotiating', 'Converted', 'Lost')),
    -- CRM linkage for webhook reconciliation (spec §5.6).
    erpnext_lead_id TEXT,
    created_at TIMESTAMPTZ NOT NULL DEFAULT timezone('utc'::text, now()),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT timezone('utc'::text, now())
);

COMMENT ON TABLE public.opportunity_tracker IS
    'Mutable CRM pipeline staging (AGENTS.md §5.6). Members insert/read own rows, admins all; status is updated freely by webhooks (service_role). No ledger semantics: value_event rows arise only via erpnext-webhook.';

-- ------------------------------------------------------------------------------
-- 2. updated_at maintenance trigger (mirrors the house pattern used on member)
-- ------------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.touch_opportunity_tracker()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
BEGIN
    NEW.updated_at = timezone('utc'::text, now());
    RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_touch_opportunity_tracker ON public.opportunity_tracker;
CREATE TRIGGER trg_touch_opportunity_tracker
    BEFORE UPDATE ON public.opportunity_tracker
    FOR EACH ROW EXECUTE FUNCTION public.touch_opportunity_tracker();

-- ------------------------------------------------------------------------------
-- 3. Indexes: partner pipeline reads and webhook reconciliation lookups
-- ------------------------------------------------------------------------------
CREATE INDEX IF NOT EXISTS idx_opportunity_tracker_member_created
    ON public.opportunity_tracker (member_id, created_at DESC) WITH (fillfactor = 100);

CREATE INDEX IF NOT EXISTS idx_opportunity_tracker_erpnext_lead
    ON public.opportunity_tracker (erpnext_lead_id)
    WHERE erpnext_lead_id IS NOT NULL;

-- ------------------------------------------------------------------------------
-- 4. RLS: enabled, fail-closed, explicit policies only
-- ------------------------------------------------------------------------------
ALTER TABLE public.opportunity_tracker ENABLE ROW LEVEL SECURITY;

-- SELECT: members see their own pipeline; admins see everything.
DROP POLICY IF EXISTS opportunity_tracker_select_own ON public.opportunity_tracker;
CREATE POLICY opportunity_tracker_select_own ON public.opportunity_tracker
    FOR SELECT TO authenticated
    USING (member_id = public.current_member_id());

DROP POLICY IF EXISTS opportunity_tracker_select_admin ON public.opportunity_tracker;
CREATE POLICY opportunity_tracker_select_admin ON public.opportunity_tracker
    FOR SELECT TO authenticated
    USING (public.is_admin());

-- INSERT: members may stage for themselves ONLY, while active; admins may
-- stage on behalf of anyone (admin console intake).
DROP POLICY IF EXISTS opportunity_tracker_insert_own ON public.opportunity_tracker;
CREATE POLICY opportunity_tracker_insert_own ON public.opportunity_tracker
    FOR INSERT TO authenticated
    WITH CHECK (
        member_id = public.current_member_id()
        AND EXISTS (
            SELECT 1 FROM public.member
            WHERE id = public.current_member_id()
              AND status = 'active'
        )
    );

DROP POLICY IF EXISTS opportunity_tracker_insert_admin ON public.opportunity_tracker;
CREATE POLICY opportunity_tracker_insert_admin ON public.opportunity_tracker
    FOR INSERT TO authenticated
    WITH CHECK (public.is_admin());

-- UPDATE: admins only — pipeline statuses are CRM-side truths. Members
-- re-submit as new staging rows instead of mutating history.
DROP POLICY IF EXISTS opportunity_tracker_update_admin ON public.opportunity_tracker;
CREATE POLICY opportunity_tracker_update_admin ON public.opportunity_tracker
    FOR UPDATE TO authenticated
    USING (public.is_admin())
    WITH CHECK (public.is_admin());

-- No DELETE policy for anyone: staging history is retained and reconciled
-- against the CRM, never erased from a client session.

-- ------------------------------------------------------------------------------
-- 5. Grants (fail-closed): no client role holds implicit rights.
--    service_role (used by webhooks + Edge Functions) keeps full access.
-- ------------------------------------------------------------------------------
REVOKE ALL ON public.opportunity_tracker FROM anon, authenticated, public;
GRANT SELECT, INSERT, UPDATE ON public.opportunity_tracker TO authenticated;
GRANT SELECT, INSERT, UPDATE, DELETE ON public.opportunity_tracker TO service_role;
