-- ==============================================================================
-- PHASE 2 — CASH REDEMPTION + RULE EXPANSION (PLAN: cash-redemption model)
--
-- 1. rule_config key domain: + score_decay, cash_redemption; admin-only
--    upsert RPC (update_rule_config) so the Settings form persists changes
--    without ever granting writes on rule_config to client roles.
-- 2. redemption_request: Phase 2 redemption ledger. Financial columns are
--    immutable after insert; status moves pending -> processing -> paid/rejected
--    through an admin-only RPC. Client writes are revoked entirely.
-- 3. my_rewards: liquid standing columns (total_accrued - points_deducted),
--    with rejected redemptions excluded from the deduction.
-- 4. get_network(): the caller's backing subtree (depth <= 2) for partners,
--    the global backing tree for admins — powers /network-graph.
-- 5. get_value_event_detail(): RPC-first read-only detail view with explicit
--    visibility rules (admin / actor / recipient / designated approver only).
-- 6. vouch_for_skill(): appends a 'skill_vouched' activity signal that
--    demonstrates (and, per the decay rule, defers) score decay.
--
-- Append-only discipline is preserved everywhere: no financial row is ever
-- UPDATEd except the lifecycle status on redemption_request, and no DELETE
-- path exists.
-- ==============================================================================

-- ------------------------------------------------------------------------------
-- 1. rule_config: widen key domain, seed the Phase 2 rules
-- ------------------------------------------------------------------------------
ALTER TABLE public.rule_config
    DROP CONSTRAINT IF EXISTS rule_config_key_valid;

ALTER TABLE public.rule_config
    ADD CONSTRAINT rule_config_key_valid
    CHECK (key IN ('reward_percentages', 'currency_default', 'score_decay', 'cash_redemption'));

INSERT INTO public.rule_config (key, value, is_active)
VALUES
    ('score_decay', '{"decay_percent": 0.05, "period_days": 30, "vouch_grace_days": 14}'::jsonb, true),
    ('cash_redemption', '{"conversion_rate": 1.0, "min_points": 500}'::jsonb, true)
ON CONFLICT DO NOTHING;

-- ------------------------------------------------------------------------------
-- 1b. update_rule_config — admin-only upsert of a live rule version.
--     Same authorization discipline as activate_member: authorization BEFORE
--     any structural detail is revealed.
-- ------------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.update_rule_config(p_key TEXT, p_value JSONB)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
    v_caller_member_id UUID;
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

    IF p_key NOT IN ('reward_percentages', 'currency_default', 'score_decay', 'cash_redemption') THEN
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

-- ------------------------------------------------------------------------------
-- 2. redemption_request — the Phase 2 redemption ledger
-- ------------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.redemption_request (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    member_id UUID NOT NULL REFERENCES public.member(id) ON DELETE RESTRICT,
    points_deducted NUMERIC(18,4) NOT NULL
        CONSTRAINT redemption_points_positive CHECK (points_deducted > 0),
    fiat_value NUMERIC(18,4) NOT NULL
        CONSTRAINT redemption_fiat_non_negative CHECK (fiat_value >= 0),
    currency TEXT NOT NULL
        CONSTRAINT redemption_currency_format CHECK (currency ~ '^[A-Z0-9]{3,10}$'),
    status TEXT NOT NULL DEFAULT 'pending'
        CONSTRAINT redemption_status_valid
        CHECK (status IN ('pending', 'processing', 'paid', 'rejected')),
    created_at TIMESTAMPTZ NOT NULL DEFAULT timezone('utc'::text, now()),
    decided_at TIMESTAMPTZ,
    decided_by UUID REFERENCES public.member(id) ON DELETE RESTRICT,
    decided_reason TEXT
);

COMMENT ON TABLE public.redemption_request IS
    'Phase 2 cash-redemption ledger. Financial columns are immutable after insert; lifecycle transitions flow through the admin-only process_redemption_request RPC. Rejected requests do not count against liquid standing.';

