-- =============================================================================
-- Phase 4 (gateway), decision D3: deal-specific attribution captured at ingest.
--
-- The co-referrers a member names when submitting an opportunity
-- (opportunity_tracker.referred_by_contact_ids, validated by submit_opportunity)
-- are frozen into the value_event when ERPNext reports the deal Converted.
-- They are NOT supplied at sign-off: approvers see what was captured, and nobody
-- can change it afterwards (value_event is append-only).
--
-- 1. ingest_erpnext_opportunity (re-emitted, same signature and grants):
--    on a new Converted event it adds to value_event.metadata
--      attribution_source        'tracker'  — the event's tracker row belongs to
--                                             the actor; its list was read
--                                'none'     — no tracker row (manual CRM deal), or
--      attribution_note          'tracker_owner_mismatch' when the tracker row
--                                             belongs to another member than the
--                                             one ERPNext credits (nothing captured)
--      l1_attribution_override   JSON array of member UUIDs, submission order,
--                                de-duplicated; present only when non-empty
--      l1_attribution_check      {status: ok|hold, unknown_ids[], inactive_ids[],
--                                 includes_actor} — a snapshot for reviewers; the
--                                list itself is frozen as submitted
--    Attribution never fails an ingest: a bad list is recorded, not refused.
-- 2. create_reward_shares_for_event (re-emitted, owner-only as before): an event
--    with a non-empty l1_attribution_override is NOT minted through the standard
--    backing chain (that would pay the wrong members, irreversibly). The final
--    signature is refused with 22023 and the whole confirm transaction rolls back
--    until the override split (Phase 4b, defaults D1) exists. Events without an
--    override mint exactly as before.
-- 3. opportunity_tracker: member_id and referred_by_contact_ids are immutable
--    after insert (23001), so no administrator can rewrite who gets credited
--    between submission and conversion (maker-checker, AGENTS.md §9.4).
--
-- Idempotent: CREATE OR REPLACE, DROP TRIGGER IF EXISTS.
-- =============================================================================

-- ------------------------------------------------------------------------------
-- 1. Ingest with attribution capture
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
    v_tracker_owner UUID;
    v_tracker_refs  UUID[];
    v_tracker_status TEXT;
    v_tracker_updated BOOLEAN := false;
    v_member    public.member%ROWTYPE;
    v_amount    NUMERIC;
    v_currency  TEXT;
    v_event     UUID;
    v_override  UUID[];
    v_unknown   UUID[];
    v_inactive  UUID[];
    v_self      BOOLEAN;
    v_attr      JSONB;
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
        SELECT id, member_id, referred_by_contact_ids
          INTO v_tracker, v_tracker_owner, v_tracker_refs
          FROM public.opportunity_tracker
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

    -- D3: deal-specific attribution, read from the tracker row locked above.
    IF v_tracker IS NULL THEN
        v_attr := jsonb_build_object('attribution_source', 'none');
    ELSIF v_tracker_owner IS DISTINCT FROM v_member.id THEN
        v_attr := jsonb_build_object('attribution_source', 'none',
                                     'attribution_note', 'tracker_owner_mismatch');
    ELSE
        -- Submission order, first occurrence wins, NULLs dropped.
        SELECT coalesce(array_agg(d.ref ORDER BY d.first_pos), ARRAY[]::uuid[])
          INTO v_override
          FROM (SELECT u.ref, min(u.pos) AS first_pos
                  FROM unnest(coalesce(v_tracker_refs, ARRAY[]::uuid[])) WITH ORDINALITY AS u(ref, pos)
                 WHERE u.ref IS NOT NULL
                 GROUP BY u.ref) d;

        IF cardinality(v_override) = 0 THEN
            v_attr := jsonb_build_object('attribution_source', 'tracker');
        ELSE
            SELECT coalesce(array_agg(r.ref ORDER BY r.pos) FILTER (WHERE m.id IS NULL), ARRAY[]::uuid[]),
                   coalesce(array_agg(r.ref ORDER BY r.pos) FILTER (WHERE m.id IS NOT NULL AND m.status <> 'active'), ARRAY[]::uuid[])
              INTO v_unknown, v_inactive
              FROM unnest(v_override) WITH ORDINALITY AS r(ref, pos)
              LEFT JOIN public.member m ON m.id = r.ref;
            v_self := v_member.id = ANY (v_override);

            v_attr := jsonb_build_object(
                'attribution_source', 'tracker',
                'l1_attribution_override', to_jsonb(v_override),
                'l1_attribution_check', jsonb_build_object(
                    'status', CASE WHEN cardinality(v_unknown) = 0 AND cardinality(v_inactive) = 0 AND NOT v_self
                                   THEN 'ok' ELSE 'hold' END,
                    'unknown_ids', to_jsonb(v_unknown),
                    'inactive_ids', to_jsonb(v_inactive),
                    'includes_actor', v_self));
        END IF;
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
                'received_at', to_char(timezone('utc'::text, now()), 'YYYY-MM-DD"T"HH24:MI:SS"Z"'))
            || v_attr)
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
                              'member_id', v_member.id, 'tracker_updated', v_tracker_updated,
                              'attribution', v_attr->>'attribution_source');
