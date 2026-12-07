-- =============================================================================
-- Payouts, stage 1: the manual payout flow done properly (owner decisions
-- D2..D7, 2026-11-18). No payment provider and no external call: an admin still
-- pays off-platform, but the ledger now knows who is paid, where, how much
-- after tax, who approved it and with which payment reference.
--
--   member_payout_profile   legal name + KRA PIN per member, kyc_status
--                           pending|verified|rejected. An admin who is not the
--                           member verifies it (on iTax) through
--                           verify_payout_profile(). A changed name or PIN goes
--                           back to pending. Erasable (owner DELETE): no
--                           ledger row references it.
--   payout_destination      ONE saved destination per member (M-Pesa phone
--                           normalised to 2547…/2541…, or bank details).
--                           Erasable like the profile. Every save bumps
--                           `version`, restarts the freeze
--                           (payout_controls.destination_freeze_hours,
--                           default 72 h, first save included) and queues an
--                           e-mail notice (outbox kind
--                           email.payout_destination_changed).
--   redemption_request      new requests carry NO payout personal data
--                           (metadata = '{}'): a masked destination_hint, the
--                           destination_version, and the money snapshot
--                           gross_amount (whole currency units), tax_rate,
--                           tax_withheld (ceil, never under-withheld) and
--                           net_amount = gross - tax. The company pays the
--                           transfer fees. approved_by/approved_at (write
--                           once, never the requester) and payment_reference
--                           (write once, unique) complete it.
--                           Lifecycle: pending → processing (the approval) |
--                           rejected; processing → paid (needs the reference)
--                           | rejected. A legacy row (gross_amount NULL, from
--                           before this migration) can only be rejected.
--   payout_tax_record       one immutable row per paid request (legal name,
--                           KRA PIN, gross/tax/net, reference, approver,
--                           payer). DELETE only once paid_at is 7 years old
--                           (payout_tax_record_purge(), monthly pg_cron).
--   rules                   payout_controls {paused, max_per_payout,
--                           max_per_member_day, max_global_day,
--                           destination_freeze_hours} — seeded PAUSED, so a
--                           migrations-only database moves no money until an
--                           admin unpauses it (seed.sql unpauses the local
--                           stack); payout_tax {withholding_rate 0..0.3,
--                           threshold} — seeded 0/0 until the tax adviser
--                           confirms the treatment.
--
-- Client RPCs (authenticated, gateway-only: PERFORM require_gateway_request()):
--   set_payout_profile(legal_name, kra_pin)
--   set_payout_destination(method, phone, bank_name, account_number, account_name)
--   verify_payout_profile(member_id, decision, note)               admin, never own
--   request_redemption(request_amount, currency_code)              replaces (numeric,text,jsonb)
--   process_redemption_request(id, status, reason, payment_reference) replaces (uuid,text,text)
-- Worker (crm_worker): payout_destination_email_context(member_id).
-- authenticated (pure, not definer): payout_destination_hint.
-- Owner only: normalize_ke_phone, payout_tax_record_guard,
--   payout_tax_record_purge, payout_profile_reset_on_change.
-- Nothing here is executable by anon (K4 unchanged).
--
-- Gap kept on purpose: legacy redemption_request.metadata (payout details
-- submitted before this migration) is immutable; erasing it is an owner-run
-- maintenance step, not an RPC.
--
-- Detection query (read-only, after the push; expect 0 rows):
--   SELECT 'self_or_unapproved' AS issue, id FROM public.redemption_request
--    WHERE gross_amount IS NOT NULL AND status IN ('processing', 'paid')
--      AND (approved_by IS NULL OR approved_by = member_id)
--   UNION ALL
--   SELECT 'paid_without_record', r.id FROM public.redemption_request r
--    WHERE r.gross_amount IS NOT NULL AND r.status = 'paid'
--      AND (r.payment_reference IS NULL
--           OR NOT EXISTS (SELECT 1 FROM public.payout_tax_record t WHERE t.request_id = r.id))
--   UNION ALL
--   SELECT 'ungated_rpc', NULL FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
--    WHERE n.nspname = 'public'
--      AND p.proname IN ('set_payout_profile', 'set_payout_destination', 'verify_payout_profile',
--                        'request_redemption', 'process_redemption_request')
--      AND pg_get_functiondef(p.oid) NOT LIKE '%require_gateway_request()%';
--
-- Idempotent: IF NOT EXISTS, CREATE OR REPLACE, DROP … IF EXISTS, guarded DO blocks.
-- =============================================================================

-- ------------------------------------------------------------------------------
-- 1. Helpers (owner only; called inside the definer RPCs)
-- ------------------------------------------------------------------------------

-- Kenyan mobile number → 2547XXXXXXXX / 2541XXXXXXXX. Accepts 07…, 01…, 7…,
-- 1…, 254…, +254…, with spaces, dashes, dots or parentheses.
CREATE OR REPLACE FUNCTION public.normalize_ke_phone(p_phone TEXT)
RETURNS TEXT
LANGUAGE plpgsql
IMMUTABLE
SET search_path = public, pg_temp
AS $$
DECLARE
    v TEXT := regexp_replace(coalesce(p_phone, ''), '[\s().-]', '', 'g');
    m TEXT[];
BEGIN
    m := regexp_match(v, '^(?:\+?254|0)?([17][0-9]{8})$');
    IF m IS NULL OR length(v) > 13 THEN
        RAISE EXCEPTION 'Enter a Kenyan mobile number such as 0712 345 678 or +254 712 345 678'
            USING ERRCODE = 'invalid_parameter_value';
    END IF;
    RETURN '254' || m[1];
END;
$$;

-- Masked form shown to members, admins' lists and e-mails: 2547*****678, KCB ****3344.
CREATE OR REPLACE FUNCTION public.payout_destination_hint(p_method TEXT, p_phone TEXT, p_bank_name TEXT, p_account_number TEXT)
RETURNS TEXT
LANGUAGE sql
IMMUTABLE
SET search_path = public, pg_temp
AS $$
    SELECT CASE p_method
        WHEN 'mpesa' THEN left(p_phone, 4) || repeat('*', greatest(length(p_phone) - 7, 0)) || right(p_phone, 3)
        WHEN 'bank'  THEN left(p_bank_name, 40) || ' ****' || right(p_account_number, 4)
    END;
$$;