CREATE INDEX IF NOT EXISTS idx_redemption_member
    ON public.redemption_request (member_id);
CREATE INDEX IF NOT EXISTS idx_redemption_status
    ON public.redemption_request (status);

ALTER TABLE public.redemption_request ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.redemption_request FROM anon, authenticated, PUBLIC;
GRANT SELECT ON public.redemption_request TO authenticated, service_role;
GRANT INSERT, UPDATE ON public.redemption_request TO service_role;

-- A member sees their own requests; admins see all.
DROP POLICY IF EXISTS redemption_select_own ON public.redemption_request;
CREATE POLICY redemption_select_own ON public.redemption_request
    FOR SELECT TO authenticated
    USING (member_id = public.current_member_id());

DROP POLICY IF EXISTS redemption_select_admin ON public.redemption_request;
CREATE POLICY redemption_select_admin ON public.redemption_request
    FOR SELECT TO authenticated
    USING (public.is_admin());

-- Append-only discipline for the financial columns + lifecycle guard:
-- only status / decided_* may move, and only along a one-way transition
-- graph. This applies to service_role writes and DEFINER RPCs alike.
CREATE OR REPLACE FUNCTION public.enforce_redemption_lifecycle()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
BEGIN
    -- Immutable financial + attribution columns.
    IF NEW.member_id     IS DISTINCT FROM OLD.member_id
       OR NEW.points_deducted IS DISTINCT FROM OLD.points_deducted
       OR NEW.fiat_value     IS DISTINCT FROM OLD.fiat_value
       OR NEW.currency       IS DISTINCT FROM OLD.currency
       OR NEW.created_at     IS DISTINCT FROM OLD.created_at THEN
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

DROP TRIGGER IF EXISTS trg_redemption_lifecycle ON public.redemption_request;
CREATE TRIGGER trg_redemption_lifecycle
    BEFORE UPDATE ON public.redemption_request
    FOR EACH ROW EXECUTE FUNCTION public.enforce_redemption_lifecycle();

-- No DELETE path on redemptions, ever.
DROP TRIGGER IF EXISTS trg_redemption_no_delete ON public.redemption_request;
CREATE TRIGGER trg_redemption_no_delete
    BEFORE DELETE ON public.redemption_request
    FOR EACH ROW
    EXECUTE FUNCTION public.enforce_append_only();

-- ------------------------------------------------------------------------------
-- 2b. request_redemption — partner-side payout request (RPC-first).
--     Validates the requested points against liquid standing
--     (accrued reward shares minus unrejected redemptions) and prices the
--     payout with the cash_redemption conversion rule and the active currency.
-- ------------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.request_redemption(p_points_deducted NUMERIC)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
    v_caller_member_id UUID;
    v_total_accrued    NUMERIC;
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

    IF p_points_deducted IS NULL OR NOT p_points_deducted > 0 THEN
        RAISE EXCEPTION 'Points to redeem must be greater than zero'
            USING ERRCODE = 'invalid_parameter_value';
    END IF;

    -- Liquid standing mirrors the my_rewards view: accrued shares minus
    -- unrejected redemptions.
    SELECT COALESCE(SUM(amount), 0) INTO v_total_accrued
    FROM public.reward_share
    WHERE recipient_id = v_caller_member_id;

    SELECT COALESCE(SUM(points_deducted), 0) INTO v_points_used
    FROM public.redemption_request
    WHERE member_id = v_caller_member_id AND status <> 'rejected';

    v_liquid := v_total_accrued - v_points_used;

    SELECT (value->>'min_points')::numeric, (value->>'conversion_rate')::numeric
    INTO v_min_points, v_conversion_rate
    FROM public.rule_config
    WHERE key = 'cash_redemption' AND is_active
    LIMIT 1;

    v_min_points := COALESCE(v_min_points, 0);
    v_conversion_rate := COALESCE(v_conversion_rate, 1.0);

    IF p_points_deducted < v_min_points THEN
        RAISE EXCEPTION 'Minimum redeemable points is %', v_min_points
            USING ERRCODE = 'invalid_parameter_value';
    END IF;

    IF p_points_deducted > v_liquid THEN
        RAISE EXCEPTION
            'Insufficient liquid standing: %. Requested %.',
            v_liquid, p_points_deducted
            USING ERRCODE = 'invalid_parameter_value';
    END IF;

    v_currency := public.active_currency();
    IF v_currency IS NULL THEN
        RAISE EXCEPTION
            'No active currency_default rule is configured; the redemption target currency is undefined'
            USING ERRCODE = 'invalid_parameter_value';
    END IF;

    v_fiat_value := round(p_points_deducted * v_conversion_rate, 4);

    INSERT INTO public.redemption_request
        (member_id, points_deducted, fiat_value, currency, status)
    VALUES
        (v_caller_member_id, p_points_deducted, v_fiat_value, v_currency, 'pending')
    RETURNING id INTO v_request_id;

    RETURN jsonb_build_object(
        'success', true,
        'request_id', v_request_id,
        'points_deducted', p_points_deducted,
        'fiat_value', v_fiat_value,
        'currency', v_currency,
        'status', 'pending'
    );