END;
$$;

REVOKE ALL ON FUNCTION public.ingest_erpnext_opportunity(JSONB, TEXT) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.ingest_erpnext_opportunity(JSONB, TEXT) TO webhook_ingest, crm_worker;

-- ------------------------------------------------------------------------------
-- 2. Minting: hold events with a deal-specific attribution until Phase 4b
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
    SELECT actor_id, amount, status, metadata INTO v_actor_id, v_event_amount, v_status, v_metadata
    FROM public.value_event
    WHERE id = p_event_id;

    IF NOT FOUND THEN
        RAISE EXCEPTION 'create_reward_shares_for_event: value event % not found', p_event_id
            USING ERRCODE = 'no_data_found';
    END IF;

    -- Shares exist only for fully signed-off events (§9.4).
    IF v_status IS DISTINCT FROM 'confirmed' THEN
        RAISE EXCEPTION 'create_reward_shares_for_event: value event % is not confirmed', p_event_id
            USING ERRCODE = 'restrict_violation';
    END IF;

    -- D3: a deal-specific attribution must be split across the named co-referrers
    -- (AGENTS.md §12). Until that split exists (Phase 4b) such an event is never
    -- paid through the standard chain: the caller's transaction (the final
    -- signature) rolls back and the event stays pending_confirmation.
    IF jsonb_typeof(v_metadata->'l1_attribution_override') = 'array'
       AND jsonb_array_length(v_metadata->'l1_attribution_override') > 0 THEN
        RAISE EXCEPTION 'This event names co-referrers. Confirming it is on hold until the co-referrer reward split is available.'
            USING ERRCODE = 'invalid_parameter_value';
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

-- Owner only (P0 fix 20261109000000); CREATE OR REPLACE keeps the ACL, restated anyway.
REVOKE ALL ON FUNCTION public.create_reward_shares_for_event(uuid) FROM PUBLIC, anon, authenticated, service_role;

-- ------------------------------------------------------------------------------
-- 3. Tracker: submitter and co-referrers are fixed at submission
-- ------------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.opportunity_tracker_freeze_attribution()
RETURNS TRIGGER
LANGUAGE plpgsql
SET search_path = public, pg_temp
AS $$
BEGIN
    IF NEW.member_id IS DISTINCT FROM OLD.member_id
       OR NEW.referred_by_contact_ids IS DISTINCT FROM OLD.referred_by_contact_ids THEN
        RAISE EXCEPTION 'The submitter and co-referrers of an opportunity cannot be changed after submission'
            USING ERRCODE = 'restrict_violation';
    END IF;
    RETURN NEW;
END;
$$;

REVOKE ALL ON FUNCTION public.opportunity_tracker_freeze_attribution() FROM PUBLIC, anon, authenticated, service_role;

DROP TRIGGER IF EXISTS trg_freeze_opportunity_tracker_attribution ON public.opportunity_tracker;
CREATE TRIGGER trg_freeze_opportunity_tracker_attribution
    BEFORE UPDATE ON public.opportunity_tracker
    FOR EACH ROW EXECUTE FUNCTION public.opportunity_tracker_freeze_attribution();

NOTIFY pgrst, 'reload schema';
