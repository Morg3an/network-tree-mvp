-- =============================================================================
-- Payouts, stage 2: send approved payouts through IntaSend (M-Pesa B2C and
-- PesaLink bank transfers) instead of paying off-platform by hand. Stage 1
-- (20261118000000) stays as it is: approval by a second admin, the money
-- snapshot, the tax record. The manual "mark paid" path still works for a
-- request that was never sent through IntaSend.
--
--   payout_attempt          one row per send attempt of a `processing`
--                           request (admin SELECT only). It snapshots the
--                           channel (MPESA-B2C | PESALINK), bank code, net
--                           amount, destination version and hint, and the
--                           verified legal name + KRA PIN (the tax record is
--                           written from this snapshot). idempotency_key
--                           `nt-<request>-<n>` is sent as the transaction's
--                           idempotency_key and the batch_reference, so
--                           IntaSend refuses a second send of one attempt.
--                           Lifecycle (trigger payout_attempt_guard):
--                             queued  → sending | failed (admin cancel, or
--                                       the worker's re-check refused it)
--                             sending → sent | failed | unknown
--                             sent    → sent (status polled) | succeeded |
--                                       failed | unknown
--                             unknown → succeeded | failed (admin
--                                       resolution only)
--                             succeeded → succeeded (settlement / resolution
--                                       columns, write once)
--                             failed  terminal
--                           At most one attempt per request that is not
--                           `failed` (unique partial index): an attempt is
--                           never sent twice, a request is never sent twice.
--   redemption_request      trigger redemption_request_attempt_guard:
--                           → rejected is refused while an attempt is open
--                           (queued, sending, sent, unknown) or succeeded
--                           (money may have left); → paid is refused while
--                           an attempt is open, and with a succeeded attempt
--                           the payment_reference must be that attempt's.
--   outbox kinds            payout.dispatch {attempt_id} (dedupe
--                           payout-dispatch:<attempt>), payout.check
--                           {attempt_id} (dedupe payout-check:<attempt>).
--
-- Client RPCs (authenticated, gateway-only: PERFORM require_gateway_request()):
--   dispatch_payout(request_id, bank_code)          admin, never own request
--   resolve_payout_attempt(attempt_id, outcome, payment_reference, note)
--                                                   admin, never own request
-- Worker (crm_worker): payout_dispatch_context, payout_attempt_begin,
--   payout_attempt_send_result, payout_attempt_record_status,
--   payout_enqueue_checks.
-- Webhook (webhook_ingest): payout_webhook_nudge(tracking_id): a delivery
--   only queues a status query; it is never trusted on its own (IntaSend's
--   callbacks are not signed; the dashboard challenge is a shared string).
-- Owner only: payout_name_check, payout_settle_paid, payout_attempt_guard,
--   redemption_request_attempt_guard.
-- Nothing here is executable by anon (K4 unchanged).
--
-- Status codes (IntaSend send-money): transaction TS100 = success;
-- TF103/TF106/TC108 = failed; TF105 = unknown; everything else = in progress.
-- Batch BE111 (cancelled) and BF102 (failed) = failed. A TS100 is settled
-- (request → paid, payment_reference 'IS-' || transaction_id, tax record)
-- only when the account name IntaSend reports matches the verified legal
-- name (payout_name_check); otherwise the attempt waits for an admin's
-- resolve_payout_attempt(…, 'paid', …).
--
-- Detection query (read-only, after the push; expect 0 rows):
--   SELECT 'paid_ref_mismatch' AS kind, r.id FROM public.redemption_request r
--     JOIN public.payout_attempt a ON a.request_id = r.id AND a.status = 'succeeded'
--    WHERE r.status = 'paid' AND r.payment_reference IS DISTINCT FROM a.payment_reference
--   UNION ALL
--   SELECT 'rejected_after_send', r.id FROM public.redemption_request r
--     JOIN public.payout_attempt a ON a.request_id = r.id AND a.status <> 'failed'
--    WHERE r.status = 'rejected'
--   UNION ALL
--   SELECT 'self_dispatched', a.request_id FROM public.payout_attempt a
--     JOIN public.redemption_request r ON r.id = a.request_id
--    WHERE a.dispatched_by = r.member_id OR a.resolved_by = r.member_id
--   UNION ALL
--   SELECT 'ungated_rpc', NULL::uuid FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
--    WHERE n.nspname = 'public' AND p.proname IN ('dispatch_payout', 'resolve_payout_attempt')
--      AND pg_get_functiondef(p.oid) NOT LIKE '%require_gateway_request()%';
-- A hit means money moved, or could move, outside the maker-checker flow:
-- hand it to the owner, never "fix" it with UPDATE/DELETE.
--
-- Idempotent.
-- =============================================================================

-- ------------------------------------------------------------------------------
-- 1. payout_attempt
-- ------------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.payout_attempt (
    id                    UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    request_id            UUID NOT NULL REFERENCES public.redemption_request (id),
    attempt_no            INTEGER NOT NULL,
    provider              TEXT NOT NULL DEFAULT 'intasend',
    channel               TEXT NOT NULL,
    bank_code             TEXT,
    amount                NUMERIC NOT NULL,
    currency              TEXT NOT NULL,
    idempotency_key       TEXT NOT NULL,
    destination_version   INTEGER NOT NULL,
    destination_hint      TEXT NOT NULL,
    legal_name            TEXT NOT NULL,
    kra_pin               TEXT NOT NULL,
    dispatched_by         UUID NOT NULL REFERENCES public.member (id),
    status                TEXT NOT NULL DEFAULT 'queued',
    name_check            TEXT,
    validated_name        TEXT,
    tracking_id           TEXT,
    file_id               TEXT,
    transaction_id        TEXT,
    batch_status_code     TEXT,
    tx_status_code        TEXT,
    status_description    TEXT,
    provider_reference    TEXT,
    provider_account_name TEXT,
    charge                NUMERIC,
    payment_reference     TEXT,
    failure_reason        TEXT,
    last_checked_at       TIMESTAMPTZ,
    settled_at            TIMESTAMPTZ,
    resolved_by           UUID REFERENCES public.member (id),
    resolved_at           TIMESTAMPTZ,
    resolution_note       TEXT,
    created_at            TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at            TIMESTAMPTZ NOT NULL DEFAULT now(),

    CONSTRAINT payout_attempt_no_range CHECK (attempt_no BETWEEN 1 AND 100),
    CONSTRAINT payout_attempt_provider_valid CHECK (provider = 'intasend'),
    CONSTRAINT payout_attempt_channel_valid CHECK (channel IN ('MPESA-B2C', 'PESALINK')),
    CONSTRAINT payout_attempt_bank_code CHECK (
        (channel = 'PESALINK' AND bank_code ~ '^[0-9]{1,10}$') OR (channel = 'MPESA-B2C' AND bank_code IS NULL)),
    CONSTRAINT payout_attempt_amount_whole CHECK (amount > 0 AND amount = trunc(amount)),
    CONSTRAINT payout_attempt_idempotency_key_format CHECK (idempotency_key ~ '^nt-[0-9a-f-]{36}-[0-9]{1,3}$'),
    CONSTRAINT payout_attempt_status_valid CHECK (status IN ('queued', 'sending', 'sent', 'succeeded', 'failed', 'unknown')),
    CONSTRAINT payout_attempt_name_check_valid CHECK (name_check IS NULL OR name_check IN ('match', 'mismatch', 'unverified')),
    CONSTRAINT payout_attempt_sent_has_tracking CHECK (status NOT IN ('sent') OR tracking_id IS NOT NULL),
    CONSTRAINT payout_attempt_reference_format CHECK (
        payment_reference IS NULL OR payment_reference ~ '^[A-Z0-9][A-Z0-9/-]{5,39}$'),
    CONSTRAINT payout_attempt_settled_complete CHECK (settled_at IS NULL OR (status = 'succeeded' AND payment_reference IS NOT NULL)),
    CONSTRAINT payout_attempt_resolution_pair CHECK ((resolved_by IS NULL) = (resolved_at IS NULL)),
    CONSTRAINT payout_attempt_text_len CHECK (
        coalesce(char_length(failure_reason), 0) <= 500 AND coalesce(char_length(status_description), 0) <= 200
        AND coalesce(char_length(resolution_note), 0) <= 1000 AND coalesce(char_length(validated_name), 0) <= 200
        AND coalesce(char_length(provider_account_name), 0) <= 200 AND coalesce(char_length(provider_reference), 0) <= 100
        AND coalesce(char_length(tracking_id), 0) <= 100 AND coalesce(char_length(file_id), 0) <= 100
        AND coalesce(char_length(transaction_id), 0) <= 100)
);

CREATE UNIQUE INDEX IF NOT EXISTS payout_attempt_idempotency_key_key ON public.payout_attempt (idempotency_key);
CREATE UNIQUE INDEX IF NOT EXISTS payout_attempt_request_no_key ON public.payout_attempt (request_id, attempt_no);
-- One live attempt per request: open, unknown or succeeded. Only failed ones repeat.
CREATE UNIQUE INDEX IF NOT EXISTS payout_attempt_one_live ON public.payout_attempt (request_id) WHERE status <> 'failed';
CREATE UNIQUE INDEX IF NOT EXISTS payout_attempt_payment_reference_key ON public.payout_attempt (payment_reference)
    WHERE payment_reference IS NOT NULL;
CREATE INDEX IF NOT EXISTS payout_attempt_tracking_idx ON public.payout_attempt (tracking_id) WHERE tracking_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS payout_attempt_sent_idx ON public.payout_attempt (last_checked_at) WHERE status = 'sent';

COMMENT ON TABLE public.payout_attempt IS
    'Stage 2 payouts: one row per IntaSend send attempt of a processing redemption_request. Written by definer RPCs only (20261119000000); admins read.';

ALTER TABLE public.payout_attempt ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE public.payout_attempt FROM PUBLIC, anon, authenticated, service_role;
GRANT SELECT ON TABLE public.payout_attempt TO authenticated;
DROP POLICY IF EXISTS payout_attempt_select_admin ON public.payout_attempt;
CREATE POLICY payout_attempt_select_admin ON public.payout_attempt
    FOR SELECT TO authenticated USING (public.is_admin());

-- Lifecycle guard (defence in depth: no client role can write the table).
CREATE OR REPLACE FUNCTION public.payout_attempt_guard()
RETURNS TRIGGER
LANGUAGE plpgsql
SET search_path = public, pg_temp
AS $$
BEGIN
    IF TG_OP = 'DELETE' THEN
        RAISE EXCEPTION 'payout_attempt rows are never deleted' USING ERRCODE = 'restrict_violation';
    END IF;
    IF TG_OP = 'INSERT' THEN
        IF NEW.status <> 'queued' OR NEW.tracking_id IS NOT NULL OR NEW.payment_reference IS NOT NULL
           OR NEW.resolved_by IS NOT NULL OR NEW.settled_at IS NOT NULL THEN
            RAISE EXCEPTION 'a payout attempt starts queued and empty' USING ERRCODE = 'check_violation';
        END IF;
        RETURN NEW;
    END IF;

    IF NEW.id <> OLD.id OR NEW.request_id <> OLD.request_id OR NEW.attempt_no <> OLD.attempt_no
       OR NEW.provider <> OLD.provider OR NEW.channel <> OLD.channel
       OR NEW.bank_code IS DISTINCT FROM OLD.bank_code OR NEW.amount <> OLD.amount
       OR NEW.currency <> OLD.currency OR NEW.idempotency_key <> OLD.idempotency_key
       OR NEW.destination_version <> OLD.destination_version OR NEW.destination_hint <> OLD.destination_hint
       OR NEW.legal_name <> OLD.legal_name OR NEW.kra_pin <> OLD.kra_pin
       OR NEW.dispatched_by <> OLD.dispatched_by OR NEW.created_at <> OLD.created_at THEN
        RAISE EXCEPTION 'payout attempt snapshot columns are immutable' USING ERRCODE = 'restrict_violation';
    END IF;
    -- Write once.
    IF (OLD.tracking_id IS NOT NULL AND NEW.tracking_id IS DISTINCT FROM OLD.tracking_id)
       OR (OLD.file_id IS NOT NULL AND NEW.file_id IS DISTINCT FROM OLD.file_id)
       OR (OLD.transaction_id IS NOT NULL AND NEW.transaction_id IS DISTINCT FROM OLD.transaction_id)
       OR (OLD.payment_reference IS NOT NULL AND NEW.payment_reference IS DISTINCT FROM OLD.payment_reference)
       OR (OLD.settled_at IS NOT NULL AND NEW.settled_at IS DISTINCT FROM OLD.settled_at)
       OR (OLD.resolved_by IS NOT NULL AND (NEW.resolved_by IS DISTINCT FROM OLD.resolved_by
                                            OR NEW.resolved_at IS DISTINCT FROM OLD.resolved_at
                                            OR NEW.resolution_note IS DISTINCT FROM OLD.resolution_note)) THEN
        RAISE EXCEPTION 'payout attempt provider and settlement columns are write-once' USING ERRCODE = 'restrict_violation';
    END IF;

    IF OLD.status = 'failed' THEN
        RAISE EXCEPTION 'a failed payout attempt is final' USING ERRCODE = 'restrict_violation';
    END IF;
    IF NEW.status <> OLD.status AND NOT (
           (OLD.status = 'queued'  AND NEW.status IN ('sending', 'failed'))
        OR (OLD.status = 'sending' AND NEW.status IN ('sent', 'failed', 'unknown'))
        OR (OLD.status = 'sent'    AND NEW.status IN ('succeeded', 'failed', 'unknown'))
        OR (OLD.status = 'unknown' AND NEW.status IN ('succeeded', 'failed') AND NEW.resolved_by IS NOT NULL)) THEN
        RAISE EXCEPTION 'payout attempt cannot move from % to %', OLD.status, NEW.status
            USING ERRCODE = 'restrict_violation';
    END IF;
    NEW.updated_at := now();
    RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_payout_attempt_guard ON public.payout_attempt;
CREATE TRIGGER trg_payout_attempt_guard
    BEFORE INSERT OR UPDATE OR DELETE ON public.payout_attempt
    FOR EACH ROW EXECUTE FUNCTION public.payout_attempt_guard();
DROP TRIGGER IF EXISTS trg_payout_attempt_no_truncate ON public.payout_attempt;
CREATE TRIGGER trg_payout_attempt_no_truncate
    BEFORE TRUNCATE ON public.payout_attempt
    FOR EACH STATEMENT EXECUTE FUNCTION public.enforce_immutable();

-- ------------------------------------------------------------------------------
-- 2. redemption_request: no reject or manual "paid" around a live attempt
-- ------------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.redemption_request_attempt_guard()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
    v_live public.payout_attempt%ROWTYPE;
BEGIN
    IF NEW.status = OLD.status OR NEW.status NOT IN ('rejected', 'paid') THEN
        RETURN NEW;
    END IF;
    SELECT * INTO v_live FROM public.payout_attempt
     WHERE request_id = NEW.id AND status <> 'failed'
     LIMIT 1;
    IF NOT FOUND THEN
        RETURN NEW;
    END IF;
    IF NEW.status = 'rejected' THEN
        RAISE EXCEPTION 'This payout was sent through IntaSend (attempt %, %). Resolve the attempt before rejecting the request.',
            v_live.attempt_no, v_live.status USING ERRCODE = 'invalid_parameter_value';
    END IF;
    IF v_live.status <> 'succeeded' THEN
        RAISE EXCEPTION 'This payout has an IntaSend attempt in progress (%). Wait for it or resolve it.', v_live.status
            USING ERRCODE = 'invalid_parameter_value';
    END IF;
    IF v_live.payment_reference IS NULL OR NEW.payment_reference IS DISTINCT FROM v_live.payment_reference THEN
        RAISE EXCEPTION 'This payout was sent through IntaSend. Record it with Resolve on its attempt.'
            USING ERRCODE = 'invalid_parameter_value';
    END IF;
    RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_redemption_request_attempt_guard ON public.redemption_request;
CREATE TRIGGER trg_redemption_request_attempt_guard
    BEFORE UPDATE OF status ON public.redemption_request
    FOR EACH ROW EXECUTE FUNCTION public.redemption_request_attempt_guard();

-- ------------------------------------------------------------------------------
-- 3. Outbox kinds
-- ------------------------------------------------------------------------------
ALTER TABLE public.outbox_job DROP CONSTRAINT IF EXISTS outbox_job_kind_valid;
ALTER TABLE public.outbox_job ADD CONSTRAINT outbox_job_kind_valid
    CHECK (kind IN ('crm.create_opportunity', 'crm.push_standing', 'email.invitation',
                    'email.payout_destination_changed', 'payout.dispatch', 'payout.check'));

-- ------------------------------------------------------------------------------
-- 4. Helpers (owner only)
-- ------------------------------------------------------------------------------
-- Heuristic: the name the provider reports (M-Pesa registered name, bank
-- account holder) against the verified legal name. Tokens are A-Z runs of at
-- least two letters. Fewer than two provider tokens → 'unverified'; at least
-- two provider tokens found in the legal name and at most one not found →
-- 'match'; else 'mismatch'.
CREATE OR REPLACE FUNCTION public.payout_name_check(p_legal_name TEXT, p_provider_name TEXT)
RETURNS TEXT
LANGUAGE plpgsql
IMMUTABLE
SET search_path = public, pg_temp
AS $$
DECLARE
    v_p TEXT[];
    v_l TEXT[];
    v_hits INTEGER;
BEGIN
    v_p := ARRAY(SELECT DISTINCT t FROM regexp_split_to_table(upper(coalesce(p_provider_name, '')), '[^A-Z]+') AS t
                  WHERE length(t) >= 2);
    v_l := ARRAY(SELECT DISTINCT t FROM regexp_split_to_table(upper(coalesce(p_legal_name, '')), '[^A-Z]+') AS t
                  WHERE length(t) >= 2);
    IF cardinality(v_p) < 2 THEN
        RETURN 'unverified';
    END IF;
    SELECT count(*) INTO v_hits FROM unnest(v_p) AS t WHERE t = ANY (v_l);
    IF v_hits >= 2 AND v_hits >= cardinality(v_p) - 1 THEN
        RETURN 'match';
    END IF;
    RETURN 'mismatch';
END;
$$;

-- Settles a succeeded attempt: request → paid with the attempt's reference,
-- and the 7-year tax record from the attempt's snapshot. The caller holds
-- the attempt and the request FOR UPDATE.
CREATE OR REPLACE FUNCTION public.payout_settle_paid(p_attempt_id UUID, p_reference TEXT, p_payer UUID)
RETURNS VOID
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
    v_a   public.payout_attempt%ROWTYPE;
    v_req public.redemption_request%ROWTYPE;
BEGIN
    SELECT * INTO v_a FROM public.payout_attempt WHERE id = p_attempt_id;
    SELECT * INTO v_req FROM public.redemption_request WHERE id = v_a.request_id;
    IF v_a.status <> 'succeeded' OR v_req.status <> 'processing' THEN
        RAISE EXCEPTION 'payout attempt % cannot be settled (attempt %, request %)', p_attempt_id, v_a.status, v_req.status
            USING ERRCODE = 'restrict_violation';
    END IF;

    UPDATE public.payout_attempt SET payment_reference = p_reference, settled_at = now() WHERE id = p_attempt_id;

    UPDATE public.redemption_request
       SET status = 'paid', decided_at = now(), decided_by = p_payer, payment_reference = p_reference
     WHERE id = v_req.id;

    INSERT INTO public.payout_tax_record
        (request_id, member_id, legal_name, kra_pin, currency, gross_amount, tax_rate, tax_withheld,
         net_amount, destination_method, destination_hint, payment_reference, approved_by, approved_at,
         paid_by, paid_at)
    VALUES
        (v_req.id, v_req.member_id, v_a.legal_name, v_a.kra_pin, v_req.currency,
         v_req.gross_amount, v_req.tax_rate, v_req.tax_withheld, v_req.net_amount,
         v_req.destination_method, v_req.destination_hint, p_reference, v_req.approved_by, v_req.approved_at,
         p_payer, now());
END;
$$;

-- ------------------------------------------------------------------------------
-- 5. dispatch_payout (admin, gateway-only)
-- ------------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.dispatch_payout(p_request_id UUID, p_bank_code TEXT DEFAULT NULL)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
    v_caller   UUID;
    v_req      public.redemption_request%ROWTYPE;
    v_controls JSONB;
    v_profile  public.member_payout_profile%ROWTYPE;
    v_dest     public.payout_destination%ROWTYPE;
    v_live     public.payout_attempt%ROWTYPE;
    v_channel  TEXT;
    v_bank     TEXT := nullif(btrim(coalesce(p_bank_code, '')), '');
    v_no       INTEGER;
    v_id       UUID;
    v_key      TEXT;
BEGIN
    PERFORM public.require_gateway_request();
    IF auth.uid() IS NULL THEN
        RAISE EXCEPTION 'Authentication required' USING ERRCODE = 'insufficient_privilege';
    END IF;
    SELECT id INTO v_caller FROM public.member WHERE auth_id = auth.uid() AND status = 'active';
    IF v_caller IS NULL OR NOT public.is_admin() THEN
        RAISE EXCEPTION 'Not authorized: only administrators can send payouts' USING ERRCODE = 'insufficient_privilege';
    END IF;

    SELECT * INTO v_req FROM public.redemption_request WHERE id = p_request_id FOR UPDATE;
    IF NOT FOUND THEN
        RAISE EXCEPTION 'Redemption request not found' USING ERRCODE = 'no_data_found';
    END IF;
    IF v_req.member_id = v_caller THEN
        RAISE EXCEPTION 'Another administrator must send your own payout' USING ERRCODE = 'insufficient_privilege';
    END IF;
    IF v_req.status <> 'processing' THEN
        RAISE EXCEPTION 'Only an approved (processing) request can be sent; this one is %', v_req.status
            USING ERRCODE = 'restrict_violation';
    END IF;

    SELECT * INTO v_live FROM public.payout_attempt WHERE request_id = p_request_id AND status <> 'failed' LIMIT 1;
    IF FOUND THEN
        RAISE EXCEPTION 'This request already has an IntaSend attempt (%). Resolve it before sending again.', v_live.status
            USING ERRCODE = 'restrict_violation';
    END IF;

    -- The approval's checks again: the money leaves now.
    IF v_req.gross_amount IS NULL THEN
        RAISE EXCEPTION 'This request predates payout profiles. Reject it and ask the member to request again.'
            USING ERRCODE = 'invalid_parameter_value';
    END IF;
    SELECT value INTO v_controls FROM public.rule_config WHERE key = 'payout_controls' AND is_active LIMIT 1;
    IF v_controls IS NULL OR (v_controls->>'paused')::boolean THEN
        RAISE EXCEPTION 'Payouts are paused. Unpause payout_controls before sending.'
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
    IF v_req.currency <> 'KES' THEN
        RAISE EXCEPTION 'IntaSend payouts are set up for KES only; pay this request manually'
            USING ERRCODE = 'invalid_parameter_value';
    END IF;

    IF v_dest.method = 'mpesa' THEN
        v_channel := 'MPESA-B2C';
        IF v_bank IS NOT NULL THEN
            RAISE EXCEPTION 'An M-Pesa payout takes no bank code' USING ERRCODE = 'invalid_parameter_value';
        END IF;
        IF v_req.net_amount < 10 THEN
            RAISE EXCEPTION 'M-Pesa payouts through IntaSend start at 10 KES; pay this one manually'
                USING ERRCODE = 'invalid_parameter_value';
        END IF;
    ELSE
        v_channel := 'PESALINK';
        IF v_bank IS NULL OR v_bank !~ '^[0-9]{1,10}$' THEN
            RAISE EXCEPTION 'Choose the member''s bank for a bank payout' USING ERRCODE = 'invalid_parameter_value';
        END IF;
        IF v_dest.account_number !~ '^[0-9]{4,24}$' THEN
            RAISE EXCEPTION 'IntaSend bank payouts need a digits-only account number of up to 24 digits; pay this one manually'
                USING ERRCODE = 'invalid_parameter_value';
        END IF;
        IF v_req.net_amount < 100 OR v_req.net_amount > 999999 THEN
            RAISE EXCEPTION 'Bank payouts through IntaSend are 100 to 999,999 KES; pay this one manually'
                USING ERRCODE = 'invalid_parameter_value';
        END IF;
    END IF;

    SELECT coalesce(max(attempt_no), 0) + 1 INTO v_no FROM public.payout_attempt WHERE request_id = p_request_id;
    v_key := 'nt-' || p_request_id::text || '-' || v_no;

    INSERT INTO public.payout_attempt
        (request_id, attempt_no, channel, bank_code, amount, currency, idempotency_key,
         destination_version, destination_hint, legal_name, kra_pin, dispatched_by)
    VALUES
        (p_request_id, v_no, v_channel, CASE WHEN v_channel = 'PESALINK' THEN v_bank END, v_req.net_amount,
         v_req.currency, v_key, v_dest.version, v_req.destination_hint, v_profile.legal_name, v_profile.kra_pin, v_caller)
    RETURNING id INTO v_id;

    PERFORM public.outbox_enqueue('payout.dispatch', 'payout-dispatch:' || v_id::text,
                                  jsonb_build_object('attempt_id', v_id));

    RETURN jsonb_build_object('success', true, 'attempt_id', v_id, 'request_id', p_request_id,
                              'attempt_no', v_no, 'status', 'queued', 'channel', v_channel,
                              'amount', v_req.net_amount, 'currency', v_req.currency,
                              'destination_hint', v_req.destination_hint, 'dispatched_by', v_caller);
END;
$$;

-- ------------------------------------------------------------------------------
-- 6. resolve_payout_attempt (admin, gateway-only)
--   'paid'   from unknown (the admin confirmed the transfer in IntaSend) or
--            from an unsettled succeeded attempt (name check not a match);
--            the reference defaults to 'IS-' || transaction_id.
--   'failed' from queued (cancel before sending) or unknown (the admin
--            confirmed nothing left); the request stays processing, so it
--            can be sent again or rejected.
-- ------------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.resolve_payout_attempt(
    p_attempt_id UUID,
    p_outcome TEXT,
    p_payment_reference TEXT DEFAULT NULL,
    p_note TEXT DEFAULT NULL)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
    v_caller UUID;
    v_a      public.payout_attempt%ROWTYPE;
    v_req    public.redemption_request%ROWTYPE;
    v_note   TEXT := nullif(btrim(coalesce(p_note, '')), '');
    v_ref    TEXT := nullif(upper(btrim(coalesce(p_payment_reference, ''))), '');
BEGIN
    PERFORM public.require_gateway_request();
    IF auth.uid() IS NULL THEN
        RAISE EXCEPTION 'Authentication required' USING ERRCODE = 'insufficient_privilege';
    END IF;
    SELECT id INTO v_caller FROM public.member WHERE auth_id = auth.uid() AND status = 'active';
    IF v_caller IS NULL OR NOT public.is_admin() THEN
        RAISE EXCEPTION 'Not authorized: only administrators can resolve payouts' USING ERRCODE = 'insufficient_privilege';
    END IF;
    IF p_outcome IS NULL OR p_outcome NOT IN ('paid', 'failed') THEN
        RAISE EXCEPTION 'Outcome must be paid or failed' USING ERRCODE = 'invalid_parameter_value';
    END IF;
    IF v_note IS NULL OR char_length(v_note) < 10 OR char_length(v_note) > 1000 THEN
        RAISE EXCEPTION 'Write a note of 10 to 1000 characters on what you checked'
            USING ERRCODE = 'invalid_parameter_value';
    END IF;

    -- Lock order everywhere: attempt, then request.
    SELECT * INTO v_a FROM public.payout_attempt WHERE id = p_attempt_id FOR UPDATE;
    IF NOT FOUND THEN
        RAISE EXCEPTION 'Payout attempt not found' USING ERRCODE = 'no_data_found';
    END IF;
    SELECT * INTO v_req FROM public.redemption_request WHERE id = v_a.request_id FOR UPDATE;
    IF v_req.member_id = v_caller THEN
        RAISE EXCEPTION 'Another administrator must resolve your own payout' USING ERRCODE = 'insufficient_privilege';
    END IF;

    IF p_outcome = 'failed' THEN
        IF v_a.status NOT IN ('queued', 'unknown') THEN
            RAISE EXCEPTION 'Only a queued or unknown attempt can be marked failed; this one is %', v_a.status
                USING ERRCODE = 'restrict_violation';
        END IF;
        IF v_ref IS NOT NULL THEN
            RAISE EXCEPTION 'A failed attempt takes no payment reference' USING ERRCODE = 'invalid_parameter_value';
        END IF;
        UPDATE public.payout_attempt
           SET status = 'failed', resolved_by = v_caller, resolved_at = now(), resolution_note = v_note,
               failure_reason = coalesce(failure_reason,
                   CASE WHEN v_a.status = 'queued' THEN 'cancelled by an admin before sending'
                        ELSE 'an admin confirmed nothing was sent' END)
         WHERE id = p_attempt_id;
        RETURN jsonb_build_object('success', true, 'attempt_id', p_attempt_id, 'attempt_status', 'failed',
                                  'request_id', v_req.id, 'request_status', v_req.status, 'resolved_by', v_caller);
    END IF;

    -- paid
    IF NOT (v_a.status = 'unknown' OR (v_a.status = 'succeeded' AND v_a.settled_at IS NULL)) THEN
        RAISE EXCEPTION 'Only an unknown or unsettled succeeded attempt can be recorded as paid; this one is %',
            v_a.status || CASE WHEN v_a.settled_at IS NOT NULL THEN ' and settled' ELSE '' END
            USING ERRCODE = 'restrict_violation';
    END IF;
    IF v_req.status <> 'processing' THEN
        RAISE EXCEPTION 'The request is % and cannot be marked paid', v_req.status USING ERRCODE = 'restrict_violation';
    END IF;
    IF v_ref IS NULL AND v_a.transaction_id ~ '^[A-Za-z0-9]{1,36}$' THEN
        v_ref := 'IS-' || upper(v_a.transaction_id);
    END IF;
    IF v_ref IS NULL OR v_ref !~ '^[A-Z0-9][A-Z0-9/-]{5,39}$' THEN
        RAISE EXCEPTION 'Enter the payment reference (the M-Pesa or bank transaction code, 6 to 40 letters or digits)'
            USING ERRCODE = 'invalid_parameter_value';
    END IF;

    UPDATE public.payout_attempt
       SET status = 'succeeded', resolved_by = v_caller, resolved_at = now(), resolution_note = v_note
     WHERE id = p_attempt_id;
    PERFORM public.payout_settle_paid(p_attempt_id, v_ref, v_caller);

    RETURN jsonb_build_object('success', true, 'attempt_id', p_attempt_id, 'attempt_status', 'succeeded',
                              'request_id', v_req.id, 'request_status', 'paid', 'payment_reference', v_ref,
                              'resolved_by', v_caller);
END;
$$;

-- ------------------------------------------------------------------------------
-- 7. Worker RPCs (crm_worker only)
-- ------------------------------------------------------------------------------
-- Everything the worker needs to send one attempt, including the full
-- destination (only while its version still equals the attempt's).
CREATE OR REPLACE FUNCTION public.payout_dispatch_context(p_attempt_id UUID)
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
               'attempt_id', a.id, 'request_id', a.request_id, 'attempt_no', a.attempt_no,
               'status', a.status, 'channel', a.channel, 'bank_code', a.bank_code,
               'amount', a.amount, 'currency', a.currency, 'idempotency_key', a.idempotency_key,
               'legal_name', a.legal_name, 'tracking_id', a.tracking_id, 'file_id', a.file_id,
               'batch_status_code', a.batch_status_code,
               'request_status', r.status,
               'account', CASE WHEN d.version = a.destination_version THEN
                               CASE WHEN a.channel = 'MPESA-B2C' THEN d.phone ELSE d.account_number END END)
      INTO v_r
      FROM public.payout_attempt a
      JOIN public.redemption_request r ON r.id = a.request_id
      LEFT JOIN public.payout_destination d ON d.member_id = r.member_id
     WHERE a.id = p_attempt_id;
    IF v_r IS NULL THEN
        RAISE EXCEPTION 'payout attempt not found' USING ERRCODE = 'no_data_found';
    END IF;
    RETURN v_r;
END;
$$;

-- queued → sending after the request's gates are checked again, or → failed
-- (nothing sent). Returns {state: ready | failed | <current status>, reason?}.
-- Only 'ready' allows a send. A re-claimed job finds the attempt already
-- 'sending' (the worker died mid-send): the worker records 'unknown' through
-- payout_attempt_send_result and never sends again.
CREATE OR REPLACE FUNCTION public.payout_attempt_begin(p_attempt_id UUID, p_validated_name TEXT)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
    v_a        public.payout_attempt%ROWTYPE;
    v_req      public.redemption_request%ROWTYPE;
    v_controls JSONB;
    v_profile  public.member_payout_profile%ROWTYPE;
    v_dest     public.payout_destination%ROWTYPE;
    v_reason   TEXT;
    v_check    TEXT;
BEGIN
    SELECT * INTO v_a FROM public.payout_attempt WHERE id = p_attempt_id FOR UPDATE;
    IF NOT FOUND THEN
        RAISE EXCEPTION 'payout attempt not found' USING ERRCODE = 'no_data_found';
    END IF;
    IF v_a.status <> 'queued' THEN
        RETURN jsonb_build_object('state', v_a.status);
    END IF;
    SELECT * INTO v_req FROM public.redemption_request WHERE id = v_a.request_id FOR UPDATE;
    SELECT value INTO v_controls FROM public.rule_config WHERE key = 'payout_controls' AND is_active LIMIT 1;
    SELECT * INTO v_profile FROM public.member_payout_profile WHERE member_id = v_req.member_id;
    SELECT * INTO v_dest FROM public.payout_destination WHERE member_id = v_req.member_id;

    v_reason := CASE
        WHEN v_req.status <> 'processing' THEN 'the request is no longer approved (' || v_req.status || ')'
        WHEN v_controls IS NULL OR (v_controls->>'paused')::boolean THEN 'payouts were paused'
        WHEN v_profile.member_id IS NULL OR v_profile.kyc_status <> 'verified'
             OR v_profile.legal_name <> v_a.legal_name OR v_profile.kra_pin <> v_a.kra_pin
            THEN 'the member''s verified legal name or KRA PIN changed'
        WHEN v_dest.member_id IS NULL OR v_dest.version <> v_a.destination_version
            THEN 'the member changed their payout destination'
        END;

    -- The worker passes the account name IntaSend's validation returned (or
    -- NULL); the comparison lives here so the heuristic exists once.
    v_check := public.payout_name_check(v_a.legal_name, p_validated_name);
    IF v_reason IS NULL AND v_check = 'mismatch' THEN
        v_reason := 'the account name at the provider does not match the verified legal name';
    END IF;

    IF v_reason IS NOT NULL THEN
        UPDATE public.payout_attempt
           SET status = 'failed', failure_reason = 'not sent: ' || v_reason, name_check = v_check,
               validated_name = left(nullif(btrim(coalesce(p_validated_name, '')), ''), 200)
         WHERE id = p_attempt_id;
        RETURN jsonb_build_object('state', 'failed', 'reason', v_reason);
    END IF;

    UPDATE public.payout_attempt
       SET status = 'sending', name_check = v_check,
           validated_name = left(nullif(btrim(coalesce(p_validated_name, '')), ''), 200)
     WHERE id = p_attempt_id;
    RETURN jsonb_build_object('state', 'ready', 'name_check', v_check);