END;
$$;

REVOKE ALL ON FUNCTION public.request_redemption(NUMERIC) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.request_redemption(NUMERIC) TO authenticated, service_role;

-- ------------------------------------------------------------------------------
-- 2c. process_redemption_request — admin-only lifecycle driver.
-- ------------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.process_redemption_request(
    p_request_id UUID,
    p_status TEXT,
    p_reason TEXT DEFAULT NULL
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
    v_caller_member_id UUID;
    v_current_status   TEXT;
    v_member_id        UUID;
BEGIN
    IF auth.uid() IS NULL THEN
        RAISE EXCEPTION 'Authentication required' USING ERRCODE = 'insufficient_privilege';
    END IF;

    SELECT id INTO v_caller_member_id
    FROM public.member
    WHERE auth_id = auth.uid() AND status = 'active';

    IF v_caller_member_id IS NULL OR NOT public.is_admin() THEN
        RAISE EXCEPTION
            'Not authorized: only administrators can process redemption requests'
            USING ERRCODE = 'insufficient_privilege';
    END IF;

    IF p_status NOT IN ('processing', 'paid', 'rejected') THEN
        RAISE EXCEPTION 'Target status must be processing, paid, or rejected'
            USING ERRCODE = 'invalid_parameter_value';
    END IF;

    SELECT status, member_id INTO v_current_status, v_member_id
    FROM public.redemption_request
    WHERE id = p_request_id;

    IF NOT FOUND THEN
        RAISE EXCEPTION 'Redemption request not found' USING ERRCODE = 'no_data_found';
    END IF;

    IF (v_current_status = 'processing' AND p_status = 'processing')
       OR v_current_status IN ('paid', 'rejected') THEN
        RAISE EXCEPTION 'Request % is already in terminal state %', p_request_id, v_current_status
            USING ERRCODE = 'restrict_violation';
    END IF;

    UPDATE public.redemption_request
    SET status = p_status,
        decided_at = timezone('utc'::text, now()),
        decided_by = v_caller_member_id,
        decided_reason = p_reason
    WHERE id = p_request_id;

    RETURN jsonb_build_object(
        'success', true,
        'request_id', p_request_id,
        'status', p_status,
        'decided_by', v_caller_member_id
    );
END;
$$;

REVOKE ALL ON FUNCTION public.process_redemption_request(UUID, TEXT, TEXT)
    FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.process_redemption_request(UUID, TEXT, TEXT)
    TO authenticated, service_role;

-- ------------------------------------------------------------------------------
-- 3. my_rewards: liquid standing columns (Phase 2).
--    Re-emitted with three per-member aggregates; everything else is
--    byte-identical to migration 20261013000004.
-- ------------------------------------------------------------------------------
CREATE OR REPLACE VIEW public.my_rewards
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
      WHERE rs2.recipient_id = public.current_member_id()) AS total_accrued,
    (SELECT COALESCE(SUM(rr.points_deducted), 0)
       FROM public.redemption_request rr
      WHERE rr.member_id = public.current_member_id()
        AND rr.status <> 'rejected')                    AS points_deducted,
    (SELECT COALESCE(SUM(rs2.amount), 0)
       FROM public.reward_share rs2
      WHERE rs2.recipient_id = public.current_member_id())
    -
    (SELECT COALESCE(SUM(rr.points_deducted), 0)
       FROM public.redemption_request rr
      WHERE rr.member_id = public.current_member_id()
        AND rr.status <> 'rejected')                    AS liquid_standing
