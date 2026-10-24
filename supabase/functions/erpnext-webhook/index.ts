// supabase/functions/erpnext-webhook/index.ts

import { buildCorsHeaders, jsonResponse } from '../_shared/cors.ts';
import {
  MAX_WEBHOOK_BODY_BYTES,
} from '../_shared/supabase_client.ts';
import {
  checkRateLimit,
  readBodyWithLimit,
  verifyWebhookSecret,
} from './security.ts';
import {
  calculateRatingBadge,
  updateErpnextMemberStanding,
} from '../_shared/erpnext_client.ts';
import { getAdminClient } from '../_shared/supabase_client.ts';
import type {
  MemberRecord,
  ERPNextDoc,
  ERPNextWebhookPayload,
  ValueEventRecord,
} from '../_shared/types.ts';

const UUID_REGEX =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const WON_KEYWORDS = new Set([
  'deal won',
  'won',
  'closed won',
  'closed - won',
  'converted',
  'confirmed',
  'confirmed milestone',
  'approved',
  'completed',
]);

/**
 * Checks whether the incoming ERPNext payload corresponds to a "Deal Won" or confirmed milestone.
 */
function isDealWonOrConfirmed(
  doc: ERPNextDoc,
  body: ERPNextWebhookPayload,
): boolean {
  const candidateValues = [
    doc.status,
    doc.opportunity_status,
    doc.deal_status,
    doc.stage,
    doc.workflow_state,
    body.status,
    body.event,
    body.event_type,
  ];

  for (const val of candidateValues) {
    if (typeof val === 'string' && WON_KEYWORDS.has(val.toLowerCase().trim())) {
      return true;
    }
  }

  // Boolean flags frequently used in webhook triggers
  return (
    doc.is_won === true ||
    doc.won === true ||
    doc.confirmed === true ||
    body['is_won'] === true ||
    body['won'] === true
  );
}

/**
 * Appends the 'erpnext_contact_mapped' identity signal for a member (idempotent:
 * one row per (member, signal); re-deliveries are no-ops). Fire-and-forget —
 * a signal write failure must never block the ledger write itself.
 */
async function recordContactSignal(member: MemberRecord): Promise<void> {
  try {
    const { error } = await getAdminClient()
      .from('identity_signal')
      .upsert(
        { member_id: member.id, signal: 'erpnext_contact_mapped', source: 'webhook' },
        { onConflict: 'member_id,signal', ignoreDuplicates: true },
      );
    if (error) {
      console.warn('identity_signal append failed (non-fatal):', error.message);
    }
  } catch (err) {
    console.warn('identity_signal append failed (non-fatal):', err);
  }
}

/**
 * Resolves the network member to credit for this event — STRICT mapping only.
 *
 * Accepted (in order):
 *   1. An explicit member UUID carried by the payload.
 *   2. The canonical mapping key: member.metadata->>'erpnext_contact_id'
 *      matching the ERPNext Contact ID on the document.
 *
 * Deliberately NOT accepted (removed for security — see AUDIT.md High 4):
 *   - doc['owner'] / doc['lead_owner'] (the ERPNext user who owns the
 *     document, not the member being credited),
 *   - free-form email matching,
 *   - auth.admin.listUsers() scans (N-scan over every auth user per call).
 *
 * Returns null when no explicit mapping exists; callers must 400 in that case.
 */
async function resolveMember(
  doc: ERPNextDoc,
  body: ERPNextWebhookPayload,
): Promise<MemberRecord | null> {
  const supabase = getAdminClient();

  // 1. Explicit member UUID candidates in payload
  const candidateUuid =
    doc.actor_id ||
    doc.member_id ||
    doc['custom_member_id'] ||
    doc['custom_member_uuid'] ||
    doc['member_uuid'] ||
    body['actor_id'] ||
    body['member_id'];

  if (typeof candidateUuid === 'string' && UUID_REGEX.test(candidateUuid.trim())) {
    const { data: member } = await supabase
      .from('member')
      .select('id, auth_id, standing_score, status, metadata')
      .eq('id', candidateUuid.trim())
      .maybeSingle();

    if (member) {
      await recordContactSignal(member as MemberRecord);
      return member as MemberRecord;
    }
  }

  // 2. Canonical ERPNext Contact ID mapping (parameterised .eq — no OR-string injection)
  const contactId =
    doc.contact_id ||
    doc.contact ||
    doc.contact_person ||
    doc['customer_contact'] ||
    (doc.doctype === 'Contact' ? doc.name : null) ||
    body['contact_id'];

  if (typeof contactId === 'string' && contactId.trim()) {
    const cId = contactId.trim();
    const { data: member } = await supabase
      .from('member')
      .select('id, auth_id, standing_score, status, metadata')
      .eq('metadata->>erpnext_contact_id', cId)
      .limit(1)
      .maybeSingle();

    if (member) {
      await recordContactSignal(member as MemberRecord);
      return member as MemberRecord;
    }
  }

  return null;
}

