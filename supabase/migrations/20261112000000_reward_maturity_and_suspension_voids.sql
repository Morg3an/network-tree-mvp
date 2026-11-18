-- =============================================================================
-- Reward maturity (business days) and suspension voids — owner decision
-- 2026-11-12, replacing the same day's "payable from minting" decision:
--
--   "you can do the wait period, but 30 to 90 days is a lot, try reducing to a
--    set number of business days that do not exceed 10 or 12"
--
-- 1. Rule `reward_maturity` = {business_days: 1..12 (default 10), time_zone
--    (IANA, default Africa/Nairobi), holidays: ["YYYY-MM-DD", …]}. Seeded with
--    the Kenyan fixed-date and Easter public holidays 2026-12 … 2027-12 and the
--    Sunday → Monday substitutes (Public Holidays Act s. 3). Eid al-Fitr and
--    Eid al-Adha are gazetted each year: an admin adds them through
--    PUT /v1/rules/reward_maturity once announced.
-- 2. reward_share.payable_at: when an accrued share becomes available. Set by
--    the BEFORE INSERT trigger (never by the caller: no back-dating) for every
--    non-`payable` status, = minting time + N business days in the rule's time
--    zone at the same clock time, skipping Saturdays, Sundays and holidays.
--    Immutable afterwards.
-- 3. The mint writes `accrued` for active recipients and `voided` for a
--    recipient who is not active at minting (THE GAP FIX: the standard chain
--    and the override level-2 backers used to be paid whatever their status).
--    Recipients are read FOR SHARE, so a concurrent suspension waits.
-- 4. Balance (§5.4, re-emitted in request_redemption AND my_rewards):
--    Σ shares WHERE status = 'payable'
--                 OR (status IN ('accrued','reinstated') AND payable_at <= now())
--    − Σ redemptions pending/processing/paid.
--    `payable` stays counted: rows minted before this migration keep their
--    status (append-only ledger; no back-fill).
-- 5. Lifecycle: suspend_member / revoke_member void the member's UNMATURED
--    accrued/reinstated shares (matured ones are earned and stay);
--    reactivate_member(p_member_id, p_note, p_reinstate_shares DEFAULT false)
--    reinstates the shares voided since the latest suspension when the
--    reactivating admin (never the suspending one) says so. A reinstated share
--    keeps its payable_at: available at once if that time has passed.
-- 6. reward_share UPDATE guard (trg_reward_share_transition): only `status`
--    may change, only accrued/reinstated → voided (while unmatured) and
--    voided → reinstated, and only from the table owner (definer RPCs). This
--    also closes the service_role + app.ledger_internal_write UPDATE path.
--    INSERT guard (trg_reward_share_maturity): only the table owner inserts
--    (the mint is a definer function owned by it); `reinstated` is never
--    inserted; `payable` only by the owner directly (fixtures/maintenance).
-- 7. reward_share_status_log: one immutable row per void/reinstatement (and
--    per share voided at minting), with cause and deciding member. No grants.
-- 8. Standing: a share voided at minting adds nothing; a void subtracts its
--    amount (floored at 0, decay may have lowered the score); a reinstatement
--    adds it back.
-- 9. get_dashboard_summary: global confirmed standing excludes voided shares.
--
-- Verification after a hosted push (must return no rows):
--   SELECT id FROM public.reward_share
--    WHERE status IN ('accrued','reinstated','voided') AND payable_at IS NULL;
--
-- Idempotent: IF NOT EXISTS / guarded DO blocks / CREATE OR REPLACE /
-- DROP … IF EXISTS. Ends with NOTIFY pgrst.
-- =============================================================================