FROM public.reward_share rs
JOIN public.value_event ve ON ve.id = rs.value_event_id
WHERE rs.recipient_id = public.current_member_id()
   OR ve.actor_id = public.current_member_id();

COMMENT ON VIEW public.my_rewards IS
    'F1 + Phase 2: the caller''s reward shares and actor events, plus liquid standing (total_accrued - points_deducted; rejected redemptions excluded). Server-filtered; client roles get SELECT only.';

REVOKE ALL ON public.my_rewards FROM PUBLIC, anon, authenticated;
GRANT SELECT ON public.my_rewards TO authenticated;

-- ------------------------------------------------------------------------------
-- 4. get_network — the caller's backing subtree (depth <= 2), or the whole
--    global backing tree for admins. Powers /network-graph and stats.
--    Rows: one per member with its direct backer (inviter) link and depth.
-- ------------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.get_network()
RETURNS JSONB
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
    v_caller UUID;
BEGIN
    IF auth.uid() IS NULL THEN
        RAISE EXCEPTION 'Authentication required' USING ERRCODE = 'insufficient_privilege';
    END IF;

    v_caller := public.current_member_id();
    IF v_caller IS NULL THEN
        RAISE EXCEPTION 'No member record found for this user'
            USING ERRCODE = 'insufficient_privilege';
    END IF;

    IF public.is_admin() THEN
        -- Global network: every backing root (a backer nobody backs) and its
        -- full subtree, depth measured from the roots.
        RETURN (
            WITH RECURSIVE roots AS (
                SELECT DISTINCT b.backer_id AS node_id
                FROM public.backing b
                WHERE NOT EXISTS (
                    SELECT 1 FROM public.backing b2 WHERE b2.backed_id = b.backer_id
                )
            ),
            tree AS (
                SELECT node_id, 0::int AS depth FROM roots
                UNION ALL
                SELECT b.backed_id, t.depth + 1
                FROM tree t
                JOIN public.backing b ON b.backer_id = t.node_id
            ),
            final AS (
                SELECT node_id, depth FROM tree
                UNION
                SELECT v_caller, 0::int
            )
            SELECT COALESCE(jsonb_agg(jsonb_build_object(
                'member_id', m.id,
                'full_name', m.metadata->>'full_name',
                'email', m.metadata->>'email',
                'standing_score', m.standing_score,
                'status', m.status,
                'backer_id', l.backer_id,
                'depth', f.depth
            ) ORDER BY f.depth, m.created_at), '[]'::jsonb)
            FROM (
                SELECT DISTINCT ON (f.node_id) f.node_id, f.depth
                FROM final f
            ) f
            JOIN public.member m ON m.id = f.node_id
            LEFT JOIN public.backing l ON l.backed_id = m.id
        );
    END IF;

    -- Partner scope: the caller plus two levels of downstream invitees,
    -- depth measured from the caller.
    RETURN (
        WITH RECURSIVE tree AS (
            SELECT v_caller AS node_id, 0::int AS depth
            UNION ALL
            SELECT b.backed_id, t.depth + 1
            FROM tree t
            JOIN public.backing b ON b.backer_id = t.node_id
            WHERE t.depth < 2
        )
        SELECT COALESCE(jsonb_agg(jsonb_build_object(
            'member_id', m.id,
            'full_name', m.metadata->>'full_name',
            'email', m.metadata->>'email',
            'standing_score', m.standing_score,
            'status', m.status,
            'backer_id', l.backer_id,
            'depth', f.depth
        ) ORDER BY f.depth, m.created_at), '[]'::jsonb)
        FROM tree f
        JOIN public.member m ON m.id = f.node_id
        LEFT JOIN public.backing l ON l.backed_id = m.id
    );