-- ------------------------------------------------------------------------------
-- 2. member_payout_profile (legal name + KRA PIN, verified by another admin)
-- ------------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.member_payout_profile (
    member_id       UUID        PRIMARY KEY REFERENCES public.member(id) ON DELETE RESTRICT,
    legal_name      TEXT        NOT NULL,
    kra_pin         TEXT        NOT NULL,
    kyc_status      TEXT        NOT NULL DEFAULT 'pending',
    kyc_decided_by  UUID        REFERENCES public.member(id) ON DELETE RESTRICT,
    kyc_decided_at  TIMESTAMPTZ,
    kyc_note        TEXT,
    created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
    CONSTRAINT payout_profile_legal_name_valid
        CHECK (char_length(legal_name) BETWEEN 2 AND 140 AND legal_name = btrim(legal_name)
               AND legal_name !~ '[[:cntrl:]]'),
    CONSTRAINT payout_profile_kra_pin_valid CHECK (kra_pin ~ '^[AP][0-9]{9}[A-Z]$'),
    CONSTRAINT payout_profile_kyc_status_valid CHECK (kyc_status IN ('pending', 'verified', 'rejected')),
    CONSTRAINT payout_profile_kyc_decided
        CHECK ((kyc_status = 'pending' AND kyc_decided_by IS NULL AND kyc_decided_at IS NULL)
               OR (kyc_status <> 'pending' AND kyc_decided_by IS NOT NULL AND kyc_decided_at IS NOT NULL)),
    CONSTRAINT payout_profile_not_self_verified CHECK (kyc_decided_by IS NULL OR kyc_decided_by <> member_id),
    CONSTRAINT payout_profile_note_len CHECK (kyc_note IS NULL OR char_length(kyc_note) BETWEEN 1 AND 1000)
);
CREATE INDEX IF NOT EXISTS member_payout_profile_kyc_status_idx ON public.member_payout_profile (kyc_status, updated_at);
CREATE INDEX IF NOT EXISTS member_payout_profile_kra_pin_idx ON public.member_payout_profile (kra_pin);

ALTER TABLE public.member_payout_profile ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.member_payout_profile FROM PUBLIC, anon, authenticated, service_role;
GRANT SELECT ON public.member_payout_profile TO authenticated;
DROP POLICY IF EXISTS payout_profile_select_own ON public.member_payout_profile;
CREATE POLICY payout_profile_select_own ON public.member_payout_profile
    FOR SELECT TO authenticated USING (member_id = public.current_member_id());
DROP POLICY IF EXISTS payout_profile_select_admin ON public.member_payout_profile;
CREATE POLICY payout_profile_select_admin ON public.member_payout_profile
    FOR SELECT TO authenticated USING (public.is_admin());

-- A changed legal name or PIN must be verified again, whoever writes it.
CREATE OR REPLACE FUNCTION public.payout_profile_reset_on_change()
RETURNS TRIGGER
LANGUAGE plpgsql
SET search_path = public, pg_temp
AS $$
BEGIN
    IF NEW.member_id IS DISTINCT FROM OLD.member_id OR NEW.created_at IS DISTINCT FROM OLD.created_at THEN
        RAISE EXCEPTION 'member_id and created_at of a payout profile are immutable'
            USING ERRCODE = 'restrict_violation';
    END IF;
    IF NEW.legal_name IS DISTINCT FROM OLD.legal_name OR NEW.kra_pin IS DISTINCT FROM OLD.kra_pin THEN
        NEW.kyc_status := 'pending';
        NEW.kyc_decided_by := NULL;
        NEW.kyc_decided_at := NULL;
        NEW.kyc_note := NULL;
    END IF;
    NEW.updated_at := now();
    RETURN NEW;
END;
$$;
DROP TRIGGER IF EXISTS trg_payout_profile_reset_on_change ON public.member_payout_profile;
CREATE TRIGGER trg_payout_profile_reset_on_change
    BEFORE UPDATE ON public.member_payout_profile
    FOR EACH ROW EXECUTE FUNCTION public.payout_profile_reset_on_change();

-- ------------------------------------------------------------------------------
-- 3. payout_destination (one per member, versioned, erasable)
-- ------------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.payout_destination (
    member_id       UUID        PRIMARY KEY REFERENCES public.member(id) ON DELETE RESTRICT,
    method          TEXT        NOT NULL,
    phone           TEXT,
    bank_name       TEXT,
    account_number  TEXT,
    account_name    TEXT,
    version         INT         NOT NULL DEFAULT 1,
    changed_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
    created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
    CONSTRAINT payout_destination_method_valid CHECK (method IN ('mpesa', 'bank')),
    CONSTRAINT payout_destination_fields CHECK (
        (method = 'mpesa' AND phone ~ '^254[17][0-9]{8}$'
            AND bank_name IS NULL AND account_number IS NULL AND account_name IS NULL)
        OR (method = 'bank' AND phone IS NULL
            AND char_length(bank_name) BETWEEN 2 AND 100 AND bank_name = btrim(bank_name)
            AND account_number ~ '^[0-9A-Z]{4,34}$'
            AND char_length(account_name) BETWEEN 2 AND 140 AND account_name = btrim(account_name))),
    CONSTRAINT payout_destination_version_positive CHECK (version >= 1)
);
CREATE INDEX IF NOT EXISTS payout_destination_phone_idx ON public.payout_destination (phone) WHERE phone IS NOT NULL;
CREATE INDEX IF NOT EXISTS payout_destination_account_idx ON public.payout_destination (account_number) WHERE account_number IS NOT NULL;

ALTER TABLE public.payout_destination ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.payout_destination FROM PUBLIC, anon, authenticated, service_role;
GRANT SELECT ON public.payout_destination TO authenticated;
DROP POLICY IF EXISTS payout_destination_select_own ON public.payout_destination;
CREATE POLICY payout_destination_select_own ON public.payout_destination
    FOR SELECT TO authenticated USING (member_id = public.current_member_id());
DROP POLICY IF EXISTS payout_destination_select_admin ON public.payout_destination;
CREATE POLICY payout_destination_select_admin ON public.payout_destination
    FOR SELECT TO authenticated USING (public.is_admin());

-- ------------------------------------------------------------------------------
-- 4. redemption_request: snapshot, approval and payment columns
-- ------------------------------------------------------------------------------
ALTER TABLE public.redemption_request ADD COLUMN IF NOT EXISTS destination_method  TEXT;
ALTER TABLE public.redemption_request ADD COLUMN IF NOT EXISTS destination_hint    TEXT;
ALTER TABLE public.redemption_request ADD COLUMN IF NOT EXISTS destination_version INT;
ALTER TABLE public.redemption_request ADD COLUMN IF NOT EXISTS gross_amount        NUMERIC;
ALTER TABLE public.redemption_request ADD COLUMN IF NOT EXISTS tax_rate            NUMERIC;
ALTER TABLE public.redemption_request ADD COLUMN IF NOT EXISTS tax_withheld        NUMERIC;
ALTER TABLE public.redemption_request ADD COLUMN IF NOT EXISTS net_amount          NUMERIC;
ALTER TABLE public.redemption_request ADD COLUMN IF NOT EXISTS approved_by         UUID REFERENCES public.member(id) ON DELETE RESTRICT;
ALTER TABLE public.redemption_request ADD COLUMN IF NOT EXISTS approved_at         TIMESTAMPTZ;
ALTER TABLE public.redemption_request ADD COLUMN IF NOT EXISTS payment_reference   TEXT;