END;
$$;

-- sending → sent (queues the first status query) | failed (IntaSend refused
-- it outright; nothing sent) | unknown (timeout, 5xx, duplicate, crash: an
-- admin must check IntaSend). Anything else → returns the current status.
CREATE OR REPLACE FUNCTION public.payout_attempt_send_result(
    p_attempt_id UUID,
    p_outcome TEXT,
    p_tracking_id TEXT,
    p_file_id TEXT,
    p_batch_status_code TEXT,
    p_reason TEXT)
RETURNS TEXT
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
    v_a public.payout_attempt%ROWTYPE;
BEGIN
    IF p_outcome IS NULL OR p_outcome NOT IN ('sent', 'failed', 'unknown') THEN
        RAISE EXCEPTION 'outcome must be sent, failed or unknown' USING ERRCODE = 'invalid_parameter_value';
    END IF;
    SELECT * INTO v_a FROM public.payout_attempt WHERE id = p_attempt_id FOR UPDATE;
    IF NOT FOUND THEN
        RAISE EXCEPTION 'payout attempt not found' USING ERRCODE = 'no_data_found';
    END IF;
    IF v_a.status <> 'sending' THEN
        RETURN v_a.status;
    END IF;
    IF p_outcome = 'sent' THEN
        IF nullif(btrim(coalesce(p_tracking_id, '')), '') IS NULL THEN
            RAISE EXCEPTION 'a sent attempt needs the tracking id' USING ERRCODE = 'invalid_parameter_value';
        END IF;
        UPDATE public.payout_attempt
           SET status = 'sent', tracking_id = left(btrim(p_tracking_id), 100),
               file_id = left(nullif(btrim(coalesce(p_file_id, '')), ''), 100),
               batch_status_code = left(p_batch_status_code, 20)
         WHERE id = p_attempt_id;
        PERFORM public.outbox_enqueue('payout.check', 'payout-check:' || p_attempt_id::text,
                                      jsonb_build_object('attempt_id', p_attempt_id));
    ELSE
        UPDATE public.payout_attempt
           SET status = p_outcome, failure_reason = left(coalesce(p_reason, p_outcome), 500)
         WHERE id = p_attempt_id;
    END IF;
    RETURN p_outcome;
