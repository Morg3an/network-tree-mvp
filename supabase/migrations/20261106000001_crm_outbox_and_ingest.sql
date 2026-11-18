-- ==============================================================================
-- Phase 3 (Gateway): CRM outbox, worker RPCs, ERPNext ingest, opportunity intake
--
-- Moving parts (all SECURITY DEFINER, search_path pinned, narrow EXECUTE):
--
--   submit_opportunity(...)            authenticated, via the gateway only.
--       Stages an opportunity_tracker row for the ACTIVE caller and enqueues a
--       'crm.create_opportunity' job in the same transaction (save first, CRM
--       later — a CRM outage never loses a submission). Refuses callers whose
--       transaction was not opened by the gateway (app.gateway_request), so
--       PostgREST cannot bypass the gateway's per-user rate limit.
--
--   outbox_job                         durable job queue for the worker.
--   outbox_claim / _complete / _fail   crm_worker only. FOR UPDATE SKIP LOCKED,
--                                      lease ids so a stale worker cannot
--                                      complete a job someone else re-claimed.
--   crm_member_context / crm_tracker_context / crm_record_opportunity /
--   crm_state_get / crm_state_set      crm_worker only; the worker holds no
--                                      table privileges at all.
--
--   ingest_erpnext_opportunity(doc, source)
--       webhook_ingest (signed webhooks) + crm_worker (reconciliation). The
--       ONLY gateway path into value_event. Strict actor match on
--       member.metadata->>'erpnext_contact_id' = doc.contact_person (AGENTS.md
--       §15), active members only, idempotent on erpnext_deal_id, approver and
--       identity fields of the payload are never read. Non-Converted statuses
--       only move the mutable opportunity_tracker row.
--   ingest_erpnext_contact(doc)        webhook_ingest. Enqueues a standing
--                                      write-back for the mapped member.
--
-- opportunity_tracker.erpnext_lead_id holds the Frappe *Opportunity* name (the
-- CRM reference the frontend already shows; the mock engine stores OPP-… names
-- there). Renaming the column is a Phase 5 frontend change.
-- Idempotent.
-- ==============================================================================

-- ------------------------------------------------------------------------------
-- 1. Outbox
-- ------------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.outbox_job (
    id            BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    kind          TEXT NOT NULL,
    dedupe_key    TEXT NOT NULL,
    payload       JSONB NOT NULL DEFAULT '{}'::jsonb,
    status        TEXT NOT NULL DEFAULT 'pending',
    attempts      INTEGER NOT NULL DEFAULT 0,
    max_attempts  INTEGER NOT NULL DEFAULT 8,
    run_after     TIMESTAMPTZ NOT NULL DEFAULT timezone('utc'::text, now()),
    lease_id      UUID,
    locked_until  TIMESTAMPTZ,
    last_error    TEXT,
    created_at    TIMESTAMPTZ NOT NULL DEFAULT timezone('utc'::text, now()),
    updated_at    TIMESTAMPTZ NOT NULL DEFAULT timezone('utc'::text, now()),

    CONSTRAINT outbox_job_kind_valid CHECK (kind IN ('crm.create_opportunity', 'crm.push_standing')),
    CONSTRAINT outbox_job_status_valid CHECK (status IN ('pending', 'running', 'done', 'dead')),
    CONSTRAINT outbox_job_dedupe_len CHECK (length(dedupe_key) BETWEEN 1 AND 200),
    CONSTRAINT outbox_job_attempts_range CHECK (attempts >= 0 AND max_attempts BETWEEN 1 AND 50),
    CONSTRAINT outbox_job_error_len CHECK (last_error IS NULL OR length(last_error) <= 500),
    CONSTRAINT outbox_job_lease_consistency CHECK (status <> 'running' OR (lease_id IS NOT NULL AND locked_until IS NOT NULL))
);

COMMENT ON TABLE public.outbox_job IS
    'Durable worker queue (Phase 3). Written by SECURITY DEFINER RPCs only; claimed by crm_worker via outbox_claim(). Admins read (failed-job visibility).';

-- One PENDING job per dedupe key. A running job does not block a fresh one:
-- a standing change that lands while a push is in flight still gets pushed.
CREATE UNIQUE INDEX IF NOT EXISTS outbox_job_pending_dedupe
    ON public.outbox_job (dedupe_key) WHERE status = 'pending';