ALTER TABLE public.redemption_request DROP CONSTRAINT IF EXISTS redemption_request_snapshot_complete;
ALTER TABLE public.redemption_request ADD CONSTRAINT redemption_request_snapshot_complete CHECK (
    (destination_method IS NULL AND destination_hint IS NULL AND destination_version IS NULL
        AND gross_amount IS NULL AND tax_rate IS NULL AND tax_withheld IS NULL AND net_amount IS NULL)
    OR (destination_method IN ('mpesa', 'bank') AND destination_hint IS NOT NULL AND destination_version >= 1
        AND gross_amount > 0 AND gross_amount = trunc(gross_amount)
        AND tax_rate >= 0 AND tax_rate <= 0.3
        AND tax_withheld >= 0 AND tax_withheld = trunc(tax_withheld)
        AND net_amount = gross_amount - tax_withheld AND net_amount >= 0
        AND gross_amount = fiat_value));

ALTER TABLE public.redemption_request DROP CONSTRAINT IF EXISTS redemption_request_not_self_approved;
ALTER TABLE public.redemption_request ADD CONSTRAINT redemption_request_not_self_approved
    CHECK (approved_by IS NULL OR approved_by <> member_id);

ALTER TABLE public.redemption_request DROP CONSTRAINT IF EXISTS redemption_request_approval_pair;
ALTER TABLE public.redemption_request ADD CONSTRAINT redemption_request_approval_pair
    CHECK ((approved_by IS NULL) = (approved_at IS NULL));

ALTER TABLE public.redemption_request DROP CONSTRAINT IF EXISTS redemption_request_paid_complete;
ALTER TABLE public.redemption_request ADD CONSTRAINT redemption_request_paid_complete
    CHECK (status <> 'paid' OR gross_amount IS NULL
           OR (payment_reference IS NOT NULL AND approved_by IS NOT NULL));

ALTER TABLE public.redemption_request DROP CONSTRAINT IF EXISTS redemption_request_payment_reference_format;
ALTER TABLE public.redemption_request ADD CONSTRAINT redemption_request_payment_reference_format
    CHECK (payment_reference IS NULL OR payment_reference ~ '^[A-Z0-9][A-Z0-9/-]{5,39}$');

CREATE UNIQUE INDEX IF NOT EXISTS redemption_request_payment_reference_key
    ON public.redemption_request (payment_reference) WHERE payment_reference IS NOT NULL;
CREATE INDEX IF NOT EXISTS redemption_request_approved_at_idx
    ON public.redemption_request (approved_at) WHERE approved_at IS NOT NULL;

COMMENT ON COLUMN public.redemption_request.destination_hint IS
    'Masked payout destination at request time (no full number). The full destination lives in payout_destination.';
COMMENT ON COLUMN public.redemption_request.gross_amount IS
    'Whole currency units paid before tax (= fiat_value). NULL on legacy rows, which can only be rejected.';

-- The lifecycle trigger: snapshot immutable, approval and reference write-once.
CREATE OR REPLACE FUNCTION public.enforce_redemption_lifecycle()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
BEGIN
    -- Immutable financial, attribution and snapshot columns.
    IF NEW.member_id             IS DISTINCT FROM OLD.member_id
       OR NEW.points_deducted    IS DISTINCT FROM OLD.points_deducted
       OR NEW.fiat_value         IS DISTINCT FROM OLD.fiat_value
       OR NEW.currency           IS DISTINCT FROM OLD.currency
       OR NEW.metadata           IS DISTINCT FROM OLD.metadata
       OR NEW.created_at         IS DISTINCT FROM OLD.created_at
       OR NEW.destination_method IS DISTINCT FROM OLD.destination_method
       OR NEW.destination_hint   IS DISTINCT FROM OLD.destination_hint
       OR NEW.destination_version IS DISTINCT FROM OLD.destination_version
       OR NEW.gross_amount       IS DISTINCT FROM OLD.gross_amount
       OR NEW.tax_rate           IS DISTINCT FROM OLD.tax_rate
       OR NEW.tax_withheld       IS DISTINCT FROM OLD.tax_withheld
       OR NEW.net_amount         IS DISTINCT FROM OLD.net_amount THEN
        RAISE EXCEPTION
            'Redemption financial columns are immutable. Create a new request instead.'
            USING ERRCODE = 'restrict_violation';
    END IF;

    -- The approval is written once, by the pending → processing transition.
    IF (NEW.approved_by IS DISTINCT FROM OLD.approved_by OR NEW.approved_at IS DISTINCT FROM OLD.approved_at)
       AND NOT (OLD.approved_by IS NULL AND OLD.status = 'pending' AND NEW.status = 'processing') THEN
        RAISE EXCEPTION 'A redemption approval is written once, when the request moves to processing'
            USING ERRCODE = 'restrict_violation';
    END IF;

    -- The payment reference is written once, by the processing → paid transition.
    IF NEW.payment_reference IS DISTINCT FROM OLD.payment_reference
       AND NOT (OLD.payment_reference IS NULL AND OLD.status = 'processing' AND NEW.status = 'paid') THEN
        RAISE EXCEPTION 'A payment reference is written once, when the request is marked paid'
            USING ERRCODE = 'restrict_violation';
    END IF;

    IF NEW.status IS DISTINCT FROM OLD.status THEN
        -- One-way: paid always follows an approval (processing).
        IF NOT (
            OLD.status = 'pending'       AND NEW.status IN ('processing', 'rejected')
            OR OLD.status = 'processing' AND NEW.status IN ('paid', 'rejected')
        ) THEN
            RAISE EXCEPTION
                'Invalid redemption status transition % -> %', OLD.status, NEW.status
                USING ERRCODE = 'restrict_violation';
        END IF;

        IF NEW.decided_at IS NULL OR NEW.decided_by IS NULL THEN
            RAISE EXCEPTION
                'Status change to % requires decided_at and decided_by', NEW.status
                USING ERRCODE = 'restrict_violation';
        END IF;

        IF NEW.status = 'processing' AND (NEW.approved_by IS NULL OR NEW.gross_amount IS NULL) THEN
            RAISE EXCEPTION 'Only a request with a payout snapshot can be approved, and only with an approver'
                USING ERRCODE = 'restrict_violation';
        END IF;

        IF NEW.status = 'paid' AND (NEW.payment_reference IS NULL OR NEW.approved_by IS NULL) THEN
            RAISE EXCEPTION 'A paid request needs its approval and a payment reference'
                USING ERRCODE = 'restrict_violation';
        END IF;
    END IF;

    RETURN NEW;
END;
$$;