Deno.serve(async (req: Request): Promise<Response> => {
  // Handle CORS preflight
  if (req.method === 'OPTIONS') {
    return new Response('ok', { headers: buildCorsHeaders() });
  }

  // Enforce HTTP POST
  if (req.method !== 'POST') {
    return jsonResponse(
      { error: `Method ${req.method} not allowed. Please use POST.` },
      405,
    );
  }

  // Rate limit before any expensive work
  const rateLimited = checkRateLimit(req);
  if (rateLimited) return rateLimited;

  // Shared-secret verification (constant-time; fails closed when unconfigured)
  const secretFailure = await verifyWebhookSecret(req);
  if (secretFailure) return secretFailure;

  // Read the body with a hard size ceiling
  let rawBody: string | null;
  try {
    rawBody = await readBodyWithLimit(req);
  } catch (_readErr) {
    return jsonResponse({ error: 'Could not read request body' }, 400);
  }
  if (rawBody === null) {
    return jsonResponse(
      { error: `Payload too large (max ${MAX_WEBHOOK_BODY_BYTES} bytes)` },
      413,
    );
  }

  try {
    // --------------------------------------------------------------------------
    // 1. Parse Incoming JSON Payload
    // --------------------------------------------------------------------------
    let body: ERPNextWebhookPayload;
    try {
      body = JSON.parse(rawBody) as ERPNextWebhookPayload;
    } catch (_parseErr) {
      return jsonResponse({ error: 'Invalid JSON payload' }, 400);
    }

    if (!body || typeof body !== 'object' || Array.isArray(body)) {
      return jsonResponse(
        { error: 'Payload must be a non-null JSON object' },
        400,
      );
    }

    // Frappe webhooks often wrap the document in body.doc or body.data
    const doc: ERPNextDoc = (
      body.doc && typeof body.doc === 'object' && !Array.isArray(body.doc)
        ? body.doc
        : body.data && typeof body.data === 'object' && !Array.isArray(body.data)
        ? body.data
        : (body as unknown as ERPNextDoc)
    );

    const supabase = getAdminClient();
    const doctype = String(doc.doctype || body.doctype || '').trim();

    // --------------------------------------------------------------------------
    // 2. Handle Contact DocType Sync / Standing Score Push
    // --------------------------------------------------------------------------
    if (doctype.toLowerCase() === 'contact') {
      const contactId = String(
        doc.name || doc.id || body['contact_id'] || '',
      ).trim();

      if (!contactId) {
        return jsonResponse(
          { error: 'Missing contact ID in ERPNext Contact payload' },
          400,
        );
      }

      const member = await resolveMember(doc, body);
      if (!member) {
        return jsonResponse(
          {
            error: `No network member mapped to ERPNext contact: ${contactId}`,
          },
          400,
        );
      }

      const standingScore = Number(member.standing_score) || 0;
      const ratingBadge = calculateRatingBadge(standingScore);

      try {
        const erpResponse = await updateErpnextMemberStanding(
          contactId,
          standingScore,
          ratingBadge,
        );

        return jsonResponse({
          success: true,
          action: 'contact_standing_synced',
          contact_id: contactId,
          member_id: member.id,
          standing_score: standingScore,
          rating_badge: ratingBadge,
          erpnext_response: erpResponse,
        });
      } catch (clientErr: unknown) {
        const errMsg =
          clientErr instanceof Error ? clientErr.message : String(clientErr);
        console.error('Error writing back to ERPNext Contact:', errMsg);
        return jsonResponse(
          { error: `Failed to push standing score to ERPNext: ${errMsg}` },
          500,
        );
      }
    }

    // --------------------------------------------------------------------------
    // 3. Deal / Opportunity Processing: Extract Event Reference
    // --------------------------------------------------------------------------
    const dealId = String(
      doc.name ||
        doc['deal_id'] ||
        doc['opportunity_id'] ||
        doc.id ||
        body['deal_id'] ||
        body['event_id'] ||
        body['event_reference'] ||
        body['reference_id'] ||
        '',
    ).trim();

    if (!dealId) {
      return jsonResponse(
        { error: 'Missing ERPNext deal ID or event reference in payload' },
        400,
      );
    }

    // --------------------------------------------------------------------------
    // 4. Idempotency Check: Verify Against value_event Table
    //    (backed by the unique index value_event_erpnext_deal_id_key)
    // --------------------------------------------------------------------------
    const { data: existingEvents, error: searchError } = await supabase
      .from('value_event')
      .select('id, amount, currency, status, metadata, created_at')
      .eq('metadata->>erpnext_deal_id', dealId)
      .limit(1);

    if (searchError) {
      console.error('Database idempotency lookup error:', searchError);
      return jsonResponse(
        {
          error: `Database error verifying event idempotency: ${searchError.message}`,
        },
        500,
      );
    }

    if (existingEvents && existingEvents.length > 0) {
      const existing = existingEvents[0] as ValueEventRecord;
      return jsonResponse(
        {
          success: true,
          message: 'Event already processed (idempotent duplicate)',
          duplicate: true,
          event_id: existing.id,
          deal_id: dealId,
          status: existing.status || existing.metadata?.['status'] || 'recorded',
        },
        200,
      );
    }

    // --------------------------------------------------------------------------
    // 5. Check for "Deal Won" or Confirmed Milestone
    // --------------------------------------------------------------------------
    if (!isDealWonOrConfirmed(doc, body)) {
      return jsonResponse(
        {
          success: true,
          message:
            'Webhook received. Payload does not represent a Deal Won or confirmed milestone. No value event recorded.',
          deal_id: dealId,
          status: doc.status || doc.stage || 'ignored',
        },
        200,
      );
    }

    // --------------------------------------------------------------------------
    // 6. Extract & Validate Amount and Currency
    // --------------------------------------------------------------------------
    // Currency priority: payload first, rule_config (currency_default) second.
    // No hard-coded fallback string remains (F2/PLAN.md): when neither the
    // payload nor the active rule provides a currency the recording FAILS —
    // unconfigured systems fail explicitly, never silently in one currency.
    const payloadCurrency = doc.currency || body.currency;
    let resolvedCurrency: string;

    if (
      payloadCurrency !== undefined &&
      payloadCurrency !== null &&
      String(payloadCurrency).trim() !== ''
    ) {
      resolvedCurrency = String(payloadCurrency);
    } else {
      const { data: configuredCurrency } = await supabase
        .rpc('active_currency')
        .maybeSingle();

      if (!configuredCurrency || typeof configuredCurrency !== 'string') {
        return jsonResponse(
          {
            error:
              'No currency in payload and no active currency_default rule. Configure rule_config or include currency in the payload.',
          },
          400,
        );
      }
      resolvedCurrency = configuredCurrency;
    }

    const currency = resolvedCurrency.toUpperCase().trim();

    if (!/^[A-Z0-9]{3,10}$/.test(currency)) {
      return jsonResponse(
        { error: `Invalid currency code '${currency}'. Use 3-10 letters/digits.` },
        400,
      );
    }

    const rawAmount =
      doc.amount ??
      doc.deal_value ??
      doc.opportunity_amount ??
      doc['deal_margin'] ??
      doc['margin'] ??
      doc['grand_total'] ??
      doc['rounded_total'] ??
      doc['total'] ??
      body.amount;

    const amount =
      typeof rawAmount === 'number'
        ? rawAmount
        : parseFloat(String(rawAmount || '0'));

    if (!Number.isFinite(amount) || amount <= 0) {
      return jsonResponse(
        {
          error: `Total deal value/margin must be a positive number. Received: ${rawAmount}`,
        },
        400,
      );
    }

    // Guard against float precision garbage (e.g. 1e309) and absurd magnitudes
    if (amount > 1e12) {
      return jsonResponse(
        { error: 'Amount exceeds the maximum supported magnitude (1e12).' },
        400,
      );
    }

    // --------------------------------------------------------------------------
    // 7. Map Actor (Member UUID) — strict mapping, no email/owner fallbacks
    // --------------------------------------------------------------------------
    const member = await resolveMember(doc, body);
    if (!member) {
      return jsonResponse(
        {
          error:
            'Failed to map ERPNext record to a network member. Ensure the payload carries actor_id/member_id, or the member has metadata.erpnext_contact_id set to the document contact_id.',
        },
        400,
      );
    }

    if (member.status !== 'active') {
      return jsonResponse(
        { error: 'Mapped member is not active; refusing to record value event.' },
        400,
      );
    }

    // --------------------------------------------------------------------------
    // 8. Insert Pending Record into value_event
    // --------------------------------------------------------------------------
    const contactId = String(
      doc.contact_id ||
        doc.contact ||
        doc.contact_person ||
        doc['customer_contact'] ||
        member.metadata?.['erpnext_contact_id'] ||
        '',
    ).trim();

    const eventMetadata: Record<string, unknown> = {
      erpnext_deal_id: dealId,
      erpnext_event_id: dealId,
      event_reference: dealId,
      status: 'pending_confirmation',
      doctype: doc.doctype || 'Opportunity',
      erpnext_contact_id: contactId || undefined,
      received_at: new Date().toISOString(),
      raw_status: doc.status || doc.stage || 'won',
    };

    const insertPayload: Record<string, unknown> = {
      actor_id: member.id,
      amount: Number(amount.toFixed(4)),
      currency,
      status: 'pending_confirmation',
      metadata: eventMetadata,
    };

    if (typeof doc.approver_1_id === 'string' && UUID_REGEX.test(doc.approver_1_id)) {
      insertPayload.approver_1_id = doc.approver_1_id;
    }
    if (typeof doc.approver_2_id === 'string' && UUID_REGEX.test(doc.approver_2_id)) {
      insertPayload.approver_2_id = doc.approver_2_id;
    }

    let insertedEvent: Record<string, unknown> | null = null;

    const { data: createdEvent, error: insertError } = await supabase
      .from('value_event')
      .insert(insertPayload)
      .select()
      .single();

    if (insertError) {
      // Unique-index violation => a concurrent delivery already inserted this
      // deal. Treat as an idempotent duplicate rather than an error.
      if (insertError.code === '23505') {
        return jsonResponse(
          {
            success: true,
            message: 'Event already processed (concurrent duplicate)',
            duplicate: true,
            deal_id: dealId,
          },
          200,
        );
      }

      if (
        insertError.code === '42703' &&
        insertError.message.includes('status')
      ) {
        delete insertPayload.status;
        const { data: retryData, error: retryErr } = await supabase
          .from('value_event')
          .insert(insertPayload)
          .select()
          .single();

        if (retryErr) {
          console.error('Error inserting value_event fallback:', retryErr);
          return jsonResponse(
            { error: `Database error inserting value_event: ${retryErr.message}` },
            500,
          );
        }
        insertedEvent = retryData;
      } else {
        console.error('Error inserting value_event:', insertError);
        return jsonResponse(
          { error: `Database error inserting value_event: ${insertError.message}` },
          500,
        );
      }
    } else {
      insertedEvent = createdEvent;
    }

    // --------------------------------------------------------------------------
    // 9. Write-Back: Push Updated Member Standing Score to ERPNext
    // --------------------------------------------------------------------------
    let writeBackResult: unknown = null;
    let writeBackError: string | null = null;

    if (contactId) {
      try {
        const currentScore = Number(member.standing_score) || 0;
        const badge = calculateRatingBadge(currentScore);
        writeBackResult = await updateErpnextMemberStanding(
          contactId,
          currentScore,
          badge,
        );
      } catch (wbErr: unknown) {
        writeBackError =
          wbErr instanceof Error ? wbErr.message : String(wbErr);
        console.warn(
          `ERPNext standing score write-back skipped/failed for contact ${contactId}:`,
          writeBackError,
        );
      }
    }

    // --------------------------------------------------------------------------
    // 10. Return Structured Success Response
    // --------------------------------------------------------------------------
    return jsonResponse(
      {
        success: true,
        message: 'Value event created successfully with status pending_confirmation',
        event_id: insertedEvent?.['id'],
        deal_id: dealId,
        actor_id: member.id,
        amount: Number(amount.toFixed(4)),
        currency,
        status: 'pending_confirmation',
        erpnext_write_back: contactId
          ? writeBackError
            ? { attempted: true, success: false, error: writeBackError }
            : { attempted: true, success: true, contact_id: contactId, data: writeBackResult }
          : { attempted: false, reason: 'No ERPNext contact ID resolved' },
      },
      200,
    );
  } catch (unexpectedErr: unknown) {
    const msg =
      unexpectedErr instanceof Error ? unexpectedErr.message : String(unexpectedErr);
    console.error('Unexpected webhook error:', unexpectedErr);
    return jsonResponse({ error: `Internal server error: ${msg}` }, 500);
  }
});