CREATE INDEX IF NOT EXISTS outbox_job_due
    ON public.outbox_job (run_after) WHERE status = 'pending';
CREATE INDEX IF NOT EXISTS outbox_job_lease
    ON public.outbox_job (locked_until) WHERE status = 'running';

DROP TRIGGER IF EXISTS trg_touch_outbox_job ON public.outbox_job;
CREATE OR REPLACE FUNCTION public.touch_outbox_job()
RETURNS TRIGGER
LANGUAGE plpgsql
SET search_path = public, pg_temp
AS $$
BEGIN
    NEW.updated_at := timezone('utc'::text, now());
    RETURN NEW;
END;
$$;
CREATE TRIGGER trg_touch_outbox_job
    BEFORE UPDATE ON public.outbox_job
    FOR EACH ROW EXECUTE FUNCTION public.touch_outbox_job();

ALTER TABLE public.outbox_job ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.outbox_job FROM PUBLIC, anon, authenticated, service_role;
GRANT SELECT ON public.outbox_job TO authenticated;
DROP POLICY IF EXISTS outbox_job_select_admin ON public.outbox_job;
CREATE POLICY outbox_job_select_admin ON public.outbox_job
    FOR SELECT TO authenticated
    USING (public.is_admin());

-- Worker cursors (reconciliation high-water mark).
CREATE TABLE IF NOT EXISTS public.crm_sync_state (
    name        TEXT PRIMARY KEY,
    value       TEXT NOT NULL,
    updated_at  TIMESTAMPTZ NOT NULL DEFAULT timezone('utc'::text, now()),
    CONSTRAINT crm_sync_state_name_len CHECK (length(name) BETWEEN 1 AND 100),
    CONSTRAINT crm_sync_state_value_len CHECK (length(value) BETWEEN 1 AND 200)
);
ALTER TABLE public.crm_sync_state ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.crm_sync_state FROM PUBLIC, anon, authenticated, service_role;

-- ------------------------------------------------------------------------------
-- 2. Internal enqueue (no EXECUTE for anyone; called by definer functions).
-- ------------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.outbox_enqueue(p_kind TEXT, p_dedupe_key TEXT, p_payload JSONB)
RETURNS BIGINT
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
    v_id BIGINT;
BEGIN
    INSERT INTO public.outbox_job (kind, dedupe_key, payload)
    VALUES (p_kind, p_dedupe_key, coalesce(p_payload, '{}'::jsonb))
    ON CONFLICT (dedupe_key) WHERE status = 'pending' DO NOTHING
    RETURNING id INTO v_id;
    IF v_id IS NULL THEN
        SELECT id INTO v_id FROM public.outbox_job
         WHERE dedupe_key = p_dedupe_key AND status = 'pending';
    END IF;
    RETURN v_id;
END;
$$;

-- ------------------------------------------------------------------------------
-- 3. Worker queue RPCs (crm_worker only)
-- ------------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.outbox_claim(p_limit INT DEFAULT 5, p_lease_seconds INT DEFAULT 120)
RETURNS TABLE (id BIGINT, kind TEXT, payload JSONB, attempts INT, max_attempts INT, lease_id UUID)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
#variable_conflict use_column
BEGIN
    IF p_limit IS NULL OR p_limit < 1 OR p_limit > 50
       OR p_lease_seconds IS NULL OR p_lease_seconds < 10 OR p_lease_seconds > 3600 THEN
        RAISE EXCEPTION 'claim limits out of range' USING ERRCODE = 'invalid_parameter_value';
    END IF;

    -- A worker that died mid-job leaves an expired lease. Out of attempts → dead.
    UPDATE public.outbox_job j
       SET status = 'dead', lease_id = NULL, locked_until = NULL,
           last_error = left(coalesce(j.last_error || ' | ', '') || 'lease expired on final attempt', 500)
     WHERE j.status = 'running' AND j.locked_until < now() AND j.attempts >= j.max_attempts;

    RETURN QUERY
    WITH due AS (
        SELECT j.id
          FROM public.outbox_job j
         WHERE (j.status = 'pending' AND j.run_after <= now())
            OR (j.status = 'running' AND j.locked_until < now())
         ORDER BY j.run_after, j.id
         LIMIT p_limit
         FOR UPDATE SKIP LOCKED
    )
    UPDATE public.outbox_job j
       SET status = 'running',
           attempts = j.attempts + 1,
           lease_id = gen_random_uuid(),
           locked_until = now() + make_interval(secs => p_lease_seconds)
      FROM due
     WHERE j.id = due.id
    RETURNING j.id, j.kind, j.payload, j.attempts, j.max_attempts, j.lease_id;