-- ------------------------------------------------------------------------------
-- 5. payout_tax_record (7-year retention, immutable)
-- ------------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.payout_tax_record (
    request_id         UUID        PRIMARY KEY REFERENCES public.redemption_request(id) ON DELETE RESTRICT,
    member_id          UUID        NOT NULL REFERENCES public.member(id) ON DELETE RESTRICT,
    legal_name         TEXT        NOT NULL,
    kra_pin            TEXT        NOT NULL,
    currency           TEXT        NOT NULL,
    gross_amount       NUMERIC     NOT NULL CHECK (gross_amount > 0),
    tax_rate           NUMERIC     NOT NULL CHECK (tax_rate >= 0 AND tax_rate <= 0.3),
    tax_withheld       NUMERIC     NOT NULL CHECK (tax_withheld >= 0),
    net_amount         NUMERIC     NOT NULL,
    destination_method TEXT        NOT NULL,
    destination_hint   TEXT        NOT NULL,
    payment_reference  TEXT        NOT NULL UNIQUE,
    approved_by        UUID        NOT NULL REFERENCES public.member(id) ON DELETE RESTRICT,
    approved_at        TIMESTAMPTZ NOT NULL,
    paid_by            UUID        NOT NULL REFERENCES public.member(id) ON DELETE RESTRICT,
    paid_at            TIMESTAMPTZ NOT NULL DEFAULT now(),
    CONSTRAINT payout_tax_record_net CHECK (net_amount = gross_amount - tax_withheld),
    CONSTRAINT payout_tax_record_not_self CHECK (approved_by <> member_id AND paid_by <> member_id)
);
CREATE INDEX IF NOT EXISTS payout_tax_record_paid_at_idx ON public.payout_tax_record (paid_at);

ALTER TABLE public.payout_tax_record ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.payout_tax_record FROM PUBLIC, anon, authenticated, service_role;
GRANT SELECT ON public.payout_tax_record TO authenticated;
DROP POLICY IF EXISTS payout_tax_record_select_admin ON public.payout_tax_record;
CREATE POLICY payout_tax_record_select_admin ON public.payout_tax_record
    FOR SELECT TO authenticated USING (public.is_admin());

-- UPDATE and TRUNCATE never; DELETE only after the 7-year retention, for every
-- role (owner included).
CREATE OR REPLACE FUNCTION public.payout_tax_record_guard()
RETURNS TRIGGER
LANGUAGE plpgsql
SET search_path = public, pg_temp
AS $$
BEGIN
    IF TG_OP = 'DELETE' AND OLD.paid_at < now() - interval '7 years' THEN
        RETURN OLD;
    END IF;
    RAISE EXCEPTION 'Payout tax records are kept unchanged for 7 years'
        USING ERRCODE = 'restrict_violation';
END;
$$;
DROP TRIGGER IF EXISTS trg_payout_tax_record_guard ON public.payout_tax_record;
CREATE TRIGGER trg_payout_tax_record_guard
    BEFORE UPDATE OR DELETE ON public.payout_tax_record
    FOR EACH ROW EXECUTE FUNCTION public.payout_tax_record_guard();
DROP TRIGGER IF EXISTS trg_payout_tax_record_no_truncate ON public.payout_tax_record;
CREATE TRIGGER trg_payout_tax_record_no_truncate
    BEFORE TRUNCATE ON public.payout_tax_record
    FOR EACH STATEMENT EXECUTE FUNCTION public.enforce_immutable();

CREATE OR REPLACE FUNCTION public.payout_tax_record_purge()
RETURNS INT
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
    v_n INT;
BEGIN
    DELETE FROM public.payout_tax_record WHERE paid_at < now() - interval '7 years';
    GET DIAGNOSTICS v_n = ROW_COUNT;
    RETURN v_n;
END;
$$;

DO $$
BEGIN
    IF EXISTS (SELECT 1 FROM pg_extension WHERE extname = 'pg_cron') THEN
        PERFORM cron.schedule('payout-tax-record-purge', '23 4 1 * *', 'SELECT public.payout_tax_record_purge()');
    ELSE
        RAISE WARNING 'pg_cron unavailable: payout_tax_record_purge() is not scheduled';
    END IF;
END $$;

-- ------------------------------------------------------------------------------
-- 6. Outbox kind + rules
-- ------------------------------------------------------------------------------
ALTER TABLE public.outbox_job DROP CONSTRAINT IF EXISTS outbox_job_kind_valid;
ALTER TABLE public.outbox_job ADD CONSTRAINT outbox_job_kind_valid
    CHECK (kind IN ('crm.create_opportunity', 'crm.push_standing', 'email.invitation',
                    'email.payout_destination_changed'));

ALTER TABLE public.rule_config DROP CONSTRAINT IF EXISTS rule_config_key_valid;
ALTER TABLE public.rule_config ADD CONSTRAINT rule_config_key_valid CHECK (key = ANY (ARRAY[
    'reward_percentages'::text, 'currency_default'::text, 'score_decay'::text,
    'cash_redemption'::text, 'practice_groups'::text, 'reward_maturity'::text,
    'payout_controls'::text, 'payout_tax'::text]));

DO $$
BEGIN
    IF NOT EXISTS (SELECT 1 FROM public.rule_config WHERE key = 'payout_controls' AND is_active) THEN
        INSERT INTO public.rule_config (key, value, is_active)
        VALUES ('payout_controls', jsonb_build_object(
            'paused', true,
            'max_per_payout', 50000,
            'max_per_member_day', 100000,
            'max_global_day', 500000,
            'destination_freeze_hours', 72), true);
    END IF;
    IF NOT EXISTS (SELECT 1 FROM public.rule_config WHERE key = 'payout_tax' AND is_active) THEN
        INSERT INTO public.rule_config (key, value, is_active)
        VALUES ('payout_tax', jsonb_build_object('withholding_rate', 0, 'threshold', 0), true);
    END IF;
END $$;

-- ------------------------------------------------------------------------------
-- 7. update_rule_config: validation for the two new keys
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
    v_day   JSONB;
    v_ok    BOOLEAN;
    v_k     TEXT;