END;
$$;

-- One status query result for a sent attempt. Classification and settlement
-- live here. Returns {state, settled}.
CREATE OR REPLACE FUNCTION public.payout_attempt_record_status(
    p_attempt_id UUID,
    p_tracking_id TEXT,
    p_batch_status_code TEXT,
    p_tx_status_code TEXT,
    p_status_description TEXT,
    p_transaction_id TEXT,
    p_provider_reference TEXT,
    p_provider_account_name TEXT,
    p_charge NUMERIC)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
    v_a     public.payout_attempt%ROWTYPE;
    v_req   public.redemption_request%ROWTYPE;
    v_state TEXT;
    v_check TEXT;
    v_ref   TEXT;
    v_tx    TEXT := upper(nullif(btrim(coalesce(p_tx_status_code, '')), ''));
    v_batch TEXT := upper(nullif(btrim(coalesce(p_batch_status_code, '')), ''));
    v_tid   TEXT := nullif(btrim(coalesce(p_transaction_id, '')), '');
    v_pname TEXT := left(nullif(btrim(coalesce(p_provider_account_name, '')), ''), 200);
BEGIN
    SELECT * INTO v_a FROM public.payout_attempt WHERE id = p_attempt_id FOR UPDATE;
    IF NOT FOUND THEN
        RAISE EXCEPTION 'payout attempt not found' USING ERRCODE = 'no_data_found';
    END IF;
    IF v_a.status <> 'sent' OR v_a.tracking_id IS DISTINCT FROM p_tracking_id THEN
        RETURN jsonb_build_object('state', v_a.status, 'settled', v_a.settled_at IS NOT NULL);
    END IF;
    SELECT * INTO v_req FROM public.redemption_request WHERE id = v_a.request_id FOR UPDATE;

    v_state := CASE
        WHEN v_tx = 'TS100' THEN 'succeeded'
        WHEN v_tx IN ('TF103', 'TF106', 'TC108') OR v_batch IN ('BE111', 'BF102') THEN 'failed'
        WHEN v_tx = 'TF105' THEN 'unknown'
        ELSE 'sent' END;

    v_check := CASE WHEN v_pname IS NOT NULL THEN public.payout_name_check(v_a.legal_name, v_pname)
                    ELSE coalesce(v_a.name_check, 'unverified') END;

    UPDATE public.payout_attempt
       SET status = v_state,
           batch_status_code = coalesce(left(v_batch, 20), batch_status_code),
           tx_status_code = coalesce(left(v_tx, 20), tx_status_code),
           status_description = coalesce(left(nullif(btrim(coalesce(p_status_description, '')), ''), 200), status_description),
           transaction_id = coalesce(transaction_id, left(v_tid, 100)),
           provider_reference = coalesce(provider_reference, left(nullif(btrim(coalesce(p_provider_reference, '')), ''), 100)),
           provider_account_name = coalesce(provider_account_name, v_pname),
           charge = coalesce(p_charge, charge),
           name_check = CASE WHEN v_state = 'succeeded' THEN v_check ELSE name_check END,
           failure_reason = CASE WHEN v_state = 'failed' THEN left('provider reported ' ||
                                     CASE WHEN v_tx IN ('TF103', 'TF106', 'TC108') THEN v_tx ELSE coalesce(v_batch, v_tx) END, 500)
                                 WHEN v_state = 'unknown' THEN 'provider reported an unknown result (TF105)'
                                 ELSE failure_reason END,
           last_checked_at = now()
     WHERE id = p_attempt_id;

    IF v_state = 'succeeded' AND v_check = 'match' AND v_req.status = 'processing'
       AND v_tid ~ '^[A-Za-z0-9]{1,36}$' THEN
        v_ref := 'IS-' || upper(v_tid);
        IF NOT EXISTS (SELECT 1 FROM public.redemption_request WHERE payment_reference = v_ref) THEN
            PERFORM public.payout_settle_paid(p_attempt_id, v_ref, v_a.dispatched_by);
            RETURN jsonb_build_object('state', 'succeeded', 'settled', true, 'payment_reference', v_ref);
        END IF;
    END IF;
    RETURN jsonb_build_object('state', v_state, 'settled', false);