END;
$$;

CREATE OR REPLACE FUNCTION public.outbox_complete(p_id BIGINT, p_lease_id UUID)
RETURNS BOOLEAN
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
BEGIN
    UPDATE public.outbox_job
       SET status = 'done', lease_id = NULL, locked_until = NULL, last_error = NULL
     WHERE id = p_id AND status = 'running' AND lease_id = p_lease_id;
    RETURN FOUND;
END;
$$;

-- Records a failed attempt. p_permanent → dead now. p_count_attempt = false
-- gives the attempt back (circuit open / lock busy: the job never ran).
-- Returns the job's new status, or NULL when the lease was lost.
CREATE OR REPLACE FUNCTION public.outbox_fail(
    p_id                BIGINT,
    p_lease_id          UUID,
    p_error             TEXT,
    p_retry_in_seconds  INT,
    p_permanent         BOOLEAN DEFAULT false,
    p_count_attempt     BOOLEAN DEFAULT true
)
RETURNS TEXT
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
    v_status TEXT;
BEGIN
    UPDATE public.outbox_job j
       SET attempts = CASE WHEN p_count_attempt THEN j.attempts ELSE greatest(j.attempts - 1, 0) END,
           status = CASE
                        WHEN p_permanent THEN 'dead'
                        WHEN p_count_attempt AND j.attempts >= j.max_attempts THEN 'dead'
                        ELSE 'pending'
                    END,
           run_after = now() + make_interval(secs => greatest(coalesce(p_retry_in_seconds, 30), 1)),
           lease_id = NULL,
           locked_until = NULL,
           last_error = left(coalesce(p_error, 'unknown error'), 500)
     WHERE j.id = p_id AND j.status = 'running' AND j.lease_id = p_lease_id
    RETURNING j.status INTO v_status;
    RETURN v_status;
END;
$$;

-- ------------------------------------------------------------------------------
-- 4. Worker context RPCs (crm_worker only)
-- ------------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.crm_member_context(p_member_id UUID)
RETURNS JSONB
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
    v JSONB;
BEGIN
    SELECT jsonb_build_object(
               'member_id', m.id,
               'status', m.status,
               'full_name', nullif(btrim(m.metadata->>'full_name'), ''),
               'email', coalesce(nullif(btrim(m.metadata->>'email'), ''), u.email),
               'party_id', nullif(btrim(m.metadata->>'erpnext_party_id'), ''),
               'contact_id', nullif(btrim(m.metadata->>'erpnext_contact_id'), ''),
               'standing_score', m.standing_score)
      INTO v
      FROM public.member m
      LEFT JOIN auth.users u ON u.id = m.auth_id
     WHERE m.id = p_member_id;
    IF v IS NULL THEN
        RAISE EXCEPTION 'Member not found' USING ERRCODE = 'no_data_found';
    END IF;
    RETURN v;
END;
$$;

CREATE OR REPLACE FUNCTION public.crm_tracker_context(p_tracker_id UUID)
RETURNS JSONB
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
    v JSONB;
BEGIN
    SELECT jsonb_build_object(
               'tracker_id', t.id,
               'member_id', t.member_id,
               'opportunity_type', t.opportunity_type,
               'title', t.title,
               'estimated_value', t.estimated_value,
               'currency', t.currency,
               'notes', t.notes,
               'referred_by_contact_ids', to_jsonb(t.referred_by_contact_ids),
               'status', t.status,
               'erpnext_opportunity_id', t.erpnext_lead_id)
      INTO v
      FROM public.opportunity_tracker t
     WHERE t.id = p_tracker_id;
    IF v IS NULL THEN
        RAISE EXCEPTION 'Tracker row not found' USING ERRCODE = 'no_data_found';
    END IF;
    RETURN v;
END;
$$;

-- Write-once: same name → unchanged; a different name → 23001.
CREATE OR REPLACE FUNCTION public.crm_record_opportunity(p_tracker_id UUID, p_opportunity_name TEXT)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
    v_current TEXT;