BEGIN
    PERFORM public.require_gateway_request();  -- Phase 6 (20261113000000)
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
                     'practice_groups', 'reward_maturity', 'payout_controls', 'payout_tax') THEN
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
    ELSIF p_key = 'payout_controls' THEN
        IF jsonb_typeof(p_value) <> 'object'
           OR EXISTS (SELECT 1 FROM jsonb_object_keys(p_value) k
                       WHERE k NOT IN ('paused', 'max_per_payout', 'max_per_member_day',
                                       'max_global_day', 'destination_freeze_hours'))
           OR jsonb_typeof(p_value->'paused') IS DISTINCT FROM 'boolean' THEN
            RAISE EXCEPTION
                'payout_controls must be {paused, max_per_payout, max_per_member_day, max_global_day, destination_freeze_hours}'
                USING ERRCODE = 'invalid_parameter_value';
        END IF;
        FOREACH v_k IN ARRAY ARRAY['max_per_payout', 'max_per_member_day', 'max_global_day',
                                   'destination_freeze_hours'] LOOP
            IF jsonb_typeof(p_value->v_k) IS DISTINCT FROM 'number'
               OR (p_value->>v_k)::numeric <> trunc((p_value->>v_k)::numeric)
               OR NOT (p_value->>v_k)::numeric BETWEEN 1 AND 1000000000 THEN
                RAISE EXCEPTION 'payout_controls.% must be a whole number from 1 to 1000000000', v_k
                    USING ERRCODE = 'invalid_parameter_value';
            END IF;
        END LOOP;
        IF NOT ((p_value->>'max_per_payout')::numeric <= (p_value->>'max_per_member_day')::numeric
                AND (p_value->>'max_per_member_day')::numeric <= (p_value->>'max_global_day')::numeric) THEN
            RAISE EXCEPTION
                'payout_controls needs max_per_payout <= max_per_member_day <= max_global_day'
                USING ERRCODE = 'invalid_parameter_value';
        END IF;
        IF NOT (p_value->>'destination_freeze_hours')::numeric BETWEEN 24 AND 168 THEN
            RAISE EXCEPTION 'payout_controls.destination_freeze_hours must be from 24 to 168'
                USING ERRCODE = 'invalid_parameter_value';
        END IF;
    ELSIF p_key = 'payout_tax' THEN
        IF jsonb_typeof(p_value) <> 'object'
           OR EXISTS (SELECT 1 FROM jsonb_object_keys(p_value) k
                       WHERE k NOT IN ('withholding_rate', 'threshold'))
           OR jsonb_typeof(p_value->'withholding_rate') IS DISTINCT FROM 'number'
           OR jsonb_typeof(p_value->'threshold') IS DISTINCT FROM 'number' THEN
            RAISE EXCEPTION 'payout_tax must be {withholding_rate, threshold}'
                USING ERRCODE = 'invalid_parameter_value';
        END IF;
        IF NOT (p_value->>'withholding_rate')::numeric BETWEEN 0 AND 0.3
           OR (p_value->>'withholding_rate')::numeric <> round((p_value->>'withholding_rate')::numeric, 4) THEN
            RAISE EXCEPTION 'payout_tax.withholding_rate must be from 0 to 0.3 with at most 4 decimals'
                USING ERRCODE = 'invalid_parameter_value';
        END IF;
        IF (p_value->>'threshold')::numeric < 0
           OR (p_value->>'threshold')::numeric <> trunc((p_value->>'threshold')::numeric) THEN
            RAISE EXCEPTION 'payout_tax.threshold must be a whole, non-negative amount'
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

-- ------------------------------------------------------------------------------
-- 8. Member RPCs: profile and destination
-- ------------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.set_payout_profile(p_legal_name TEXT, p_kra_pin TEXT)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
    v_member UUID;
    v_name   TEXT := regexp_replace(btrim(coalesce(p_legal_name, '')), '\s+', ' ', 'g');
    v_pin    TEXT := upper(regexp_replace(coalesce(p_kra_pin, ''), '\s', '', 'g'));
    v_old    public.member_payout_profile%ROWTYPE;
    v_row    public.member_payout_profile%ROWTYPE;
BEGIN
    PERFORM public.require_gateway_request();
    SELECT id INTO v_member FROM public.member WHERE auth_id = auth.uid() AND status = 'active';
    IF v_member IS NULL THEN
        RAISE EXCEPTION 'No active member record found for this user' USING ERRCODE = 'insufficient_privilege';
    END IF;
    IF char_length(v_name) NOT BETWEEN 2 AND 140 OR v_name ~ '[[:cntrl:]]' THEN
        RAISE EXCEPTION 'Enter your full legal name as it appears on your ID (2 to 140 characters)'
            USING ERRCODE = 'invalid_parameter_value';
    END IF;
    IF v_pin !~ '^[AP][0-9]{9}[A-Z]$' THEN
        RAISE EXCEPTION 'Enter a KRA PIN such as A012345678Z (a letter, nine digits, a letter)'
            USING ERRCODE = 'invalid_parameter_value';
    END IF;

    SELECT * INTO v_old FROM public.member_payout_profile WHERE member_id = v_member FOR UPDATE;
    IF FOUND AND v_old.legal_name = v_name AND v_old.kra_pin = v_pin THEN
        RETURN jsonb_build_object('status', 'unchanged', 'kyc_status', v_old.kyc_status);
    END IF;

    INSERT INTO public.member_payout_profile (member_id, legal_name, kra_pin)
    VALUES (v_member, v_name, v_pin)
    ON CONFLICT (member_id) DO UPDATE SET legal_name = EXCLUDED.legal_name, kra_pin = EXCLUDED.kra_pin
    RETURNING * INTO v_row;

    RETURN jsonb_build_object('status', 'saved', 'kyc_status', v_row.kyc_status);
END;
$$;

CREATE OR REPLACE FUNCTION public.set_payout_destination(
    p_method TEXT,
    p_phone TEXT DEFAULT NULL,
    p_bank_name TEXT DEFAULT NULL,
    p_account_number TEXT DEFAULT NULL,
    p_account_name TEXT DEFAULT NULL)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
    v_member  UUID;
    v_phone   TEXT;
    v_bank    TEXT;
    v_account TEXT;
    v_holder  TEXT;
    v_old     public.payout_destination%ROWTYPE;
    v_row     public.payout_destination%ROWTYPE;
    v_freeze  NUMERIC;
    v_open    INT;
