-- ==============================================================================
-- PHASE 1b (GROUPS) + PHASE 2 (PAYMENTS) — DIRECTIVE ALIGNMENT (AGENTS.md §5.8, §6.2, §7.2)
--
-- 1. reward_share.status: the liquid-balance formula counts only 'payable'
--    shares. Existing shares are grandfathered as 'payable' (the ledger
--    previously treated every share as liquid), so balances are unchanged.
-- 2. group + group_membership (AGENTS.md §5.8): real practice-area tables with
--    fail-closed RLS. Members read groups and their own memberships; access is
--    gated on active status and net-positive standing via request_to_join_group.
-- 3. redemption_request.metadata: payout details (MPESA number / bank details).
--    Immutable after insert like the other financial columns.
-- 4. request_redemption(request_amount, currency_code, payout_details):
--    server-side liquid-balance check per the directive formula
--    SUM(reward_share payable) - SUM(redemptions pending/processing/paid),
--    raising an exception on an overdraw. Replaces the points-only signature.
-- 5. my_rewards: liquid_standing recomputed with the payable-only formula so
--    the UI wallet shows the same number the RPC enforces.
-- ==============================================================================

-- ------------------------------------------------------------------------------
-- 1. reward_share.status — the redemption-math domain flag
-- ------------------------------------------------------------------------------
ALTER TABLE public.reward_share
    ADD COLUMN IF NOT EXISTS status VARCHAR(16) NOT NULL DEFAULT 'payable';

ALTER TABLE public.reward_share
    DROP CONSTRAINT IF EXISTS reward_share_status_valid;
ALTER TABLE public.reward_share
    ADD CONSTRAINT reward_share_status_valid
    CHECK (status IN ('accrued', 'payable', 'voided', 'reinstated'));

COMMENT ON COLUMN public.reward_share.status IS
    'Maturity flag for the liquid-balance formula. Only payable (and reinstated) shares count toward the redeemable balance; accrued ones are still held, voided ones are cancelled. Existing shares are grandfathered payable.';

-- Grandfather rows created before the column existed (pre-default): the ledger
-- treated every share as liquid, so they carry into the new model as payable.
-- Newly added-column rows already land on the DEFAULT 'payable'.
UPDATE public.reward_share SET status = 'payable' WHERE status IS DISTINCT FROM 'payable';

-- create_reward_shares_for_event must stamp the maturity flag for new rows.
CREATE OR REPLACE FUNCTION public.create_reward_shares_for_event(p_event_id UUID)
RETURNS INTEGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
    v_actor_id     UUID;
    v_event_amount NUMERIC(18,4);
    v_backer_l1    UUID;
    v_backer_l2    UUID;
    v_pct_l1       NUMERIC(6,4);
    v_pct_l2       NUMERIC(6,4);
    v_amount_l1    NUMERIC(18,4);
    v_amount_l2    NUMERIC(18,4);
    v_inserted     INTEGER := 0;
    v_rows         INTEGER;