END;
$$;

-- ------------------------------------------------------------------------------
-- 5. get_value_event_detail — read-only view of one event with visibility
--    rules: admins see ALL events; others must be the actor, a designated
--    approver, or a reward recipient (their L1/L2 downstream chain).
-- ------------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.get_value_event_detail(p_event_id UUID)
RETURNS JSONB
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
    v_caller       UUID;
    v_event        public.value_event%ROWTYPE;
    v_authorized   BOOLEAN;
    v_actor_name   TEXT;
    v_a1_name      TEXT;
    v_a2_name      TEXT;
BEGIN
    IF auth.uid() IS NULL THEN
        RAISE EXCEPTION 'Authentication required' USING ERRCODE = 'insufficient_privilege';
    END IF;

    v_caller := public.current_member_id();
    IF v_caller IS NULL THEN
        RAISE EXCEPTION 'No member record found for this user'
            USING ERRCODE = 'insufficient_privilege';
    END IF;

    SELECT * INTO v_event FROM public.value_event WHERE id = p_event_id;
    IF NOT FOUND THEN
        RAISE EXCEPTION 'Value event not found: %', p_event_id USING ERRCODE = 'no_data_found';
    END IF;

    SELECT public.is_admin() INTO v_authorized;

    IF NOT v_authorized THEN
        v_authorized :=
            v_event.actor_id = v_caller
            OR v_event.approver_1_id = v_caller
            OR v_event.approver_2_id = v_caller
            OR EXISTS (
                SELECT 1 FROM public.reward_share rs
                WHERE rs.value_event_id = p_event_id
                  AND rs.recipient_id = v_caller
            );
    END IF;

    IF NOT v_authorized THEN
        RAISE EXCEPTION
            'Not authorized: this event is not visible to your network position'
            USING ERRCODE = 'insufficient_privilege';
    END IF;

    SELECT m.metadata->>'full_name' INTO v_actor_name FROM public.member m WHERE m.id = v_event.actor_id;
    SELECT m.metadata->>'full_name' INTO v_a1_name FROM public.member m WHERE m.id = v_event.approver_1_id;
    SELECT m.metadata->>'full_name' INTO v_a2_name FROM public.member m WHERE m.id = v_event.approver_2_id;

    IF v_a1_name IS NULL THEN
        SELECT m.metadata->>'full_name' INTO v_a1_name
        FROM public.value_event_approval vea
        JOIN public.member m ON m.id = vea.approver_id
        WHERE vea.value_event_id = p_event_id AND vea.approval_slot = 'approver_1_id'
        LIMIT 1;
    END IF;

    IF v_a2_name IS NULL THEN
        SELECT m.metadata->>'full_name' INTO v_a2_name
        FROM public.value_event_approval vea
        JOIN public.member m ON m.id = vea.approver_id
        WHERE vea.value_event_id = p_event_id AND vea.approval_slot = 'approver_2_id'
        LIMIT 1;
    END IF;

    RETURN jsonb_build_object(
        'event', to_jsonb(v_event),
        'actor_name', v_actor_name,
        'approver_1_name', v_a1_name,
        'approver_2_name', v_a2_name,
        'approvals', (
            SELECT COALESCE(jsonb_agg(jsonb_build_object(
                'id', vea.id,
                'approver_id', vea.approver_id,
                'approver_name', m.metadata->>'full_name',
                'approval_slot', vea.approval_slot,
                'approval_type', vea.approval_type,
                'created_at', vea.created_at
            ) ORDER BY vea.created_at), '[]'::jsonb)
            FROM public.value_event_approval vea
            JOIN public.member m ON m.id = vea.approver_id
            WHERE vea.value_event_id = p_event_id
        ),
        'shares', (
            SELECT COALESCE(jsonb_agg(jsonb_build_object(
                'reward_id', rs.id,
                'recipient_id', rs.recipient_id,
                'recipient_name', m.metadata->>'full_name',
                'level', rs.level,
                'amount', rs.amount
            )), '[]'::jsonb)
            FROM public.reward_share rs
            JOIN public.member m ON m.id = rs.recipient_id
            WHERE rs.value_event_id = p_event_id
        )
    );