-- ------------------------------------------------------------------------------
-- 1. Rule seed (only when no active row exists — an admin's value wins)
-- ------------------------------------------------------------------------------
ALTER TABLE public.rule_config DROP CONSTRAINT IF EXISTS rule_config_key_valid;
ALTER TABLE public.rule_config ADD CONSTRAINT rule_config_key_valid CHECK (key = ANY (ARRAY[
    'reward_percentages'::text, 'currency_default'::text, 'score_decay'::text,
    'cash_redemption'::text, 'practice_groups'::text, 'reward_maturity'::text]));

DO $$
BEGIN
    IF NOT EXISTS (SELECT 1 FROM public.rule_config WHERE key = 'reward_maturity' AND is_active) THEN
        INSERT INTO public.rule_config (key, value, is_active)
        VALUES ('reward_maturity', jsonb_build_object(
            'business_days', 10,
            'time_zone', 'Africa/Nairobi',
            'holidays', jsonb_build_array(
                '2026-12-12', '2026-12-25', '2026-12-26',
                '2027-01-01', '2027-03-26', '2027-03-29', '2027-05-01', '2027-06-01',
                '2027-10-10', '2027-10-11', '2027-10-20',
                '2027-12-12', '2027-12-13', '2027-12-25', '2027-12-26', '2027-12-27')
        ), true);
    END IF;
END $$;

-- ------------------------------------------------------------------------------
-- 2. Business-day arithmetic
-- ------------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.reward_payable_at(p_from timestamptz, p_rule jsonb)
RETURNS timestamptz
LANGUAGE plpgsql
STABLE
SET search_path = public, pg_temp
AS $$
DECLARE
    v_days     INTEGER := COALESCE((p_rule->>'business_days')::integer, 10);
    v_tz       TEXT    := COALESCE(NULLIF(p_rule->>'time_zone', ''), 'Africa/Nairobi');
    v_holidays DATE[];
    v_local    TIMESTAMP;
    v_day      DATE;
    v_counted  INTEGER := 0;
    v_steps    INTEGER := 0;
BEGIN
    IF p_from IS NULL THEN
        RAISE EXCEPTION 'reward_payable_at: start time is required' USING ERRCODE = 'invalid_parameter_value';
    END IF;
    IF v_days < 1 OR v_days > 12 THEN
        RAISE EXCEPTION 'reward_maturity business_days must be 1..12 (got %)', v_days
            USING ERRCODE = 'invalid_parameter_value';
    END IF;

    SELECT COALESCE(array_agg(h::date), '{}')
      INTO v_holidays
      FROM jsonb_array_elements_text(COALESCE(p_rule->'holidays', '[]'::jsonb)) AS h;

    v_local := p_from AT TIME ZONE v_tz;
    v_day   := v_local::date;

    WHILE v_counted < v_days LOOP
        v_day   := v_day + 1;
        v_steps := v_steps + 1;
        IF v_steps > 366 THEN
            RAISE EXCEPTION 'reward_payable_at: no business day within a year' USING ERRCODE = 'invalid_parameter_value';
        END IF;
        IF extract(isodow FROM v_day) < 6 AND NOT (v_day = ANY (v_holidays)) THEN
            v_counted := v_counted + 1;
        END IF;
    END LOOP;

    RETURN (v_day + v_local::time) AT TIME ZONE v_tz;
END;
$$;

REVOKE ALL ON FUNCTION public.reward_payable_at(timestamptz, jsonb) FROM PUBLIC, anon, authenticated, service_role;

-- ------------------------------------------------------------------------------
-- 3. Column, default, CHECK
-- ------------------------------------------------------------------------------
ALTER TABLE public.reward_share ADD COLUMN IF NOT EXISTS payable_at timestamptz;
-- Fail closed: a share written without an explicit status matures like a minted one.
ALTER TABLE public.reward_share ALTER COLUMN status SET DEFAULT 'accrued';

DO $$
BEGIN
    IF NOT EXISTS (
        SELECT 1 FROM pg_constraint
         WHERE conrelid = 'public.reward_share'::regclass AND conname = 'reward_share_maturity_set'
    ) THEN
        ALTER TABLE public.reward_share
            ADD CONSTRAINT reward_share_maturity_set
            CHECK (status = 'payable' OR payable_at IS NOT NULL);
    END IF;
END $$;

CREATE INDEX IF NOT EXISTS idx_reward_share_recipient_status
    ON public.reward_share (recipient_id, status, payable_at);

-- ------------------------------------------------------------------------------
-- 4. INSERT guard: owner only, maturity computed here
-- ------------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.reward_share_set_maturity()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = public, pg_temp
AS $$
DECLARE
    v_owner NAME;
    v_rule  JSONB;
BEGIN
    -- Not SECURITY DEFINER on purpose: current_user is the writer. The mint is a
    -- definer function owned by the table owner; nobody else writes shares.
    SELECT r.rolname INTO v_owner
      FROM pg_class c JOIN pg_roles r ON r.oid = c.relowner
     WHERE c.oid = TG_RELID;

    IF current_user <> v_owner THEN
        RAISE EXCEPTION 'Reward shares are minted only by the sign-off of a value event'
            USING ERRCODE = 'insufficient_privilege';
    END IF;

    IF NEW.status = 'reinstated' THEN
        RAISE EXCEPTION 'A reward share is reinstated by reactivation, never inserted as reinstated'
            USING ERRCODE = 'check_violation';
    END IF;

    IF NEW.status = 'payable' THEN
        RETURN NEW;          -- owner maintenance / fixtures; counted as available at once
    END IF;

    SELECT value INTO v_rule FROM public.rule_config
     WHERE key = 'reward_maturity' AND is_active
     ORDER BY created_at DESC LIMIT 1;

    NEW.payable_at := public.reward_payable_at(now(), v_rule);
    RETURN NEW;
END;
$$;

REVOKE ALL ON FUNCTION public.reward_share_set_maturity() FROM PUBLIC, anon, authenticated, service_role;

DROP TRIGGER IF EXISTS trg_reward_share_maturity ON public.reward_share;
CREATE TRIGGER trg_reward_share_maturity
    BEFORE INSERT ON public.reward_share
    FOR EACH ROW EXECUTE FUNCTION public.reward_share_set_maturity();

-- ------------------------------------------------------------------------------
-- 5. UPDATE guard: status transitions only
-- ------------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.reward_share_guard_transition()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = public, pg_temp
AS $$
DECLARE
    v_owner NAME;
BEGIN
    SELECT r.rolname INTO v_owner
      FROM pg_class c JOIN pg_roles r ON r.oid = c.relowner
     WHERE c.oid = TG_RELID;

    IF current_user <> v_owner THEN
        RAISE EXCEPTION 'Reward shares change status only through member lifecycle decisions'
            USING ERRCODE = 'restrict_violation';
    END IF;

    IF NEW.id IS DISTINCT FROM OLD.id
       OR NEW.value_event_id IS DISTINCT FROM OLD.value_event_id
       OR NEW.recipient_id IS DISTINCT FROM OLD.recipient_id
       OR NEW.level IS DISTINCT FROM OLD.level
       OR NEW.amount IS DISTINCT FROM OLD.amount
       OR NEW.created_at IS DISTINCT FROM OLD.created_at
       OR NEW.payable_at IS DISTINCT FROM OLD.payable_at THEN
        RAISE EXCEPTION 'Only the status of a reward share can change'
            USING ERRCODE = 'restrict_violation';
    END IF;

    IF OLD.status IN ('accrued', 'reinstated') AND NEW.status = 'voided' THEN
        IF OLD.payable_at <= now() THEN
            RAISE EXCEPTION 'A matured reward share is earned and cannot be voided'
                USING ERRCODE = 'restrict_violation';
        END IF;
        RETURN NEW;
    END IF;

    IF OLD.status = 'voided' AND NEW.status = 'reinstated' THEN
        RETURN NEW;
    END IF;

    RAISE EXCEPTION 'Reward share status cannot change from % to %', OLD.status, NEW.status
        USING ERRCODE = 'restrict_violation';
END;
$$;

REVOKE ALL ON FUNCTION public.reward_share_guard_transition() FROM PUBLIC, anon, authenticated, service_role;

DROP TRIGGER IF EXISTS trg_reward_share_transition ON public.reward_share;
CREATE TRIGGER trg_reward_share_transition
    BEFORE UPDATE ON public.reward_share
    FOR EACH ROW EXECUTE FUNCTION public.reward_share_guard_transition();

-- ------------------------------------------------------------------------------
-- 6. Status log (immutable, no grants)
-- ------------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.reward_share_status_log (
    id              BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    reward_share_id UUID NOT NULL REFERENCES public.reward_share(id) ON DELETE RESTRICT,
    member_id       UUID NOT NULL REFERENCES public.member(id) ON DELETE RESTRICT,
    from_status     VARCHAR(16),
    to_status       VARCHAR(16) NOT NULL,
    cause           TEXT NOT NULL,
    changed_by      UUID,
    changed_at      TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_reward_share_status_log_share
    ON public.reward_share_status_log (reward_share_id, changed_at DESC);

ALTER TABLE public.reward_share_status_log ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.reward_share_status_log FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON SEQUENCE public.reward_share_status_log_id_seq FROM PUBLIC, anon, authenticated, service_role;

DROP TRIGGER IF EXISTS trg_immutable_reward_share_status_log ON public.reward_share_status_log;
CREATE TRIGGER trg_immutable_reward_share_status_log
    BEFORE UPDATE OR DELETE ON public.reward_share_status_log
    FOR EACH ROW EXECUTE FUNCTION public.enforce_immutable();
DROP TRIGGER IF EXISTS trg_immutable_reward_share_status_log_truncate ON public.reward_share_status_log;
CREATE TRIGGER trg_immutable_reward_share_status_log_truncate
    BEFORE TRUNCATE ON public.reward_share_status_log
    FOR EACH STATEMENT EXECUTE FUNCTION public.enforce_immutable();

CREATE OR REPLACE FUNCTION public.log_reward_share_status()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
BEGIN
    INSERT INTO public.reward_share_status_log
        (reward_share_id, member_id, from_status, to_status, cause, changed_by)
    VALUES (
        NEW.id, NEW.recipient_id,
        CASE WHEN TG_OP = 'UPDATE' THEN OLD.status END,
        NEW.status,
        CASE WHEN TG_OP = 'INSERT' THEN 'minted_to_inactive_recipient'
             ELSE COALESCE(NULLIF(current_setting('app.reward_share_status_cause', true), ''), 'unspecified')
        END,
        public.current_member_id()
    );
    RETURN NULL;
END;
$$;

REVOKE ALL ON FUNCTION public.log_reward_share_status() FROM PUBLIC, anon, authenticated, service_role;

DROP TRIGGER IF EXISTS trg_log_reward_share_void_at_mint ON public.reward_share;
CREATE TRIGGER trg_log_reward_share_void_at_mint
    AFTER INSERT ON public.reward_share
    FOR EACH ROW WHEN (NEW.status = 'voided')
    EXECUTE FUNCTION public.log_reward_share_status();

DROP TRIGGER IF EXISTS trg_log_reward_share_status ON public.reward_share;
CREATE TRIGGER trg_log_reward_share_status
    AFTER UPDATE OF status ON public.reward_share
    FOR EACH ROW WHEN (OLD.status IS DISTINCT FROM NEW.status)
    EXECUTE FUNCTION public.log_reward_share_status();

-- ------------------------------------------------------------------------------
-- 7. Standing follows voids and reinstatements
-- ------------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.update_standing_on_reward()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
BEGIN
    IF TG_OP = 'INSERT' THEN
        IF NEW.status <> 'voided' THEN
            UPDATE public.member
               SET standing_score = standing_score + NEW.amount,
                   updated_at = timezone('utc'::text, now())
             WHERE id = NEW.recipient_id;
        END IF;
    ELSIF OLD.status <> 'voided' AND NEW.status = 'voided' THEN
        UPDATE public.member
           SET standing_score = greatest(standing_score - NEW.amount, 0),
               updated_at = timezone('utc'::text, now())
         WHERE id = NEW.recipient_id;
    ELSIF OLD.status = 'voided' AND NEW.status <> 'voided' THEN
        UPDATE public.member
           SET standing_score = standing_score + NEW.amount,
               updated_at = timezone('utc'::text, now())
         WHERE id = NEW.recipient_id;
    END IF;
    RETURN NEW;
END;
$$;

REVOKE ALL ON FUNCTION public.update_standing_on_reward() FROM PUBLIC, anon, authenticated, service_role;

DROP TRIGGER IF EXISTS trg_reward_status_updates_standing ON public.reward_share;
CREATE TRIGGER trg_reward_status_updates_standing
    AFTER UPDATE OF status ON public.reward_share
    FOR EACH ROW WHEN (OLD.status IS DISTINCT FROM NEW.status)
    EXECUTE FUNCTION public.update_standing_on_reward();

-- ------------------------------------------------------------------------------
-- 8. The mint: accrued for active recipients, voided for the rest
-- ------------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.create_reward_shares_for_event(p_event_id uuid)
RETURNS integer
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
    v_actor_id     UUID;
    v_event_amount NUMERIC(18,4);
    v_status       TEXT;
    v_metadata     JSONB;
    v_override     UUID[];
    v_n            INTEGER;
    v_backer_l1    UUID;
    v_backer_l2    UUID;
    v_state_l1     TEXT;
    v_state_l2     TEXT;
    v_pct_l1       NUMERIC(6,4);
    v_pct_l2       NUMERIC(6,4);
    v_pool_l1      NUMERIC(18,4);
    v_pool_l2      NUMERIC(18,4);
    v_part_l1      NUMERIC(18,4);
    v_part_l2      NUMERIC(18,4);
    v_first_l1     NUMERIC(18,4);
    v_first_l2     NUMERIC(18,4);
    v_amount       NUMERIC(18,4);
    v_found        INTEGER;
    v_inserted     INTEGER := 0;
    v_rows         INTEGER;
    v_backer       RECORD;
BEGIN
    SELECT actor_id, amount, status, metadata
      INTO v_actor_id, v_event_amount, v_status, v_metadata
      FROM public.value_event
     WHERE id = p_event_id
       FOR UPDATE;

    IF NOT FOUND THEN
        RAISE EXCEPTION 'create_reward_shares_for_event: value event % not found', p_event_id
            USING ERRCODE = 'no_data_found';
    END IF;

    -- Shares exist only for fully signed-off events (§9.4).
    IF v_status IS DISTINCT FROM 'confirmed' THEN
        RAISE EXCEPTION 'create_reward_shares_for_event: value event % is not confirmed', p_event_id
            USING ERRCODE = 'restrict_violation';
    END IF;

    -- Minted once per event, whatever the mode.
    IF EXISTS (SELECT 1 FROM public.reward_share WHERE value_event_id = p_event_id) THEN
        RETURN 0;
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

    v_pool_l1 := round(v_event_amount * v_pct_l1, 4);
    -- Never mint more than the event: two half-up roundings could exceed it by 0.0001.
    v_pool_l2 := least(round(v_event_amount * v_pct_l2, 4), v_event_amount - v_pool_l1);

    v_override := public.reward_override_ids(v_metadata);   -- 22023 when malformed

    -- --------------------------------------------------------------------------
    -- Standard chain: L1 = actor's backer, L2 = that backer's backer. A backer
    -- who is not active at minting gets a voided share (kept for reinstatement).
    -- --------------------------------------------------------------------------
    IF v_override IS NULL THEN
        SELECT backer_id INTO v_backer_l1 FROM public.backing
         WHERE backed_id = v_actor_id LIMIT 1;

        IF v_backer_l1 IS NOT NULL THEN
            SELECT backer_id INTO v_backer_l2 FROM public.backing
             WHERE backed_id = v_backer_l1 LIMIT 1;
            SELECT m.status INTO v_state_l1 FROM public.member m
             WHERE m.id = v_backer_l1 FOR SHARE;
        END IF;

        IF v_backer_l2 IS NOT NULL THEN
            SELECT m.status INTO v_state_l2 FROM public.member m
             WHERE m.id = v_backer_l2 FOR SHARE;
        END IF;

        IF v_backer_l1 IS NOT NULL AND v_pool_l1 > 0 THEN
            INSERT INTO public.reward_share (value_event_id, recipient_id, level, amount, status)
            VALUES (p_event_id, v_backer_l1, 1, v_pool_l1,
                    CASE WHEN v_state_l1 = 'active' THEN 'accrued' ELSE 'voided' END)
            ON CONFLICT (value_event_id, level, recipient_id) DO NOTHING;
            GET DIAGNOSTICS v_rows = ROW_COUNT;
            v_inserted := v_inserted + v_rows;
        END IF;

        IF v_backer_l2 IS NOT NULL AND v_pool_l2 > 0 THEN
            INSERT INTO public.reward_share (value_event_id, recipient_id, level, amount, status)
            VALUES (p_event_id, v_backer_l2, 2, v_pool_l2,
                    CASE WHEN v_state_l2 = 'active' THEN 'accrued' ELSE 'voided' END)
            ON CONFLICT (value_event_id, level, recipient_id) DO NOTHING;
            GET DIAGNOSTICS v_rows = ROW_COUNT;
            v_inserted := v_inserted + v_rows;
        END IF;

        RETURN v_inserted;
    END IF;

    -- --------------------------------------------------------------------------
    -- Override split (D1). Holds first: nothing is minted for a held event and
    -- the caller's transaction (the final signature) rolls back.
    -- --------------------------------------------------------------------------
    v_n := cardinality(v_override);

    IF v_actor_id = ANY (v_override) THEN
        RAISE EXCEPTION 'This event lists its own submitter as a co-referrer. It is held for review.'
            USING ERRCODE = 'invalid_parameter_value';
    END IF;

    -- Lock the listed members so a concurrent suspension waits for this decision.
    SELECT count(*) INTO v_found
      FROM (SELECT 1 FROM public.member m
             WHERE m.id = ANY (v_override) AND m.status = 'active'
               FOR SHARE) s;

    IF v_found <> v_n THEN
        RAISE EXCEPTION 'This event names a co-referrer who is not an active member. It is held for review.'
            USING ERRCODE = 'invalid_parameter_value';
    END IF;

    IF EXISTS (SELECT 1 FROM public.backing b
                WHERE b.backed_id = ANY (v_override) AND b.backer_id = v_actor_id) THEN
        RAISE EXCEPTION 'This event''s submitter backs a listed co-referrer and would share in their own deal. It is held for review.'
            USING ERRCODE = 'invalid_parameter_value';
    END IF;

    -- Lock the level-2 backers too: their status decides accrued vs voided.
    PERFORM 1 FROM public.member m
     WHERE m.id IN (SELECT b.backer_id FROM public.backing b WHERE b.backed_id = ANY (v_override))
       FOR SHARE;

    v_part_l1  := trunc(v_pool_l1 / v_n, 4);
    v_first_l1 := v_pool_l1 - v_part_l1 * (v_n - 1);
    v_part_l2  := trunc(v_pool_l2 / v_n, 4);
    v_first_l2 := v_pool_l2 - v_part_l2 * (v_n - 1);

    -- Level 1: one share per listed member, in list order (all active, see above).
    FOR i IN 1 .. v_n LOOP
        v_amount := CASE WHEN i = 1 THEN v_first_l1 ELSE v_part_l1 END;
        IF v_amount > 0 THEN
            INSERT INTO public.reward_share (value_event_id, recipient_id, level, amount, status)
            VALUES (p_event_id, v_override[i], 1, v_amount, 'accrued')
            ON CONFLICT (value_event_id, level, recipient_id) DO NOTHING;
            GET DIAGNOSTICS v_rows = ROW_COUNT;
            v_inserted := v_inserted + v_rows;
        END IF;
    END LOOP;

    -- Level 2: each listed member's part to their backer; one combined share per
    -- backer; a member without a backer leaves their part unpaid; a backer who
    -- is not active gets a voided share.
    FOR v_backer IN
        SELECT b.backer_id,
               sum(CASE WHEN o.ord = 1 THEN v_first_l2 ELSE v_part_l2 END)::numeric(18,4) AS amount,
               (SELECT m.status FROM public.member m WHERE m.id = b.backer_id) AS member_status
          FROM unnest(v_override) WITH ORDINALITY o(id, ord)
          JOIN public.backing b ON b.backed_id = o.id
         GROUP BY b.backer_id
         ORDER BY min(o.ord)
    LOOP
        IF v_backer.amount > 0 THEN
            INSERT INTO public.reward_share (value_event_id, recipient_id, level, amount, status)
            VALUES (p_event_id, v_backer.backer_id, 2, v_backer.amount,
                    CASE WHEN v_backer.member_status = 'active' THEN 'accrued' ELSE 'voided' END)
            ON CONFLICT (value_event_id, level, recipient_id) DO NOTHING;
            GET DIAGNOSTICS v_rows = ROW_COUNT;
            v_inserted := v_inserted + v_rows;
        END IF;
    END LOOP;

    RETURN v_inserted;
END;
$$;

REVOKE ALL ON FUNCTION public.create_reward_shares_for_event(uuid) FROM PUBLIC, anon, authenticated, service_role;

-- ------------------------------------------------------------------------------
-- 9. The gate: request_redemption (balance re-emitted with the view, §5.4)
-- ------------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.request_redemption(request_amount numeric, currency_code text DEFAULT NULL::text, payout_details jsonb DEFAULT NULL::jsonb)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
    v_caller_member_id UUID;
    v_payable          NUMERIC;
    v_maturing         NUMERIC;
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

    -- Serialize redemption requests per member (released at commit/rollback).
    PERFORM pg_advisory_xact_lock(
        hashtextextended('redemption:' || v_caller_member_id::text, 0));

    -- Authoritative available balance (AGENTS.md §5.4): legacy payable shares
    -- plus matured accrued/reinstated shares, minus pending/processing/paid
    -- redemptions.
    SELECT COALESCE(SUM(rs.amount) FILTER (
               WHERE rs.status = 'payable'
                  OR (rs.status IN ('accrued', 'reinstated') AND rs.payable_at <= now())), 0),
           COALESCE(SUM(rs.amount) FILTER (
               WHERE rs.status IN ('accrued', 'reinstated') AND rs.payable_at > now()), 0)
      INTO v_payable, v_maturing
    FROM public.reward_share rs
    WHERE rs.recipient_id = v_caller_member_id;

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

    IF request_amount > v_liquid THEN
        IF v_maturing > 0 THEN
            RAISE EXCEPTION
                'Insufficient available balance: %. Requested %. A further % becomes available as your rewards mature.',
                v_liquid, request_amount, v_maturing
                USING ERRCODE = 'invalid_parameter_value';
        END IF;
        RAISE EXCEPTION
            'Insufficient available balance: %. Requested %.', v_liquid, request_amount
            USING ERRCODE = 'invalid_parameter_value';
    END IF;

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

REVOKE ALL ON FUNCTION public.request_redemption(numeric, text, jsonb) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.request_redemption(numeric, text, jsonb) TO authenticated, service_role;

-- ------------------------------------------------------------------------------
-- 10. The display: my_rewards (same balance; new columns appended at the end)
-- ------------------------------------------------------------------------------
CREATE OR REPLACE VIEW public.my_rewards
WITH (security_barrier = true, security_invoker = false) AS
 SELECT rs.id AS reward_id,
    rs.value_event_id,
    rs.recipient_id,
    rs.level,
    rs.amount,
    ve.amount AS event_amount,
    ve.currency,
    ve.status AS event_status,
    ve.actor_id,
    ve.created_at AS event_created_at,
    ve.metadata ->> 'event_reference'::text AS event_reference,
    ve.metadata ->> 'description'::text AS event_description,
    rs.recipient_id = current_member_id() AS incoming,
    ( SELECT COALESCE(sum(rs2.amount), 0::numeric)
           FROM reward_share rs2
          WHERE rs2.recipient_id = current_member_id() AND rs2.status::text <> 'voided'::text) AS total_accrued,
    ( SELECT COALESCE(sum(rr.points_deducted), 0::numeric)
           FROM redemption_request rr
          WHERE rr.member_id = current_member_id() AND rr.status <> 'rejected'::text) AS points_deducted,
    (( SELECT COALESCE(sum(rs2.amount), 0::numeric)
           FROM reward_share rs2
          WHERE rs2.recipient_id = current_member_id()
            AND (rs2.status::text = 'payable'::text
                 OR (rs2.status::text = ANY (ARRAY['accrued'::text, 'reinstated'::text]) AND rs2.payable_at <= now()))))
      - (( SELECT COALESCE(sum(rr.points_deducted), 0::numeric)
           FROM redemption_request rr
          WHERE rr.member_id = current_member_id() AND (rr.status = ANY (ARRAY['pending'::text, 'processing'::text, 'paid'::text])))) AS liquid_standing,
    rs.status AS share_status,
    rs.payable_at AS share_payable_at,
    (rs.status::text = 'payable'::text
      OR (rs.status::text = ANY (ARRAY['accrued'::text, 'reinstated'::text]) AND rs.payable_at <= now())) AS share_available,
    ( SELECT COALESCE(sum(rs2.amount), 0::numeric)
           FROM reward_share rs2
          WHERE rs2.recipient_id = current_member_id()
            AND rs2.status::text = ANY (ARRAY['accrued'::text, 'reinstated'::text])
            AND rs2.payable_at > now()) AS maturing_balance
   FROM reward_share rs
     JOIN value_event ve ON ve.id = rs.value_event_id
  WHERE rs.recipient_id = current_member_id() OR ve.actor_id = current_member_id();

REVOKE ALL ON public.my_rewards FROM PUBLIC, anon, authenticated, service_role;
GRANT SELECT ON public.my_rewards TO authenticated;

-- ------------------------------------------------------------------------------
-- 11. Lifecycle RPCs
-- ------------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.suspend_member(p_member_id uuid, p_reason text)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
    v_caller   UUID;
    v_target   RECORD;
    v_open_san RECORD;
    v_voided   INTEGER;
    v_amount   NUMERIC(18,4);
BEGIN
    IF NOT public.caller_is_admin() THEN
        -- Authorize BEFORE any target lookup: no probing for non-admins.
        PERFORM public.active_caller_member_id();
        RAISE EXCEPTION
            'Not authorized: only administrators can suspend members'
            USING ERRCODE = 'insufficient_privilege';
    END IF;

    v_caller := public.active_caller_member_id();

    IF p_reason IS NULL OR length(btrim(p_reason)) < 10 THEN
        RAISE EXCEPTION 'A reason of at least 10 characters is required'
            USING ERRCODE = 'invalid_parameter_value';
    END IF;

    SELECT * INTO v_target FROM public.member WHERE id = p_member_id;
    IF NOT FOUND THEN
        RAISE EXCEPTION 'Member not found' USING ERRCODE = 'no_data_found';
    END IF;

    IF v_target.status <> 'active' THEN
        RAISE EXCEPTION 'Only active members can be suspended (status: %)',
            v_target.status
            USING ERRCODE = 'invalid_parameter_value';
    END IF;

    -- Maker-checker: if an open sanction anchors this suspension, the caller
    -- must not be its raiser. (Admins may also suspend without any sanction —
    -- the reason stands on its own.)
    SELECT * INTO v_open_san
    FROM public.sanction
    WHERE member_id = p_member_id AND state = 'raised'
    ORDER BY raised_at LIMIT 1;

    IF FOUND AND v_open_san.raised_by = v_caller THEN
        RAISE EXCEPTION
            'Maker-checker: the raiser of an open sanction cannot also suspend on it'
            USING ERRCODE = 'restrict_violation';
    END IF;

    UPDATE public.member SET status = 'suspended' WHERE id = p_member_id;

    -- decided_at explicit: the column default timezone('utc', now()) is a naive
    -- UTC time read back in the session's TimeZone, so it is off by the session
    -- offset outside UTC. reactivate_member compares it with the void log.
    INSERT INTO public.status_history
        (member_id, from_status, to_status, reason, raised_by, decided_by, decided_at)
    VALUES
        (p_member_id, 'active', 'suspended', btrim(p_reason),
         COALESCE(v_open_san.raised_by, v_caller), v_caller, now());

    -- Unmatured shares are not yet earned: void them (reinstatable on reactivation).
    PERFORM set_config('app.ledger_internal_write', 'on', true);
    PERFORM set_config('app.reward_share_status_cause', 'member_suspended', true);
    WITH v AS (
        UPDATE public.reward_share
           SET status = 'voided'
         WHERE recipient_id = p_member_id
           AND status IN ('accrued', 'reinstated')
           AND payable_at > now()
        RETURNING amount
    )
    SELECT count(*), COALESCE(sum(amount), 0) INTO v_voided, v_amount FROM v;

    RETURN jsonb_build_object(
        'success', true,
        'member_id', p_member_id,
        'status', 'suspended',
        'decided_by', v_caller,
        'anchored_sanction_id', v_open_san.id,
        'voided_shares', v_voided,
        'voided_amount', v_amount
    );
END;
$$;

REVOKE ALL ON FUNCTION public.suspend_member(uuid, text) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.suspend_member(uuid, text) TO authenticated, service_role;

CREATE OR REPLACE FUNCTION public.revoke_member(p_member_id uuid, p_reason text)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
    v_caller UUID;
    v_target RECORD;
    v_voided INTEGER;
    v_amount NUMERIC(18,4);
BEGIN
    IF NOT public.caller_is_admin() THEN
        PERFORM public.active_caller_member_id();
        RAISE EXCEPTION
            'Not authorized: only administrators can revoke members'
            USING ERRCODE = 'insufficient_privilege';
    END IF;

    v_caller := public.active_caller_member_id();

    IF p_member_id = v_caller THEN
        RAISE EXCEPTION 'You cannot revoke your own membership'
            USING ERRCODE = 'restrict_violation';
    END IF;

    IF p_reason IS NULL OR length(btrim(p_reason)) < 10 THEN
        RAISE EXCEPTION 'A reason of at least 10 characters is required'
            USING ERRCODE = 'invalid_parameter_value';
    END IF;

    SELECT * INTO v_target FROM public.member WHERE id = p_member_id;
    IF NOT FOUND THEN
        RAISE EXCEPTION 'Member not found' USING ERRCODE = 'no_data_found';
    END IF;
    IF v_target.status IN ('revoked') THEN
        RAISE EXCEPTION 'Member is already revoked' USING ERRCODE = 'invalid_parameter_value';
    END IF;
    IF v_target.status = 'pending' THEN
        RAISE EXCEPTION 'Pending members cannot be revoked; they can be left to expire'
            USING ERRCODE = 'invalid_parameter_value';
    END IF;

    -- Live admins are off-boarded through revoke_admin first (S1); revoking
    -- their membership while they still hold the role is refused so the
    -- "at least two admins" floor can never be silently bypassed.
    IF EXISTS (
        SELECT 1 FROM public.member_role
        WHERE member_id = p_member_id AND revoked_at IS NULL
    ) THEN
        RAISE EXCEPTION
            'Member holds a live admin role; use revoke_admin before revoking membership'
            USING ERRCODE = 'restrict_violation';
    END IF;

    UPDATE public.member SET status = 'revoked' WHERE id = p_member_id;

    INSERT INTO public.status_history
        (member_id, from_status, to_status, reason, decided_by, decided_at)
    VALUES (p_member_id, v_target.status, 'revoked', btrim(p_reason), v_caller, now());

    -- Revocation is terminal: unmatured shares are never earned.
    PERFORM set_config('app.ledger_internal_write', 'on', true);
    PERFORM set_config('app.reward_share_status_cause', 'member_revoked', true);
    WITH v AS (
        UPDATE public.reward_share
           SET status = 'voided'
         WHERE recipient_id = p_member_id
           AND status IN ('accrued', 'reinstated')
           AND payable_at > now()
        RETURNING amount
    )
    SELECT count(*), COALESCE(sum(amount), 0) INTO v_voided, v_amount FROM v;

    RETURN jsonb_build_object(
        'success', true,
        'member_id', p_member_id,
        'status', 'revoked',
        'decided_by', v_caller,
        'voided_shares', v_voided,
        'voided_amount', v_amount
    );
END;
$$;

REVOKE ALL ON FUNCTION public.revoke_member(uuid, text) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.revoke_member(uuid, text) TO authenticated, service_role;

DROP FUNCTION IF EXISTS public.reactivate_member(uuid, text);

CREATE OR REPLACE FUNCTION public.reactivate_member(p_member_id uuid, p_note text, p_reinstate_shares boolean DEFAULT false)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
    v_caller       UUID;
    v_target       RECORD;
    v_suspended_at TIMESTAMPTZ;
    v_count        INTEGER := 0;
    v_amount       NUMERIC(18,4) := 0;
BEGIN
    IF NOT public.caller_is_admin() THEN
        PERFORM public.active_caller_member_id();
        RAISE EXCEPTION
            'Not authorized: only administrators can reactivate members'
            USING ERRCODE = 'insufficient_privilege';
    END IF;

    v_caller := public.active_caller_member_id();

    IF p_note IS NULL OR length(btrim(p_note)) < 10 THEN
        RAISE EXCEPTION 'A note of at least 10 characters is required'
            USING ERRCODE = 'invalid_parameter_value';
    END IF;

    IF p_reinstate_shares IS NULL THEN
        RAISE EXCEPTION 'Say whether the shares voided by the suspension are reinstated'
            USING ERRCODE = 'invalid_parameter_value';
    END IF;

    SELECT * INTO v_target FROM public.member WHERE id = p_member_id;
    IF NOT FOUND THEN
        RAISE EXCEPTION 'Member not found' USING ERRCODE = 'no_data_found';
    END IF;
    IF v_target.status <> 'suspended' THEN
        RAISE EXCEPTION 'Only suspended members can be reactivated (status: %)',
            v_target.status
            USING ERRCODE = 'invalid_parameter_value';
    END IF;

    -- Distinct-decider: the suspending admin reactivating their own suspension
    -- would collapse maker-checker into one person.
    IF EXISTS (
        SELECT 1 FROM public.status_history
        WHERE member_id = p_member_id
          AND to_status = 'suspended'
          AND decided_by = v_caller
    ) THEN
        RAISE EXCEPTION
            'Distinct decider: the admin who suspended this member cannot reactivate them'
            USING ERRCODE = 'restrict_violation';
    END IF;

    UPDATE public.member SET status = 'active' WHERE id = p_member_id;

    INSERT INTO public.status_history
        (member_id, from_status, to_status, reason, decided_by, decided_at)
    VALUES (p_member_id, 'suspended', 'active', btrim(p_note), v_caller, now());

    IF p_reinstate_shares THEN
        -- Only what this suspension voided: shares voided at suspension or
        -- minted voided while suspended. Earlier voids stay decided.
        SELECT max(decided_at) INTO v_suspended_at
          FROM public.status_history
         WHERE member_id = p_member_id AND to_status = 'suspended';

        PERFORM set_config('app.ledger_internal_write', 'on', true);
        PERFORM set_config('app.reward_share_status_cause', 'reinstated_on_reactivation', true);
        WITH r AS (
            UPDATE public.reward_share rs
               SET status = 'reinstated'
             WHERE rs.recipient_id = p_member_id
               AND rs.status = 'voided'
               AND (SELECT l.changed_at FROM public.reward_share_status_log l
                     WHERE l.reward_share_id = rs.id AND l.to_status = 'voided'
                     ORDER BY l.changed_at DESC, l.id DESC LIMIT 1) >= v_suspended_at
            RETURNING rs.amount
        )
        SELECT count(*), COALESCE(sum(amount), 0) INTO v_count, v_amount FROM r;
    END IF;

    RETURN jsonb_build_object(
        'success', true,
        'member_id', p_member_id,
        'status', 'active',
        'decided_by', v_caller,
        'reinstated_shares', v_count,
        'reinstated_amount', v_amount
    );
END;
$$;

REVOKE ALL ON FUNCTION public.reactivate_member(uuid, text, boolean) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.reactivate_member(uuid, text, boolean) TO authenticated, service_role;

-- ------------------------------------------------------------------------------
-- 12. update_rule_config: reward_maturity key
-- ------------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.update_rule_config(p_key text, p_value jsonb)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
    v_caller_member_id UUID;
    v_group JSONB;
    v_score JSONB;
    v_day   JSONB;
    v_ok    BOOLEAN;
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

    IF p_key NOT IN ('reward_percentages', 'currency_default', 'score_decay', 'cash_redemption',
                     'practice_groups', 'reward_maturity') THEN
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
    ELSIF p_key = 'reward_maturity' THEN
        IF jsonb_typeof(p_value) <> 'object'
           OR jsonb_typeof(p_value->'business_days') IS DISTINCT FROM 'number'
           OR (p_value->>'business_days')::numeric <> trunc((p_value->>'business_days')::numeric)
           OR NOT (p_value->>'business_days')::numeric BETWEEN 1 AND 12 THEN
            RAISE EXCEPTION
                'reward_maturity.business_days must be a whole number of business days from 1 to 12'
                USING ERRCODE = 'invalid_parameter_value';
        END IF;
        IF jsonb_typeof(p_value->'time_zone') IS DISTINCT FROM 'string'
           OR NOT EXISTS (SELECT 1 FROM pg_timezone_names WHERE name = p_value->>'time_zone') THEN
            RAISE EXCEPTION
                'reward_maturity.time_zone must be an IANA time zone name (e.g. "Africa/Nairobi")'
                USING ERRCODE = 'invalid_parameter_value';
        END IF;
        IF jsonb_typeof(p_value->'holidays') IS DISTINCT FROM 'array'
           OR jsonb_array_length(p_value->'holidays') > 200 THEN
            RAISE EXCEPTION
                'reward_maturity.holidays must be a list of at most 200 dates'
                USING ERRCODE = 'invalid_parameter_value';
        END IF;
        FOR v_day IN SELECT * FROM jsonb_array_elements(p_value->'holidays') LOOP
            v_ok := jsonb_typeof(v_day) = 'string' AND (v_day#>>'{}') ~ '^\d{4}-\d{2}-\d{2}$';
            IF v_ok THEN
                BEGIN
                    -- to_date raises 22008 for 2026-02-30; turn that into the 22023 below.
                    v_ok := to_char(to_date(v_day#>>'{}', 'YYYY-MM-DD'), 'YYYY-MM-DD') = (v_day#>>'{}');
                EXCEPTION WHEN datetime_field_overflow OR invalid_datetime_format THEN
                    v_ok := false;
                END;
            END IF;
            IF NOT v_ok THEN
                RAISE EXCEPTION
                    'reward_maturity.holidays entries must be real dates written YYYY-MM-DD'
                    USING ERRCODE = 'invalid_parameter_value';
            END IF;
        END LOOP;
        IF EXISTS (SELECT 1 FROM jsonb_object_keys(p_value) k
                    WHERE k NOT IN ('business_days', 'time_zone', 'holidays')) THEN
            RAISE EXCEPTION
                'reward_maturity accepts only business_days, time_zone and holidays'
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

REVOKE ALL ON FUNCTION public.update_rule_config(text, jsonb) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.update_rule_config(text, jsonb) TO authenticated, service_role;

-- ------------------------------------------------------------------------------
-- 13. Dashboard: voided shares are not confirmed standing
-- ------------------------------------------------------------------------------
DO $$
DECLARE
    v_src TEXT;
BEGIN
    SELECT pg_get_functiondef('public.get_dashboard_summary()'::regprocedure) INTO v_src;
    IF position('rs.status <> ''voided''' IN v_src) = 0 THEN
        v_src := replace(v_src,
            E'WHERE ve.status = ''confirmed'';',
            E'WHERE ve.status = ''confirmed''\n           AND rs.status <> ''voided'';');
        IF position('rs.status <> ''voided''' IN v_src) = 0 THEN
            RAISE EXCEPTION 'get_dashboard_summary: expected text not found; update this migration';
        END IF;
        EXECUTE v_src;
    END IF;
END $$;

NOTIFY pgrst, 'reload schema';