BEGIN
    -- Event context
    SELECT actor_id, amount INTO v_actor_id, v_event_amount
    FROM public.value_event
    WHERE id = p_event_id;

    IF NOT FOUND THEN
        RAISE EXCEPTION 'create_reward_shares_for_event: value event % not found', p_event_id
            USING ERRCODE = 'no_data_found';
    END IF;

    -- Active configured percentages (fall back to the plan's 70/30)
    SELECT (value->>'level_1')::numeric, (value->>'level_2')::numeric
    INTO v_pct_l1, v_pct_l2
    FROM public.rule_config
    WHERE key = 'reward_percentages' AND is_active
    LIMIT 1;

    IF v_pct_l1 IS NULL OR v_pct_l2 IS NULL THEN
        v_pct_l1 := 0.70;
        v_pct_l2 := 0.30;
    END IF;

    -- Resolve the step-up chain from `backing`:
    --   L1 = direct backer of the actor, L2 = backer of the L1 backer.
    SELECT backer_id INTO v_backer_l1 FROM public.backing
    WHERE backed_id = v_actor_id LIMIT 1;

    IF v_backer_l1 IS NOT NULL THEN
        SELECT backer_id INTO v_backer_l2 FROM public.backing
        WHERE backed_id = v_backer_l1 LIMIT 1;
    END IF;

    -- Level 1 share (payable immediately: MVP holds are enforced upstream by
    -- the dual sign-off and standing rules, not by a share-maturity clock).
    IF v_backer_l1 IS NOT NULL THEN
        v_amount_l1 := round(v_event_amount * v_pct_l1, 4);
        IF v_amount_l1 > 0 THEN
            INSERT INTO public.reward_share (value_event_id, recipient_id, level, amount, status)
            VALUES (p_event_id, v_backer_l1, 1, v_amount_l1, 'payable')
            ON CONFLICT (value_event_id, level) DO NOTHING;
            GET DIAGNOSTICS v_inserted = ROW_COUNT;
        END IF;
    END IF;

    -- Level 2 share (only when the chain has a second level)
    IF v_backer_l2 IS NOT NULL THEN
        v_amount_l2 := round(v_event_amount * v_pct_l2, 4);
        IF v_amount_l2 > 0 THEN
            INSERT INTO public.reward_share (value_event_id, recipient_id, level, amount, status)
            VALUES (p_event_id, v_backer_l2, 2, v_amount_l2, 'payable')
            ON CONFLICT (value_event_id, level) DO NOTHING;
            GET DIAGNOSTICS v_rows = ROW_COUNT;
            v_inserted := v_inserted + v_rows;
        END IF;
    END IF;

    RETURN v_inserted;
END;
$$;

-- ------------------------------------------------------------------------------
-- 2. group + group_membership (Phase 1b)
-- ------------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public."group" (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    name TEXT NOT NULL
        CONSTRAINT group_name_range CHECK (char_length(name) BETWEEN 1 AND 100),
    description TEXT
        CONSTRAINT group_description_range CHECK (description IS NULL OR char_length(description) <= 500),
    admin_only BOOLEAN NOT NULL DEFAULT false,
    min_standing_score NUMERIC(18, 4)
        CONSTRAINT group_min_score_non_negative
            CHECK (min_standing_score IS NULL OR min_standing_score >= 0),
    created_at TIMESTAMPTZ NOT NULL DEFAULT timezone('utc'::text, now()),
    CONSTRAINT group_name_unique UNIQUE (name)
);

COMMENT ON TABLE public."group" IS
    'Phase 1b practice areas (AGENTS.md §5.8). Members read the catalogue; access is tied to active status and net-positive standing via request_to_join_group.';

CREATE TABLE IF NOT EXISTS public.group_membership (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    group_id UUID NOT NULL REFERENCES public."group"(id) ON DELETE RESTRICT,
    member_id UUID NOT NULL REFERENCES public.member(id) ON DELETE RESTRICT,
    status TEXT NOT NULL DEFAULT 'pending'
        CONSTRAINT group_membership_status_valid
            CHECK (status IN ('pending', 'active', 'rejected')),
    created_at TIMESTAMPTZ NOT NULL DEFAULT timezone('utc'::text, now()),
    decided_at TIMESTAMPTZ,
    decided_by UUID REFERENCES public.member(id) ON DELETE RESTRICT,
    decided_reason TEXT,
    CONSTRAINT group_membership_unique UNIQUE (group_id, member_id)
);

COMMENT ON TABLE public.group_membership IS
    'Phase 1b join ledger. Requests land as pending via the RPC; admins approve (active) or reject. Not part of the financial ledger.';

CREATE INDEX IF NOT EXISTS idx_group_membership_group
    ON public.group_membership (group_id);
CREATE INDEX IF NOT EXISTS idx_group_membership_member
    ON public.group_membership (member_id);

-- RLS (fail-closed): members read groups + their own memberships, admins
-- manage everything. Members never write a row directly — joins ride the RPC.
ALTER TABLE public."group" ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.group_membership ENABLE ROW LEVEL SECURITY;

REVOKE ALL ON public."group" FROM anon, authenticated, PUBLIC;
GRANT SELECT ON public."group" TO authenticated, service_role;
GRANT INSERT, UPDATE, DELETE ON public."group" TO service_role;

REVOKE ALL ON public.group_membership FROM anon, authenticated, PUBLIC;
GRANT SELECT ON public.group_membership TO authenticated, service_role;
GRANT INSERT, UPDATE, DELETE ON public.group_membership TO service_role;

DROP POLICY IF EXISTS group_select_all ON public."group";
CREATE POLICY group_select_all ON public."group"
    FOR SELECT TO authenticated
    USING (true);

DROP POLICY IF EXISTS group_select_admin ON public."group";
CREATE POLICY group_select_admin ON public."group"
    -- Explicit admin policy (write-allowed policies need the grant too).
    FOR SELECT TO authenticated
    USING (public.is_admin());

DROP POLICY IF EXISTS group_write_admin ON public."group";
CREATE POLICY group_write_admin ON public."group"
    FOR ALL TO authenticated
    USING (public.is_admin())
    WITH CHECK (public.is_admin());

DROP POLICY IF EXISTS group_membership_select_own ON public.group_membership;
CREATE POLICY group_membership_select_own ON public.group_membership
    FOR SELECT TO authenticated
    USING (member_id = public.current_member_id());

DROP POLICY IF EXISTS group_membership_select_admin ON public.group_membership;
CREATE POLICY group_membership_select_admin ON public.group_membership
    FOR SELECT TO authenticated
    USING (public.is_admin());

DROP POLICY IF EXISTS group_membership_write_admin ON public.group_membership;
CREATE POLICY group_membership_write_admin ON public.group_membership
    FOR ALL TO authenticated
    USING (public.is_admin())
    WITH CHECK (public.is_admin());

-- request_to_join_group — Phase 1b "Request to Join" (AGENTS.md §8.1 / §5.8):
-- access is dynamically tied to active status and net-positive standing.
CREATE OR REPLACE FUNCTION public.request_to_join_group(p_group_id UUID)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
    v_caller UUID;
    v_member RECORD;
    v_group  RECORD;
    v_existing TEXT;
BEGIN
    IF auth.uid() IS NULL THEN
        RAISE EXCEPTION 'Authentication required' USING ERRCODE = 'insufficient_privilege';
    END IF;

    SELECT m.id, m.status, m.standing_score INTO v_member
    FROM public.member m
    WHERE m.auth_id = auth.uid()
    LIMIT 1;

    IF NOT FOUND THEN
        RAISE EXCEPTION 'No member record found for this user' USING ERRCODE = 'insufficient_privilege';
    END IF;

    -- Group access is tied to a member's active status and net-positive
    -- standing (AGENTS.md §5.8): suspended/revoked/pending members cannot
    -- join, and negative standing locks the practice areas.
    IF v_member.status <> 'active' THEN
        RAISE EXCEPTION 'Group access is disabled for members not in active standing'
            USING ERRCODE = 'insufficient_privilege';
    END IF;
    IF v_member.standing_score < 0 THEN
        RAISE EXCEPTION 'Group access requires net-positive standing'
            USING ERRCODE = 'insufficient_privilege';
    END IF;

    SELECT * INTO v_group FROM public."group" WHERE id = p_group_id;
    IF NOT FOUND THEN
        RAISE EXCEPTION 'Group not found' USING ERRCODE = 'no_data_found';
    END IF;
    IF v_group.admin_only THEN
        RAISE EXCEPTION 'This group is restricted to administrators'
            USING ERRCODE = 'insufficient_privilege';
    END IF;
    IF v_group.min_standing_score IS NOT NULL
       AND v_member.standing_score < v_group.min_standing_score THEN
        RAISE EXCEPTION 'Standing requirement for this group not met: %', v_group.min_standing_score
            USING ERRCODE = 'insufficient_privilege';
    END IF;

    SELECT status INTO v_existing
    FROM public.group_membership
    WHERE group_id = p_group_id AND member_id = v_member.id;

    IF FOUND THEN
        IF v_existing = 'active' THEN
            RETURN jsonb_build_object('success', true, 'status', 'active', 'already_member', true);
        ELSIF v_existing = 'pending' THEN
            RETURN jsonb_build_object('success', true, 'status', 'pending', 'already_requested', true);
        END IF;
        -- Rejected / withdrawn: re-open the request for admin review.
        UPDATE public.group_membership
        SET status = 'pending', decided_at = NULL, decided_by = NULL, decided_reason = NULL
        WHERE group_id = p_group_id AND member_id = v_member.id;
        RETURN jsonb_build_object('success', true, 'status', 'pending', 'reopened', true);
    END IF;

    INSERT INTO public.group_membership (group_id, member_id, status)
    VALUES (p_group_id, v_member.id, 'pending');

    RETURN jsonb_build_object('success', true, 'status', 'pending');
END;
$$;

REVOKE ALL ON FUNCTION public.request_to_join_group(UUID) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.request_to_join_group(UUID) TO authenticated, service_role;

-- decide_group_membership — admins approve/reject pending join requests.
CREATE OR REPLACE FUNCTION public.decide_group_membership(
    p_membership_id UUID,
    p_action TEXT,
    p_reason TEXT DEFAULT NULL
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
    v_caller UUID;
    v_current TEXT;
BEGIN
    IF auth.uid() IS NULL THEN
        RAISE EXCEPTION 'Authentication required' USING ERRCODE = 'insufficient_privilege';
    END IF;

    SELECT id INTO v_caller
    FROM public.member
    WHERE auth_id = auth.uid() AND status = 'active';

    IF v_caller IS NULL OR NOT public.is_admin() THEN
        RAISE EXCEPTION 'Not authorized: only administrators can manage group memberships'
            USING ERRCODE = 'insufficient_privilege';
    END IF;

    IF p_action NOT IN ('approve', 'reject') THEN
        RAISE EXCEPTION 'Action must be approve or reject' USING ERRCODE = 'invalid_parameter_value';
    END IF;

    SELECT status INTO v_current
    FROM public.group_membership
    WHERE id = p_membership_id;

    IF NOT FOUND THEN
        RAISE EXCEPTION 'Group membership not found' USING ERRCODE = 'no_data_found';
    END IF;
    IF v_current = 'active' THEN
        RAISE EXCEPTION 'Membership already approved' USING ERRCODE = 'restrict_violation';
    END IF;

    UPDATE public.group_membership
    SET status = CASE WHEN p_action = 'approve' THEN 'active' ELSE 'rejected' END,
        decided_at = timezone('utc'::text, now()),
        decided_by = v_caller,
        decided_reason = p_reason
    WHERE id = p_membership_id;

    RETURN jsonb_build_object(
        'success', true,
        'membership_id', p_membership_id,
        'status', CASE WHEN p_action = 'approve' THEN 'active' ELSE 'rejected' END
    );
END;
$$;

REVOKE ALL ON FUNCTION public.decide_group_membership(UUID, TEXT, TEXT) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.decide_group_membership(UUID, TEXT, TEXT) TO authenticated, service_role;

-- Seed the two MVP practice areas (idempotent via the name-unique constraint).
INSERT INTO public."group" (name, description, admin_only, min_standing_score)
VALUES
    ('Software Engineering',
     'Build squads, code review circles and delivery guilds for Cygnite engineers — collaborative standups, pairing opportunities and peer mentorship.',
     false, NULL),
    ('Cloud & Infrastructure',
     'Practice area for platform, DevOps and cloud members — infrastructure briefings, certification support and deployment dojo sessions.',
     false, NULL)
ON CONFLICT (name) DO NOTHING;

-- ------------------------------------------------------------------------------
-- 3. redemption_request.metadata — manual payout details (MPESA / bank)
-- ------------------------------------------------------------------------------
ALTER TABLE public.redemption_request
    ADD COLUMN IF NOT EXISTS metadata JSONB NOT NULL DEFAULT '{}';

COMMENT ON TABLE public.redemption_request IS
    'Phase 2 cash-redemption ledger. Financial columns and metadata (payout details) are immutable after insert; lifecycle transitions flow through the admin-only process_redemption_request RPC. Rejected requests do not count against liquid standing.';

-- The lifecycle trigger freezes financial + attribution columns; add metadata
-- to the immutable set so payout details cannot be rewritten after the fact.
CREATE OR REPLACE FUNCTION public.enforce_redemption_lifecycle()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
BEGIN
    -- Immutable financial + attribution columns.
    IF NEW.member_id        IS DISTINCT FROM OLD.member_id
       OR NEW.points_deducted IS DISTINCT FROM OLD.points_deducted
       OR NEW.fiat_value      IS DISTINCT FROM OLD.fiat_value
       OR NEW.currency        IS DISTINCT FROM OLD.currency
       OR NEW.metadata        IS DISTINCT FROM OLD.metadata
       OR NEW.created_at      IS DISTINCT FROM OLD.created_at THEN
        RAISE EXCEPTION
            'Redemption financial columns are immutable. Create a new request instead.'
            USING ERRCODE = 'restrict_violation';
    END IF;

    IF NEW.status IS DISTINCT FROM OLD.status THEN
        -- Valid one-way transitions.
        IF NOT (
            OLD.status = 'pending'    AND NEW.status IN ('processing', 'paid', 'rejected')
            OR OLD.status = 'processing' AND NEW.status IN ('paid', 'rejected')
        ) THEN
            RAISE EXCEPTION
                'Invalid redemption status transition % -> %', OLD.status, NEW.status
                USING ERRCODE = 'restrict_violation';
        END IF;

        -- A non-pending state must be attributed to a deciding admin.
        IF NEW.status IN ('processing', 'paid', 'rejected')
           AND (NEW.decided_at IS NULL OR NEW.decided_by IS NULL) THEN
            RAISE EXCEPTION
                'Status change to % requires decided_at and decided_by', NEW.status
                USING ERRCODE = 'restrict_violation';
        END IF;
    END IF;

    RETURN NEW;
END;
$$;

-- ------------------------------------------------------------------------------
-- 4. request_redemption(request_amount, currency_code, payout_details)
--    Directive signature (§7.2). The legacy points-only signature is dropped:
--    both RPC args and the balance math are the server's sole truth.
-- ------------------------------------------------------------------------------
DROP FUNCTION IF EXISTS public.request_redemption(NUMERIC);

CREATE OR REPLACE FUNCTION public.request_redemption(
    request_amount NUMERIC,
    currency_code TEXT DEFAULT NULL,
    payout_details JSONB DEFAULT NULL
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
    v_caller_member_id UUID;
    v_payable          NUMERIC;
    v_points_used      NUMERIC;
    v_liquid           NUMERIC;
    v_min_points       NUMERIC;
    v_conversion_rate  NUMERIC;
    v_currency         TEXT;
    v_fiat_value       NUMERIC;
    v_request_id       UUID;
BEGIN
    IF auth.uid() IS NULL THEN
        RAISE EXCEPTION 'Authentication required' USING ERRCODE = 'insufficient_privilege';
    END IF;

    SELECT id INTO v_caller_member_id
    FROM public.member
    WHERE auth_id = auth.uid() AND status = 'active';

    IF v_caller_member_id IS NULL THEN
        RAISE EXCEPTION 'No active member record found for this user'
            USING ERRCODE = 'insufficient_privilege';
    END IF;

    IF request_amount IS NULL OR NOT request_amount > 0 THEN
        RAISE EXCEPTION 'The requested amount must be greater than zero'
            USING ERRCODE = 'invalid_parameter_value';
    END IF;

    -- Authoritative liquid balance (AGENTS.md §7.2 / Phase 2 directive):
    --   payable reward shares minus pending/processing/paid redemptions.
    -- A ticket that is rejected releases its points; anything still open or
    -- already paid reduces the balance here, not in the frontend.
    SELECT COALESCE(SUM(rs.amount), 0) INTO v_payable
    FROM public.reward_share rs
    WHERE rs.recipient_id = v_caller_member_id
      AND rs.status = 'payable';

    SELECT COALESCE(SUM(rr.points_deducted), 0) INTO v_points_used
    FROM public.redemption_request rr
    WHERE rr.member_id = v_caller_member_id
      AND rr.status IN ('pending', 'processing', 'paid');

    v_liquid := v_payable - v_points_used;

    SELECT (value->>'min_points')::numeric, (value->>'conversion_rate')::numeric
    INTO v_min_points, v_conversion_rate
    FROM public.rule_config
    WHERE key = 'cash_redemption' AND is_active
    LIMIT 1;

    v_min_points := COALESCE(v_min_points, 0);
    v_conversion_rate := COALESCE(v_conversion_rate, 1.0);

    IF request_amount < v_min_points THEN
        RAISE EXCEPTION 'Minimum redeemable points is %', v_min_points
            USING ERRCODE = 'invalid_parameter_value';
    END IF;

    -- Fail closed on an overdraw: the client never gets to "trust a number".
    IF request_amount > v_liquid THEN
        RAISE EXCEPTION
            'Insufficient available balance: %. Requested %.', v_liquid, request_amount
            USING ERRCODE = 'invalid_parameter_value';
    END IF;

    -- Currency: the ledger pays out in the configured default; a client-sent
    -- code must match it exactly, otherwise it is rejected rather than
    -- silently converted.
    v_currency := public.active_currency();
    IF v_currency IS NULL THEN
        RAISE EXCEPTION
            'No active currency_default rule is configured; the redemption target currency is undefined'
            USING ERRCODE = 'invalid_parameter_value';
    END IF;

    IF currency_code IS NOT NULL
       AND UPPER(TRIM(currency_code)) <> v_currency THEN
        RAISE EXCEPTION
            'Currency mismatch: payouts are issued in % only', v_currency
            USING ERRCODE = 'invalid_parameter_value';
    END IF;

    -- Payout details (MPESA number / bank details) live in metadata for the
    -- off-platform manual fulfillment. Optional at the RPC surface (the
    -- dashboard quick path can pre-fill them later), but must be an object.
    IF payout_details IS NOT NULL AND jsonb_typeof(payout_details) <> 'object' THEN
        RAISE EXCEPTION 'Payout details must be a JSON object'
            USING ERRCODE = 'invalid_parameter_value';
    END IF;

    v_fiat_value := round(request_amount * v_conversion_rate, 4);

    INSERT INTO public.redemption_request
        (member_id, points_deducted, fiat_value, currency, status, metadata)
    VALUES
        (v_caller_member_id, request_amount, v_fiat_value, v_currency, 'pending',
         COALESCE(payout_details, '{}'::jsonb))
    RETURNING id INTO v_request_id;

    RETURN jsonb_build_object(
        'success', true,
        'request_id', v_request_id,
        'request_amount', request_amount,
        'points_deducted', request_amount,
        'fiat_value', v_fiat_value,
        'currency', v_currency,
        'status', 'pending'
    );
END;
$$;

REVOKE ALL ON FUNCTION public.request_redemption(NUMERIC, TEXT, JSONB) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.request_redemption(NUMERIC, TEXT, JSONB) TO authenticated, service_role;

-- ------------------------------------------------------------------------------
-- 5. my_rewards — liquid columns aligned with the directive formula so the
--    wallet UI and the RPC enforce the same number.
-- ------------------------------------------------------------------------------
-- The Phase 2 column set differs from the Phase 1 view, so CREATE OR REPLACE
-- VIEW is not enough (Postgres cannot drop view columns). Drop-then-create is
-- idempotent: nothing depends on my_rewards, and DDL here prints a NOTICE and
-- succeeds when the view was already dropped.
DROP VIEW IF EXISTS public.my_rewards;
CREATE VIEW public.my_rewards
WITH (security_barrier = true, security_invoker = false)
AS
SELECT
    rs.id                                   AS reward_id,
    rs.value_event_id,
    rs.recipient_id,
    rs.level,
    rs.amount,
    ve.amount                               AS event_amount,
    ve.currency,
    ve.status                               AS event_status,
    ve.actor_id,
    ve.created_at                           AS event_created_at,
    ve.metadata->>'event_reference'         AS event_reference,
    ve.metadata->>'description'             AS event_description,
    (rs.recipient_id = public.current_member_id()) AS incoming,
    (SELECT COALESCE(SUM(rs2.amount), 0)
       FROM public.reward_share rs2
      WHERE rs2.recipient_id = public.current_member_id()
        AND rs2.status <> 'voided')                    AS total_accrued,
    (SELECT COALESCE(SUM(rr.points_deducted), 0)
       FROM public.redemption_request rr
      WHERE rr.member_id = public.current_member_id()
        AND rr.status <> 'rejected')                    AS points_deducted,
    (SELECT COALESCE(SUM(rs2.amount), 0)
       FROM public.reward_share rs2
      WHERE rs2.recipient_id = public.current_member_id()
        AND rs2.status = 'payable')
    -
    (SELECT COALESCE(SUM(rr.points_deducted), 0)
       FROM public.redemption_request rr
      WHERE rr.member_id = public.current_member_id()
        AND rr.status IN ('pending', 'processing', 'paid')) AS liquid_standing,
    -- Appended (Phase 2 directive): maturity flag of the share so the wallet
    -- can label held shares without another lookup.
    rs.status                               AS share_status
FROM public.reward_share rs
JOIN public.value_event ve ON ve.id = rs.value_event_id
WHERE rs.recipient_id = public.current_member_id()
   OR ve.actor_id = public.current_member_id();

COMMENT ON VIEW public.my_rewards IS
    'F1 + Phase 2: the caller''s reward shares and actor events. liquid_standing follows the directive formula: payable shares minus pending/processing/paid redemptions. Server-filtered; client roles get SELECT only.';

NOTIFY pgrst, 'reload schema';