END;
$$;

-- Poll loop: queue a status query for every sent attempt not checked for
-- p_min_age_seconds. Returns how many attempts are due.
CREATE OR REPLACE FUNCTION public.payout_enqueue_checks(p_min_age_seconds INT DEFAULT 60)
RETURNS INTEGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
    v_id UUID;
    v_n  INTEGER := 0;
BEGIN
    IF p_min_age_seconds IS NULL OR p_min_age_seconds < 10 OR p_min_age_seconds > 86400 THEN
        RAISE EXCEPTION 'min age out of range' USING ERRCODE = 'invalid_parameter_value';
    END IF;
    FOR v_id IN
        SELECT id FROM public.payout_attempt
         WHERE status = 'sent'
           AND coalesce(last_checked_at, updated_at) < now() - make_interval(secs => p_min_age_seconds)
         ORDER BY coalesce(last_checked_at, updated_at)
         LIMIT 200
    LOOP
        PERFORM public.outbox_enqueue('payout.check', 'payout-check:' || v_id::text,
                                      jsonb_build_object('attempt_id', v_id));
        v_n := v_n + 1;
    END LOOP;
    RETURN v_n;
END;
$$;

-- ------------------------------------------------------------------------------
-- 8. Webhook nudge (webhook_ingest only): queue a status query, nothing else
-- ------------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.payout_webhook_nudge(p_tracking_id TEXT)
RETURNS TEXT
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
    v_id UUID;