BEGIN
    IF p_opportunity_name IS NULL OR p_opportunity_name !~ '^[[:print:]]{1,140}$'
       OR p_opportunity_name <> btrim(p_opportunity_name) THEN
        RAISE EXCEPTION 'Opportunity name must be a Frappe name (1–140 printable characters)'
            USING ERRCODE = 'invalid_parameter_value';
    END IF;
    SELECT erpnext_lead_id INTO v_current
      FROM public.opportunity_tracker WHERE id = p_tracker_id FOR UPDATE;
    IF NOT FOUND THEN
        RAISE EXCEPTION 'Tracker row not found' USING ERRCODE = 'no_data_found';
    END IF;
    IF v_current IS NOT NULL THEN
        IF v_current = p_opportunity_name THEN
            RETURN jsonb_build_object('status', 'unchanged', 'tracker_id', p_tracker_id);
        END IF;
        RAISE EXCEPTION 'Tracker row is already linked to a different CRM opportunity'
            USING ERRCODE = 'restrict_violation';
    END IF;
    UPDATE public.opportunity_tracker SET erpnext_lead_id = p_opportunity_name WHERE id = p_tracker_id;
    RETURN jsonb_build_object('status', 'linked', 'tracker_id', p_tracker_id, 'opportunity', p_opportunity_name);
END;
$$;

CREATE OR REPLACE FUNCTION public.crm_state_get(p_name TEXT)
RETURNS TEXT
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
    SELECT value FROM public.crm_sync_state WHERE name = p_name;
$$;

CREATE OR REPLACE FUNCTION public.crm_state_set(p_name TEXT, p_value TEXT)
RETURNS VOID
LANGUAGE sql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
    INSERT INTO public.crm_sync_state (name, value) VALUES (p_name, p_value)
    ON CONFLICT (name) DO UPDATE SET value = EXCLUDED.value, updated_at = timezone('utc'::text, now());
$$;