BEGIN
    PERFORM public.require_gateway_request();
    SELECT id INTO v_member FROM public.member WHERE auth_id = auth.uid() AND status = 'active';
    IF v_member IS NULL THEN
        RAISE EXCEPTION 'No active member record found for this user' USING ERRCODE = 'insufficient_privilege';
    END IF;

    IF p_method = 'mpesa' THEN
        v_phone := public.normalize_ke_phone(p_phone);
    ELSIF p_method = 'bank' THEN
        v_bank    := regexp_replace(btrim(coalesce(p_bank_name, '')), '\s+', ' ', 'g');
        v_account := upper(regexp_replace(coalesce(p_account_number, ''), '[\s-]', '', 'g'));
        v_holder  := regexp_replace(btrim(coalesce(p_account_name, '')), '\s+', ' ', 'g');
        IF char_length(v_bank) NOT BETWEEN 2 AND 100 OR v_bank ~ '[[:cntrl:]]' THEN
            RAISE EXCEPTION 'Enter the bank name (2 to 100 characters)' USING ERRCODE = 'invalid_parameter_value';
        END IF;
        IF v_account !~ '^[0-9A-Z]{4,34}$' THEN
            RAISE EXCEPTION 'Enter the account number (4 to 34 letters or digits)' USING ERRCODE = 'invalid_parameter_value';
        END IF;
        IF char_length(v_holder) NOT BETWEEN 2 AND 140 OR v_holder ~ '[[:cntrl:]]' THEN
            RAISE EXCEPTION 'Enter the name on the account (2 to 140 characters)' USING ERRCODE = 'invalid_parameter_value';
        END IF;
    ELSE
        RAISE EXCEPTION 'Payout method must be mpesa or bank' USING ERRCODE = 'invalid_parameter_value';
    END IF;

    -- Same lock as request_redemption: a destination change and a request of
    -- this member never interleave.
    PERFORM pg_advisory_xact_lock(hashtextextended('redemption:' || v_member::text, 0));

    SELECT * INTO v_old FROM public.payout_destination WHERE member_id = v_member FOR UPDATE;
    IF FOUND AND v_old.method = p_method
       AND v_old.phone IS NOT DISTINCT FROM v_phone
       AND v_old.bank_name IS NOT DISTINCT FROM v_bank
       AND v_old.account_number IS NOT DISTINCT FROM v_account
       AND v_old.account_name IS NOT DISTINCT FROM v_holder THEN
        v_row := v_old;
    ELSE
        INSERT INTO public.payout_destination (member_id, method, phone, bank_name, account_number, account_name)
        VALUES (v_member, p_method, v_phone, v_bank, v_account, v_holder)
        ON CONFLICT (member_id) DO UPDATE SET
            method = EXCLUDED.method, phone = EXCLUDED.phone, bank_name = EXCLUDED.bank_name,
            account_number = EXCLUDED.account_number, account_name = EXCLUDED.account_name,
            version = public.payout_destination.version + 1, changed_at = now()
        RETURNING * INTO v_row;

        PERFORM public.outbox_enqueue('email.payout_destination_changed',
            'payout-destination:' || v_member || ':' || v_row.version,
            jsonb_build_object('member_id', v_member, 'version', v_row.version));
    END IF;

    SELECT (value->>'destination_freeze_hours')::numeric INTO v_freeze
      FROM public.rule_config WHERE key = 'payout_controls' AND is_active LIMIT 1;
    SELECT count(*) INTO v_open FROM public.redemption_request
     WHERE member_id = v_member AND status IN ('pending', 'processing')
       AND destination_version IS DISTINCT FROM v_row.version;

    RETURN jsonb_build_object(
        'status', CASE WHEN v_row.version IS NOT DISTINCT FROM v_old.version THEN 'unchanged' ELSE 'saved' END,
        'method', v_row.method,
        'destination_hint', public.payout_destination_hint(v_row.method, v_row.phone, v_row.bank_name, v_row.account_number),
        'version', v_row.version,
        'changed_at', v_row.changed_at,
        'payouts_available_at', v_row.changed_at + make_interval(hours => coalesce(v_freeze, 72)::int),
        'open_requests_affected', v_open);
END;
$$;

-- ------------------------------------------------------------------------------
-- 9. Admin RPC: verify a payout profile (never your own)
-- ------------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.verify_payout_profile(p_member_id UUID, p_decision TEXT, p_note TEXT DEFAULT NULL)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
    v_admin UUID;
    v_row   public.member_payout_profile%ROWTYPE;
    v_note  TEXT := nullif(btrim(coalesce(p_note, '')), '');
BEGIN
    PERFORM public.require_gateway_request();
    SELECT id INTO v_admin FROM public.member WHERE auth_id = auth.uid() AND status = 'active';
    IF v_admin IS NULL OR NOT public.is_admin() THEN
        RAISE EXCEPTION 'Not authorized: only administrators can verify payout profiles'
            USING ERRCODE = 'insufficient_privilege';
    END IF;
    IF p_decision IS NULL OR p_decision NOT IN ('verified', 'rejected') THEN
        RAISE EXCEPTION 'Decision must be verified or rejected' USING ERRCODE = 'invalid_parameter_value';
    END IF;
    IF v_note IS NOT NULL AND char_length(v_note) > 1000 THEN
        RAISE EXCEPTION 'The note is limited to 1000 characters' USING ERRCODE = 'invalid_parameter_value';
    END IF;

    SELECT * INTO v_row FROM public.member_payout_profile WHERE member_id = p_member_id FOR UPDATE;
    IF NOT FOUND THEN
        RAISE EXCEPTION 'Payout profile not found' USING ERRCODE = 'no_data_found';
    END IF;
    -- Maker-checker (§9.4).
    IF p_member_id = v_admin THEN
        RAISE EXCEPTION 'Another administrator must verify your own payout profile'
            USING ERRCODE = 'insufficient_privilege';
    END IF;
    -- verified only from pending; rejected from pending or verified (revocation).
    IF v_row.kyc_status = p_decision OR (p_decision = 'verified' AND v_row.kyc_status <> 'pending') THEN
        RAISE EXCEPTION 'This payout profile is already %', v_row.kyc_status USING ERRCODE = 'restrict_violation';
    END IF;

    UPDATE public.member_payout_profile
       SET kyc_status = p_decision, kyc_decided_by = v_admin, kyc_decided_at = now(), kyc_note = v_note
     WHERE member_id = p_member_id;

    RETURN jsonb_build_object('success', true, 'member_id', p_member_id, 'kyc_status', p_decision,
                              'decided_by', v_admin);
END;
$$;

-- ------------------------------------------------------------------------------
-- 10. request_redemption: saved destination, caps, pause, tax snapshot
-- ------------------------------------------------------------------------------
DROP FUNCTION IF EXISTS public.request_redemption(NUMERIC, TEXT, JSONB);

CREATE OR REPLACE FUNCTION public.request_redemption(request_amount NUMERIC, currency_code TEXT DEFAULT NULL)
RETURNS JSONB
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
    v_controls         JSONB;
    v_tax              JSONB;
    v_dest             public.payout_destination%ROWTYPE;
    v_available_at     TIMESTAMPTZ;
    v_day_start        TIMESTAMPTZ;
    v_member_today     NUMERIC;
    v_rate             NUMERIC;
    v_tax_withheld     NUMERIC;
    v_hint             TEXT;