END;
$$;

REVOKE ALL ON FUNCTION public.get_value_event_detail(UUID) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.get_value_event_detail(UUID) TO authenticated, service_role;

-- ------------------------------------------------------------------------------
-- 6. vouch_for_skill — append the activity signal that demonstrates active
--    peer trust (and, per the score_decay rule's vouch_grace_days, defers
--    decay). Idempotent per (member, signal).
-- ------------------------------------------------------------------------------
ALTER TABLE public.identity_signal
    DROP CONSTRAINT IF EXISTS identity_signal_type_valid;

ALTER TABLE public.identity_signal
    ADD CONSTRAINT identity_signal_type_valid
    CHECK (signal IN ('email_verified', 'erpnext_contact_mapped', 'member_activated', 'skill_vouched'));

CREATE OR REPLACE FUNCTION public.vouch_for_skill(p_member_id UUID)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
    v_caller UUID;
    v_target RECORD;
    v_rows    INT;
    v_already BOOLEAN := false;
BEGIN
    IF auth.uid() IS NULL THEN
        RAISE EXCEPTION 'Authentication required' USING ERRCODE = 'insufficient_privilege';
    END IF;

    v_caller := public.current_member_id();
    IF v_caller IS NULL THEN
        RAISE EXCEPTION 'No member record found for this user'
            USING ERRCODE = 'insufficient_privilege';
    END IF;

    IF p_member_id = v_caller THEN
        RAISE EXCEPTION 'You cannot vouch for yourself' USING ERRCODE = 'restrict_violation';
    END IF;

    -- Admin-gated target lookup for non-admins: no existence probing.
    IF NOT public.is_admin() THEN
        SELECT m.id INTO v_target
        FROM public.member m
        WHERE m.id = p_member_id
          AND m.status = 'active'
          AND EXISTS (
              -- Vouching is peer-trust within the caller's visible network:
              -- the target must back or be backed by the caller, or sit
              -- within two steps of them in the backing chain.
              SELECT 1 FROM public.backing b1
              WHERE (b1.backer_id = v_caller AND b1.backed_id = p_member_id)
                 OR (b1.backed_id = v_caller AND b1.backer_id = p_member_id)
                 OR (b1.backed_id = p_member_id
                     AND b1.backer_id IN (
                         -- L2: the target is backed by one of the caller's
                         -- direct invitees.
                         SELECT b2.backed_id FROM public.backing b2
                         WHERE b2.backer_id = v_caller
                     ))
          );
    ELSE
        SELECT m.id INTO v_target
        FROM public.member m
        WHERE m.id = p_member_id AND m.status = 'active';
    END IF;

    IF NOT FOUND THEN
        RAISE EXCEPTION 'Not authorized: member is invisible to your network position'
            USING ERRCODE = 'insufficient_privilege';
    END IF;

    INSERT INTO public.identity_signal (member_id, signal, source, signal_metadata)
    VALUES (p_member_id, 'skill_vouched', 'app',
            jsonb_build_object('vouched_by', v_caller))
    ON CONFLICT (member_id, signal) DO NOTHING;

    GET DIAGNOSTICS v_rows = ROW_COUNT;
    v_already := v_rows = 0;

    RETURN jsonb_build_object(
        'success', true,
        'member_id', p_member_id,
        'already_vouched', v_already
    );
END;
$$;

REVOKE ALL ON FUNCTION public.vouch_for_skill(UUID) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.vouch_for_skill(UUID) TO authenticated, service_role;

NOTIFY pgrst, 'reload schema';