-- ------------------------------------------------------------------------------
-- 5. Opportunity intake (authenticated, gateway transactions only)
-- ------------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.submit_opportunity(
    p_opportunity_type TEXT,
    p_title            TEXT,
    p_estimated_value  NUMERIC DEFAULT NULL,
    p_currency         TEXT DEFAULT NULL,
    p_notes            TEXT DEFAULT NULL,
    p_referred_by      UUID[] DEFAULT ARRAY[]::uuid[]
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
    v_member    UUID;
    v_type      TEXT := upper(btrim(coalesce(p_opportunity_type, '')));
    v_title     TEXT := btrim(coalesce(p_title, ''));
    v_currency  TEXT := nullif(upper(btrim(coalesce(p_currency, ''))), '');
    v_notes     TEXT := nullif(btrim(coalesce(p_notes, '')), '');
    v_refs      UUID[];
    v_known     INT;
    v_row       public.opportunity_tracker%ROWTYPE;
BEGIN
    -- Raises 42501 unless the caller is an active member.
    v_member := public.active_caller_member_id();

    -- Set transaction-locally by the gateway's withUser(); PostgREST requests
    -- cannot set it, so direct /rpc calls cannot skip the gateway rate limit.
    IF current_setting('app.gateway_request', true) IS DISTINCT FROM 'on' THEN
        RAISE EXCEPTION 'Opportunities are submitted through the API gateway'
            USING ERRCODE = 'insufficient_privilege';
    END IF;

    IF v_type NOT IN ('A', 'B', 'D', 'E') THEN
        RAISE EXCEPTION 'opportunity_type must be one of A, B, D or E' USING ERRCODE = 'invalid_parameter_value';
    END IF;
    IF char_length(v_title) NOT BETWEEN 3 AND 200 THEN
        RAISE EXCEPTION 'Give the opportunity a name of 3 to 200 characters' USING ERRCODE = 'invalid_parameter_value';
    END IF;
    IF p_estimated_value IS NOT NULL AND (p_estimated_value <= 0 OR p_estimated_value > 1e12) THEN
        RAISE EXCEPTION 'The estimated value must be a positive amount up to 1e12' USING ERRCODE = 'invalid_parameter_value';
    END IF;
    IF v_currency IS NOT NULL AND v_currency !~ '^[A-Z0-9]{3,10}$' THEN
        RAISE EXCEPTION 'Use a 3-10 letter/digit currency code' USING ERRCODE = 'invalid_parameter_value';
    END IF;
    IF v_notes IS NOT NULL AND char_length(v_notes) > 2000 THEN
        RAISE EXCEPTION 'Notes are limited to 2000 characters' USING ERRCODE = 'invalid_parameter_value';
    END IF;

    -- Co-referrers: distinct, in submitted order, at most 10, existing members, not the caller.
    SELECT coalesce(array_agg(r ORDER BY first_ord), ARRAY[]::uuid[])
      INTO v_refs
      FROM (SELECT r, min(ord) AS first_ord
              FROM unnest(coalesce(p_referred_by, ARRAY[]::uuid[])) WITH ORDINALITY AS u(r, ord)
             GROUP BY r) s;
    IF array_position(v_refs, NULL) IS NOT NULL THEN
        RAISE EXCEPTION 'Co-referrer ids must not be empty' USING ERRCODE = 'invalid_parameter_value';
    END IF;
    IF cardinality(v_refs) > 10 THEN
        RAISE EXCEPTION 'Tag at most 10 co-referrers' USING ERRCODE = 'invalid_parameter_value';
    END IF;
    IF v_member = ANY (v_refs) THEN
        RAISE EXCEPTION 'You cannot tag yourself as a co-referrer' USING ERRCODE = 'invalid_parameter_value';
    END IF;
    SELECT count(*) INTO v_known FROM public.member WHERE id = ANY (v_refs);
    IF v_known <> cardinality(v_refs) THEN
        RAISE EXCEPTION 'A co-referrer is not a network member' USING ERRCODE = 'invalid_parameter_value';
    END IF;

    INSERT INTO public.opportunity_tracker
        (member_id, opportunity_type, title, estimated_value, currency, notes, referred_by_contact_ids)
    VALUES
        (v_member, v_type, v_title, round(p_estimated_value, 4), v_currency, v_notes, v_refs)
    RETURNING * INTO v_row;

    PERFORM public.outbox_enqueue('crm.create_opportunity', 'opportunity:' || v_row.id,
                                  jsonb_build_object('tracker_id', v_row.id));

    RETURN jsonb_build_object(
        'tracker_id', v_row.id,
        'status', v_row.status,
        'crm_sync', 'queued',
        'created_at', v_row.created_at);
END;
$$;

-- ------------------------------------------------------------------------------
-- 6. ERPNext ingest (webhook_ingest + crm_worker)
-- ------------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.ingest_erpnext_opportunity(p_doc JSONB, p_source TEXT DEFAULT 'webhook')
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
    v_name      TEXT := p_doc->>'name';
    v_status    TEXT := btrim(coalesce(p_doc->>'status', ''));
    v_contact   TEXT := nullif(btrim(coalesce(p_doc->>'contact_person', '')), '');
    v_tracker   UUID;
    v_tracker_status TEXT;
    v_tracker_updated BOOLEAN := false;
    v_member    public.member%ROWTYPE;
    v_amount    NUMERIC;
    v_currency  TEXT;
    v_event     UUID;
BEGIN
    IF p_source NOT IN ('webhook', 'reconcile') THEN
        RAISE EXCEPTION 'unknown ingest source' USING ERRCODE = 'invalid_parameter_value';
    END IF;
    IF jsonb_typeof(p_doc) IS DISTINCT FROM 'object'
       OR coalesce(p_doc->>'doctype', 'Opportunity') <> 'Opportunity' THEN
        RAISE EXCEPTION 'Payload is not an ERPNext Opportunity' USING ERRCODE = 'invalid_parameter_value';
    END IF;
    IF v_name IS NULL OR v_name !~ '^[[:print:]]{1,140}$' OR v_name <> btrim(v_name) THEN
        RAISE EXCEPTION 'Opportunity name must be a Frappe name (1–140 printable characters)'
            USING ERRCODE = 'invalid_parameter_value';
    END IF;
    IF v_contact IS NOT NULL AND v_contact !~ '^[[:print:]]{1,140}$' THEN
        RAISE EXCEPTION 'contact_person must be a Frappe name' USING ERRCODE = 'invalid_parameter_value';
    END IF;

    -- Tracker row: only through the read-only, set-once custom field our worker
    -- wrote, and only if the row is unlinked or linked to this same Opportunity.
    IF coalesce(p_doc->>'custom_cygnite_tracker_id', '')
       ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' THEN
        SELECT id INTO v_tracker FROM public.opportunity_tracker
         WHERE id = (p_doc->>'custom_cygnite_tracker_id')::uuid
           AND (erpnext_lead_id IS NULL OR erpnext_lead_id = v_name)
         FOR UPDATE;
    END IF;

    v_tracker_status := CASE v_status
        WHEN 'Open'      THEN 'In Review'
        WHEN 'Replied'   THEN 'Negotiating'
        WHEN 'Quotation' THEN 'Negotiating'
        WHEN 'Converted' THEN 'Converted'
        WHEN 'Lost'      THEN 'Lost'
        WHEN 'Closed'    THEN 'Lost'
        ELSE NULL END;

    IF v_tracker IS NOT NULL AND v_tracker_status IS NOT NULL THEN
        -- 'Converted' is terminal for the staging row.
        UPDATE public.opportunity_tracker
           SET status = v_tracker_status,
               erpnext_lead_id = coalesce(erpnext_lead_id, v_name)
         WHERE id = v_tracker AND status <> 'Converted' AND status <> v_tracker_status;
        v_tracker_updated := FOUND;
    END IF;

    IF v_status <> 'Converted' THEN
        RETURN jsonb_build_object('status', 'ignored', 'deal_id', v_name,
                                  'tracker_updated', v_tracker_updated);
    END IF;

    -- Converted: idempotent on the deal id (unique index value_event_erpnext_deal_id_key).
    SELECT id INTO v_event FROM public.value_event WHERE metadata->>'erpnext_deal_id' = v_name;
    IF v_event IS NOT NULL THEN
        RETURN jsonb_build_object('status', 'duplicate', 'deal_id', v_name, 'event_id', v_event,
                                  'tracker_updated', v_tracker_updated);
    END IF;

    -- Strict actor match (AGENTS.md §15): exact contact id, never email/owner.
    IF v_contact IS NOT NULL THEN
        SELECT * INTO v_member FROM public.member WHERE metadata->>'erpnext_contact_id' = v_contact;
    END IF;
    IF v_member.id IS NULL THEN
        RETURN jsonb_build_object('status', 'unmapped', 'deal_id', v_name,
                                  'tracker_updated', v_tracker_updated);
    END IF;
    IF v_member.status <> 'active' THEN
        RETURN jsonb_build_object('status', 'member_inactive', 'deal_id', v_name,
                                  'tracker_updated', v_tracker_updated);
    END IF;

    BEGIN
        v_amount := round((p_doc->>'opportunity_amount')::numeric, 4);
    EXCEPTION WHEN invalid_text_representation OR numeric_value_out_of_range THEN
        v_amount := NULL;
    END;
    IF v_amount IS NULL OR v_amount <= 0 OR v_amount > 1e12 THEN
        RAISE EXCEPTION 'A converted opportunity needs a positive opportunity_amount up to 1e12'
            USING ERRCODE = 'invalid_parameter_value';
    END IF;

    v_currency := upper(btrim(coalesce(nullif(p_doc->>'currency', ''), public.active_currency(), '')));
    IF v_currency !~ '^[A-Z0-9]{3,10}$' THEN
        RAISE EXCEPTION 'No valid currency in the payload and no active currency_default rule'
            USING ERRCODE = 'invalid_parameter_value';
    END IF;

    -- Approver slots stay NULL: sign-off happens only through confirm_value_event.
    INSERT INTO public.value_event (actor_id, amount, currency, status, metadata)
    VALUES (v_member.id, v_amount, v_currency, 'pending_confirmation',
            jsonb_build_object(
                'erpnext_deal_id', v_name,
                'erpnext_event_id', v_name,
                'event_reference', v_name,
                'status', 'pending_confirmation',
                'doctype', 'Opportunity',
                'erpnext_contact_id', v_contact,
                'raw_status', v_status,
                'erpnext_modified', p_doc->>'modified',
                'tracker_id', v_tracker,
                'ingest_source', p_source,
                'received_at', to_char(timezone('utc'::text, now()), 'YYYY-MM-DD"T"HH24:MI:SS"Z"')))
    ON CONFLICT ((metadata->>'erpnext_deal_id')) WHERE (metadata->>'erpnext_deal_id') IS NOT NULL
    DO NOTHING
    RETURNING id INTO v_event;

    IF v_event IS NULL THEN
        -- A concurrent delivery won the race.
        SELECT id INTO v_event FROM public.value_event WHERE metadata->>'erpnext_deal_id' = v_name;
        RETURN jsonb_build_object('status', 'duplicate', 'deal_id', v_name, 'event_id', v_event,
                                  'tracker_updated', v_tracker_updated);
    END IF;

    INSERT INTO public.identity_signal (member_id, signal, source, signal_metadata)
    VALUES (v_member.id, 'erpnext_contact_mapped', 'webhook', jsonb_build_object('contact_id', v_contact))
    ON CONFLICT (member_id, signal) DO NOTHING;

    RETURN jsonb_build_object('status', 'recorded', 'deal_id', v_name, 'event_id', v_event,
                              'member_id', v_member.id, 'tracker_updated', v_tracker_updated);
END;
$$;

CREATE OR REPLACE FUNCTION public.ingest_erpnext_contact(p_doc JSONB)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
    v_name   TEXT := p_doc->>'name';
    v_member UUID;
BEGIN
    IF jsonb_typeof(p_doc) IS DISTINCT FROM 'object'
       OR coalesce(p_doc->>'doctype', 'Contact') <> 'Contact' THEN
        RAISE EXCEPTION 'Payload is not an ERPNext Contact' USING ERRCODE = 'invalid_parameter_value';
    END IF;
    IF v_name IS NULL OR v_name !~ '^[[:print:]]{1,140}$' OR v_name <> btrim(v_name) THEN
        RAISE EXCEPTION 'Contact name must be a Frappe name (1–140 printable characters)'
            USING ERRCODE = 'invalid_parameter_value';
    END IF;
    SELECT id INTO v_member FROM public.member
     WHERE metadata->>'erpnext_contact_id' = v_name AND status = 'active';
    IF v_member IS NULL THEN
        RETURN jsonb_build_object('status', 'unmapped', 'contact_id', v_name);
    END IF;
    PERFORM public.outbox_enqueue('crm.push_standing', 'standing:' || v_member,
                                  jsonb_build_object('member_id', v_member));
    RETURN jsonb_build_object('status', 'queued', 'contact_id', v_name, 'member_id', v_member);
END;
$$;

-- ------------------------------------------------------------------------------
-- 7. Grants. Supabase's default privileges hand EXECUTE on new functions to
--    anon/authenticated/service_role, so every function is revoked first.
-- ------------------------------------------------------------------------------
REVOKE ALL ON FUNCTION public.outbox_enqueue(TEXT, TEXT, JSONB) FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION public.touch_outbox_job() FROM PUBLIC, anon, authenticated, service_role;

REVOKE ALL ON FUNCTION public.outbox_claim(INT, INT) FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION public.outbox_complete(BIGINT, UUID) FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION public.outbox_fail(BIGINT, UUID, TEXT, INT, BOOLEAN, BOOLEAN) FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION public.crm_member_context(UUID) FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION public.crm_tracker_context(UUID) FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION public.crm_record_opportunity(UUID, TEXT) FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION public.crm_state_get(TEXT) FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION public.crm_state_set(TEXT, TEXT) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.outbox_claim(INT, INT) TO crm_worker;
GRANT EXECUTE ON FUNCTION public.outbox_complete(BIGINT, UUID) TO crm_worker;
GRANT EXECUTE ON FUNCTION public.outbox_fail(BIGINT, UUID, TEXT, INT, BOOLEAN, BOOLEAN) TO crm_worker;
GRANT EXECUTE ON FUNCTION public.crm_member_context(UUID) TO crm_worker;
GRANT EXECUTE ON FUNCTION public.crm_tracker_context(UUID) TO crm_worker;
GRANT EXECUTE ON FUNCTION public.crm_record_opportunity(UUID, TEXT) TO crm_worker;
GRANT EXECUTE ON FUNCTION public.crm_state_get(TEXT) TO crm_worker;
GRANT EXECUTE ON FUNCTION public.crm_state_set(TEXT, TEXT) TO crm_worker;

REVOKE ALL ON FUNCTION public.submit_opportunity(TEXT, TEXT, NUMERIC, TEXT, TEXT, UUID[]) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.submit_opportunity(TEXT, TEXT, NUMERIC, TEXT, TEXT, UUID[]) TO authenticated;

REVOKE ALL ON FUNCTION public.ingest_erpnext_opportunity(JSONB, TEXT) FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION public.ingest_erpnext_contact(JSONB) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.ingest_erpnext_opportunity(JSONB, TEXT) TO webhook_ingest, crm_worker;
GRANT EXECUTE ON FUNCTION public.ingest_erpnext_contact(JSONB) TO webhook_ingest;

NOTIFY pgrst, 'reload schema';