BEGIN
    PERFORM public.require_gateway_request();  -- Phase 6 (20261113000000)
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

    -- Serialize redemption requests (and destination changes) per member.
    PERFORM pg_advisory_xact_lock(
        hashtextextended('redemption:' || v_caller_member_id::text, 0));

    SELECT value INTO v_controls FROM public.rule_config WHERE key = 'payout_controls' AND is_active LIMIT 1;
    SELECT value INTO v_tax FROM public.rule_config WHERE key = 'payout_tax' AND is_active LIMIT 1;
    IF v_controls IS NULL OR v_tax IS NULL THEN
        RAISE EXCEPTION 'Payouts are not configured yet. Please try again later.'
            USING ERRCODE = 'invalid_parameter_value';
    END IF;
    IF (v_controls->>'paused')::boolean THEN
        RAISE EXCEPTION 'Payouts are paused at the moment. Your balance is safe; please try again later.'
            USING ERRCODE = 'invalid_parameter_value';
    END IF;

    IF NOT EXISTS (SELECT 1 FROM public.member_payout_profile WHERE member_id = v_caller_member_id) THEN
        RAISE EXCEPTION 'Add your legal name and KRA PIN before requesting a payout'
            USING ERRCODE = 'invalid_parameter_value';
    END IF;
    SELECT * INTO v_dest FROM public.payout_destination WHERE member_id = v_caller_member_id;
    IF NOT FOUND THEN
        RAISE EXCEPTION 'Add a payout destination before requesting a payout'
            USING ERRCODE = 'invalid_parameter_value';
    END IF;
    v_available_at := v_dest.changed_at
        + make_interval(hours => coalesce((v_controls->>'destination_freeze_hours')::int, 72));
    IF v_available_at > now() THEN
        RAISE EXCEPTION 'Your payout destination changed recently. Payouts resume at % (East Africa Time).',
            to_char(v_available_at AT TIME ZONE 'Africa/Nairobi', 'YYYY-MM-DD HH24:MI')
            USING ERRCODE = 'invalid_parameter_value';
    END IF;

    -- Authoritative available balance (AGENTS.md §5.4).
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

    v_fiat_value := round(request_amount * v_conversion_rate, 4);
    IF v_fiat_value <> trunc(v_fiat_value) THEN
        RAISE EXCEPTION 'Payouts are made in whole % amounts: % points convert to % %. Choose an amount that converts to a whole number.',
            v_currency, request_amount, v_fiat_value, v_currency
            USING ERRCODE = 'invalid_parameter_value';
    END IF;

    IF v_fiat_value > (v_controls->>'max_per_payout')::numeric THEN
        RAISE EXCEPTION 'A single payout is limited to % %', (v_controls->>'max_per_payout')::numeric, v_currency
            USING ERRCODE = 'invalid_parameter_value';
    END IF;

    v_day_start := date_trunc('day', now() AT TIME ZONE 'Africa/Nairobi') AT TIME ZONE 'Africa/Nairobi';
    SELECT COALESCE(SUM(fiat_value), 0) INTO v_member_today
      FROM public.redemption_request
     WHERE member_id = v_caller_member_id AND status <> 'rejected' AND created_at >= v_day_start;
    IF v_member_today + v_fiat_value > (v_controls->>'max_per_member_day')::numeric THEN
        RAISE EXCEPTION 'Payout requests are limited to % % per day; % % remain today.',
            (v_controls->>'max_per_member_day')::numeric, v_currency,
            floor(greatest((v_controls->>'max_per_member_day')::numeric - v_member_today, 0))::bigint, v_currency
            USING ERRCODE = 'invalid_parameter_value';
    END IF;

    v_rate := coalesce((v_tax->>'withholding_rate')::numeric, 0);
    v_tax_withheld := CASE WHEN v_fiat_value > coalesce((v_tax->>'threshold')::numeric, 0)
                           THEN ceil(v_fiat_value * v_rate) ELSE 0 END;
    v_hint := public.payout_destination_hint(v_dest.method, v_dest.phone, v_dest.bank_name, v_dest.account_number);

    INSERT INTO public.redemption_request
        (member_id, points_deducted, fiat_value, currency, status, metadata,
         destination_method, destination_hint, destination_version,
         gross_amount, tax_rate, tax_withheld, net_amount)
    VALUES
        (v_caller_member_id, request_amount, v_fiat_value, v_currency, 'pending', '{}'::jsonb,
         v_dest.method, v_hint, v_dest.version,
         v_fiat_value, v_rate, v_tax_withheld, v_fiat_value - v_tax_withheld)
    RETURNING id INTO v_request_id;

    RETURN jsonb_build_object(
        'success', true,
        'request_id', v_request_id,
        'request_amount', request_amount,
        'points_deducted', request_amount,
        'fiat_value', v_fiat_value,
        'currency', v_currency,
        'status', 'pending',
        'gross_amount', v_fiat_value,
        'tax_withheld', v_tax_withheld,
        'net_amount', v_fiat_value - v_tax_withheld,
        'destination_hint', v_hint
    );
END;
$$;

-- ------------------------------------------------------------------------------
-- 11. process_redemption_request: approval checks, payment reference, tax record
-- ------------------------------------------------------------------------------
DROP FUNCTION IF EXISTS public.process_redemption_request(UUID, TEXT, TEXT);

CREATE OR REPLACE FUNCTION public.process_redemption_request(
    p_request_id UUID,
    p_status TEXT,
    p_reason TEXT DEFAULT NULL,
    p_payment_reference TEXT DEFAULT NULL)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
    v_caller_member_id UUID;
    v_req              public.redemption_request%ROWTYPE;
    v_controls         JSONB;
    v_profile          public.member_payout_profile%ROWTYPE;
    v_dest             public.payout_destination%ROWTYPE;
    v_day_start        TIMESTAMPTZ;
    v_global_today     NUMERIC;
    v_ref              TEXT := upper(btrim(coalesce(p_payment_reference, '')));