BEGIN
    SELECT id INTO v_id FROM public.payout_attempt
     WHERE tracking_id = p_tracking_id AND status = 'sent'
     LIMIT 1;
    IF v_id IS NULL THEN
        RETURN 'ignored';
    END IF;
    PERFORM public.outbox_enqueue('payout.check', 'payout-check:' || v_id::text,
                                  jsonb_build_object('attempt_id', v_id));
    RETURN 'queued';
END;
$$;

-- ------------------------------------------------------------------------------
-- 9. Grants (Supabase default privileges: revoke everything first)
-- ------------------------------------------------------------------------------
REVOKE ALL ON FUNCTION public.payout_attempt_guard() FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION public.redemption_request_attempt_guard() FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION public.payout_name_check(TEXT, TEXT) FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION public.payout_settle_paid(UUID, TEXT, UUID) FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION public.dispatch_payout(UUID, TEXT) FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION public.resolve_payout_attempt(UUID, TEXT, TEXT, TEXT) FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION public.payout_dispatch_context(UUID) FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION public.payout_attempt_begin(UUID, TEXT) FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION public.payout_attempt_send_result(UUID, TEXT, TEXT, TEXT, TEXT, TEXT) FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION public.payout_attempt_record_status(UUID, TEXT, TEXT, TEXT, TEXT, TEXT, TEXT, TEXT, NUMERIC) FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION public.payout_enqueue_checks(INT) FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION public.payout_webhook_nudge(TEXT) FROM PUBLIC, anon, authenticated, service_role;

GRANT EXECUTE ON FUNCTION public.dispatch_payout(UUID, TEXT) TO authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.resolve_payout_attempt(UUID, TEXT, TEXT, TEXT) TO authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.payout_dispatch_context(UUID) TO crm_worker;
GRANT EXECUTE ON FUNCTION public.payout_attempt_begin(UUID, TEXT) TO crm_worker;
GRANT EXECUTE ON FUNCTION public.payout_attempt_send_result(UUID, TEXT, TEXT, TEXT, TEXT, TEXT) TO crm_worker;
GRANT EXECUTE ON FUNCTION public.payout_attempt_record_status(UUID, TEXT, TEXT, TEXT, TEXT, TEXT, TEXT, TEXT, NUMERIC) TO crm_worker;
GRANT EXECUTE ON FUNCTION public.payout_enqueue_checks(INT) TO crm_worker;
GRANT EXECUTE ON FUNCTION public.payout_webhook_nudge(TEXT) TO webhook_ingest;

NOTIFY pgrst, 'reload schema';