BEGIN
    PERFORM public.require_gateway_request();  -- Phase 6 (20261113000000)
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

    IF p_status IS NULL OR p_status NOT IN ('processing', 'paid', 'rejected') THEN
        RAISE EXCEPTION 'Target status must be processing, paid, or rejected'
            USING ERRCODE = 'invalid_parameter_value';
    END IF;

    -- Locked: concurrent decisions on one request serialize; the second sees
    -- the first's status and gets 23001 below.
    SELECT * INTO v_req FROM public.redemption_request WHERE id = p_request_id FOR UPDATE;
    IF NOT FOUND THEN
        RAISE EXCEPTION 'Redemption request not found' USING ERRCODE = 'no_data_found';
    END IF;

    -- Maker-checker (§9.4): the requester never decides their own payout.
    IF v_req.member_id = v_caller_member_id THEN
        RAISE EXCEPTION 'Another administrator must decide your own redemption request'
            USING ERRCODE = 'insufficient_privilege';
    END IF;

    IF v_req.status IN ('paid', 'rejected')
       OR (v_req.status = 'processing' AND p_status = 'processing')
       OR (v_req.status = 'pending' AND p_status = 'paid') THEN
        RAISE EXCEPTION 'Request % cannot move from % to %', p_request_id, v_req.status, p_status
            USING ERRCODE = 'restrict_violation';
    END IF;

    IF p_status = 'rejected' THEN
        UPDATE public.redemption_request
           SET status = 'rejected', decided_at = now(), decided_by = v_caller_member_id, decided_reason = p_reason
         WHERE id = p_request_id;
        RETURN jsonb_build_object('success', true, 'request_id', p_request_id, 'status', 'rejected',
                                  'decided_by', v_caller_member_id);
    END IF;

    -- processing (the approval) and paid move money: every check again.
    IF v_req.gross_amount IS NULL THEN
        RAISE EXCEPTION 'This request predates payout profiles. Reject it and ask the member to request again.'
            USING ERRCODE = 'invalid_parameter_value';
    END IF;
    SELECT value INTO v_controls FROM public.rule_config WHERE key = 'payout_controls' AND is_active LIMIT 1;
    IF v_controls IS NULL OR (v_controls->>'paused')::boolean THEN
        RAISE EXCEPTION 'Payouts are paused. Unpause payout_controls before approving or paying.'
            USING ERRCODE = 'invalid_parameter_value';
    END IF;
    SELECT * INTO v_profile FROM public.member_payout_profile WHERE member_id = v_req.member_id;
    IF NOT FOUND OR v_profile.kyc_status <> 'verified' THEN
        RAISE EXCEPTION 'The member''s legal name and KRA PIN are not verified yet'
            USING ERRCODE = 'invalid_parameter_value';
    END IF;
    SELECT * INTO v_dest FROM public.payout_destination WHERE member_id = v_req.member_id;
    IF NOT FOUND OR v_dest.version <> v_req.destination_version THEN
        RAISE EXCEPTION 'The member changed their payout destination after this request. Reject it; they can request again.'
            USING ERRCODE = 'invalid_parameter_value';
    END IF;
    IF v_dest.changed_at + make_interval(hours => coalesce((v_controls->>'destination_freeze_hours')::int, 72)) > now() THEN
        RAISE EXCEPTION 'The member''s payout destination is still in its waiting period'
            USING ERRCODE = 'invalid_parameter_value';
    END IF;

    IF p_status = 'processing' THEN
        -- Global daily cap over approvals (East Africa days), serialized.
        PERFORM pg_advisory_xact_lock(hashtextextended('payout-global-day', 0));
        v_day_start := date_trunc('day', now() AT TIME ZONE 'Africa/Nairobi') AT TIME ZONE 'Africa/Nairobi';
        SELECT COALESCE(SUM(gross_amount), 0) INTO v_global_today
          FROM public.redemption_request
         WHERE approved_at >= v_day_start AND status IN ('processing', 'paid');
        IF v_global_today + v_req.gross_amount > (v_controls->>'max_global_day')::numeric THEN
            RAISE EXCEPTION 'Today''s payout limit of % % is reached; % % remain. Approve it tomorrow or raise payout_controls.max_global_day.',
                (v_controls->>'max_global_day')::numeric, v_req.currency,
                floor(greatest((v_controls->>'max_global_day')::numeric - v_global_today, 0))::bigint, v_req.currency
                USING ERRCODE = 'invalid_parameter_value';
        END IF;

        UPDATE public.redemption_request
           SET status = 'processing', decided_at = now(), decided_by = v_caller_member_id,
               decided_reason = p_reason, approved_by = v_caller_member_id, approved_at = now()
         WHERE id = p_request_id;
        RETURN jsonb_build_object('success', true, 'request_id', p_request_id, 'status', 'processing',
                                  'decided_by', v_caller_member_id);
    END IF;

    -- paid
    IF v_ref !~ '^[A-Z0-9][A-Z0-9/-]{5,39}$' THEN
        RAISE EXCEPTION 'Enter the payment reference (the M-Pesa or bank transaction code, 6 to 40 letters or digits)'
            USING ERRCODE = 'invalid_parameter_value';
    END IF;

    UPDATE public.redemption_request
       SET status = 'paid', decided_at = now(), decided_by = v_caller_member_id,
           decided_reason = p_reason, payment_reference = v_ref
     WHERE id = p_request_id;

    INSERT INTO public.payout_tax_record
        (request_id, member_id, legal_name, kra_pin, currency, gross_amount, tax_rate, tax_withheld,
         net_amount, destination_method, destination_hint, payment_reference, approved_by, approved_at,
         paid_by, paid_at)
    VALUES
        (v_req.id, v_req.member_id, v_profile.legal_name, v_profile.kra_pin, v_req.currency,
         v_req.gross_amount, v_req.tax_rate, v_req.tax_withheld, v_req.net_amount,
         v_req.destination_method, v_req.destination_hint, v_ref, v_req.approved_by, v_req.approved_at,
         v_caller_member_id, now());

    RETURN jsonb_build_object('success', true, 'request_id', p_request_id, 'status', 'paid',
                              'decided_by', v_caller_member_id, 'payment_reference', v_ref);
END;
$$;

-- ------------------------------------------------------------------------------
-- 12. Worker context for the destination-change e-mail (crm_worker only)
-- ------------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.payout_destination_email_context(p_member_id UUID)
RETURNS JSONB
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
    v_r JSONB;
BEGIN
    SELECT jsonb_build_object(
               'member_id', m.id,
               'member_status', m.status,
               'email', coalesce(u.email, m.metadata->>'email'),
               'name', nullif(btrim(coalesce(m.metadata->>'full_name', '')), ''),
               'method', d.method,
               'destination_hint', public.payout_destination_hint(d.method, d.phone, d.bank_name, d.account_number),
               'version', d.version,
               'changed_at', d.changed_at,
               'payouts_available_at', d.changed_at + make_interval(hours => coalesce((
                   SELECT (value->>'destination_freeze_hours')::int FROM public.rule_config
                    WHERE key = 'payout_controls' AND is_active LIMIT 1), 72)))
      INTO v_r
      FROM public.member m
      JOIN public.payout_destination d ON d.member_id = m.id
      LEFT JOIN auth.users u ON u.id = m.auth_id
     WHERE m.id = p_member_id;
    IF v_r IS NULL THEN
        RAISE EXCEPTION 'payout destination not found' USING ERRCODE = 'no_data_found';
    END IF;
    RETURN v_r;
END;
$$;

-- ------------------------------------------------------------------------------
-- 13. Grants (Supabase default privileges: revoke everything first)
-- ------------------------------------------------------------------------------
REVOKE ALL ON FUNCTION public.normalize_ke_phone(TEXT) FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION public.payout_destination_hint(TEXT, TEXT, TEXT, TEXT) FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION public.payout_profile_reset_on_change() FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION public.payout_tax_record_guard() FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION public.payout_tax_record_purge() FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION public.enforce_redemption_lifecycle() FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION public.update_rule_config(TEXT, JSONB) FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION public.set_payout_profile(TEXT, TEXT) FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION public.set_payout_destination(TEXT, TEXT, TEXT, TEXT, TEXT) FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION public.verify_payout_profile(UUID, TEXT, TEXT) FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION public.request_redemption(NUMERIC, TEXT) FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION public.process_redemption_request(UUID, TEXT, TEXT, TEXT) FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION public.payout_destination_email_context(UUID) FROM PUBLIC, anon, authenticated, service_role;

GRANT EXECUTE ON FUNCTION public.update_rule_config(TEXT, JSONB) TO authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.set_payout_profile(TEXT, TEXT) TO authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.set_payout_destination(TEXT, TEXT, TEXT, TEXT, TEXT) TO authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.verify_payout_profile(UUID, TEXT, TEXT) TO authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.request_redemption(NUMERIC, TEXT) TO authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.process_redemption_request(UUID, TEXT, TEXT, TEXT) TO authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.payout_destination_email_context(UUID) TO crm_worker;
-- Pure, not SECURITY DEFINER: the gateway's reads mask destinations with the same function.
GRANT EXECUTE ON FUNCTION public.payout_destination_hint(TEXT, TEXT, TEXT, TEXT) TO authenticated;

NOTIFY pgrst, 'reload schema';
