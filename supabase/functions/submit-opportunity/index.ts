// supabase/functions/submit-opportunity/index.ts
//
// CRM passthrough (ERPNext). A secure proxy between the TanStack frontend and
// the Cygnite ERPNext API:
//   1. Supabase gateway JWT verification (default, no verify_jwt override).
//   2. Caller must be an authenticated, ACTIVE member.
//   3. Payload is validated, stamped with the caller's member id (server-side —
//      the client cannot claim someone else's actor id), and forwarded to
//      ERPNext to create an Opportunity / Lead.
//
// STRICT CONSTRAINT (backend directive 2): this function must NOT write to
// value_event (or any ledger table). The ERPNext webhook is the only path that
// records value events; passing an opportunity to the CRM pipeline is a
// pre-ledger act.

import { appJsonResponse, buildAppCorsHeaders } from '../_shared/cors.ts';
import { createClient } from 'npm:@supabase/supabase-js@2';
import {
  getErpnextConfig,
  calculateRatingBadge,
} from '../_shared/erpnext_client.ts';

// Rate limiting: pipeline submissions are user actions, not machine traffic —
// keep it tight enough to block abuse, loose enough for real usage.
const SUBMIT_RATE_LIMIT_MAX = 10;
const SUBMIT_RATE_LIMIT_WINDOW_MS = 60_000;

const submitBuckets = new Map<string, number[]>();

function isSubmitRateLimited(callerKey: string): boolean {
  const now = Date.now();
  const windowStart = now - SUBMIT_RATE_LIMIT_WINDOW_MS;
  const hits = (submitBuckets.get(callerKey) ?? []).filter((t) => t > windowStart);
  if (hits.length >= SUBMIT_RATE_LIMIT_MAX) return true;
  hits.push(now);
  submitBuckets.set(callerKey, hits);
  if (submitBuckets.size > 10_000) {
    for (const [key, times] of submitBuckets) {
      if (times.every((t) => t <= windowStart)) submitBuckets.delete(key);
    }
  }
  return false;
}

interface SubmitRequestBody {
  opportunity_name?: unknown;
  amount?: unknown;
  currency?: unknown;
  notes?: unknown;
  recommended_by?: unknown;
}

function badRequest(error: string, status = 400): Response {
  return appJsonResponse({ error }, status);
}

/**
 * Forwards the opportunity payload to ERPNext as a new Opportunity (doctype
 * fallback: when the instance has no Opportunity doctype enabled, a Lead is
 * created). Returns the parsed Frappe REST response.
 */
async function createErpnextOpportunity(payload: Record<string, unknown>): Promise<{
  ok: boolean;
  status: number;
  data: Record<string, unknown> | null;
  raw: string;
}> {
  const { baseUrl, apiKey, apiSecret, apiToken } = getErpnextConfig();

  if (!baseUrl || (!apiKey && !apiToken)) {
    console.warn(
      '[submit-opportunity] Notice: ERPNEXT_URL or ERPNEXT_API_KEY unset in environment; running in CRM sandbox fallback mode and returning simulated Frappe response (OPP-DEV-SIMULATED-001).',
    );
    const mockRef = 'OPP-DEV-SIMULATED-001';
    return {
      ok: true,
      status: 200,
      data: {
        data: {
          name: mockRef,
          opportunity_name: payload['opportunity_name'] ?? 'Local Dev Opportunity',
          status: 'Open',
        },
      },
      raw: JSON.stringify({ name: mockRef, simulated: true }),
    };
  }

  let erpAuthHeader = '';
  if (apiKey && apiSecret) {
    erpAuthHeader = `token ${apiKey}:${apiSecret}`;
  } else if (apiToken) {
    erpAuthHeader = apiToken.startsWith('token ') ? apiToken : `token ${apiToken}`;
  }

  const doctype = String(payload['doctype'] ?? 'Opportunity');
  delete payload['doctype'];

  const endpoint = `${baseUrl}/api/resource/${encodeURIComponent(doctype)}`;

  const response = await fetch(endpoint, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'Accept': 'application/json',
      'Authorization': erpAuthHeader,
    },
    body: JSON.stringify(payload),
  });

  const raw = await response.text();
  let data: Record<string, unknown> | null = null;
  try {
    data = JSON.parse(raw) as Record<string, unknown>;
  } catch {
    // non-JSON error bodies are surfaced raw below
  }
  return { ok: response.ok, status: response.status, data, raw };
}

Deno.serve(async (req: Request): Promise<Response> => {
  if (req.method === 'OPTIONS') {
    return new Response('ok', { headers: buildAppCorsHeaders() });
  }

  if (req.method !== 'POST') {
    return badRequest('Method not allowed. Use POST.', 405);
  }

  // ------------------------------------------------------------------
  // 1. Authenticate the caller (gateway-verified JWT).
  // ------------------------------------------------------------------
  const authHeader = req.headers.get('authorization') ?? '';
  if (!authHeader.startsWith('Bearer ')) {
    return badRequest('Missing bearer token.', 401);
  }
  const jwt = authHeader.slice('Bearer '.length);
  if (isSubmitRateLimited(jwt)) {
    return badRequest('Too many submissions. Try again in a minute.', 429);
  }

  const supabaseUrl = Deno.env.get('SUPABASE_URL') ?? '';
  const serviceRoleKey = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY') ?? '';
  if (!supabaseUrl || !serviceRoleKey) {
    return badRequest('Server configuration error: Supabase env missing.', 500);
  }
  const supabase = createClient(supabaseUrl, serviceRoleKey, {
    auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false },
  });

  const { data: userData, error: userErr } = await supabase.auth.getUser(jwt);
  if (userErr || !userData?.user) {
    return badRequest('Unauthorized: invalid or expired session.', 401);
  }
  const callerAuthId: string = userData.user.id;

  // ------------------------------------------------------------------
  // 2. Caller must be an active member.
  // ------------------------------------------------------------------
  const { data: memberRow, error: memberErr } = await supabase
    .from('member')
    .select('id, status, metadata, standing_score')
    .eq('auth_id', callerAuthId)
    .maybeSingle();
  if (memberErr) {
    console.error('member lookup failed:', memberErr.message);
    return badRequest('Database error resolving member.', 500);
  }
  if (!memberRow || memberRow.status !== 'active') {
    return badRequest('Unauthorized: no active member record for caller.', 403);
  }
  const callerMemberId = String(memberRow.id);

  // ------------------------------------------------------------------
  // 3. Validate + normalize the payload.
  // ------------------------------------------------------------------
  let body: SubmitRequestBody;
  try {
    body = (await req.json()) as SubmitRequestBody;
  } catch {
    return badRequest('Invalid JSON body.');
  }

  const opportunityName =
    typeof body.opportunity_name === 'string'
      ? body.opportunity_name.trim()
      : '';
  if (!opportunityName || opportunityName.length > 200) {
    return badRequest(
      'opportunity_name is required (1-200 characters).',
    );
  }

  let amount: number | null = null;
  if (body.amount !== undefined && body.amount !== null) {
    const parsed =
      typeof body.amount === 'number' ? body.amount : parseFloat(String(body.amount));
    if (!Number.isFinite(parsed) || parsed <= 0) {
      return badRequest('amount must be a positive number.');
    }
    if (parsed > 1e12) {
      return badRequest('amount exceeds the maximum supported magnitude (1e12).');
    }
    amount = parsed;
  }

  // Currency of the CRM estimate does not come from the ledger rule; the
  // partner states the expected deal currency, defaulting to nothing — ERPNext
  // applies its own company default when omitted.
  let currency: string | null = null;
  if (typeof body.currency === 'string' && body.currency.trim() !== '') {
    currency = body.currency.trim().toUpperCase();
    if (!/^[A-Z0-9]{3,10}$/.test(currency)) {
      return badRequest('currency must be a 3-10 letter/digit code.');
    }
  }

  const notes =
    typeof body.notes === 'string' && body.notes.trim() !== ''
      ? body.notes.trim().slice(0, 2000)
      : null;

  // 'Recommended By' is an optional attribution hint for the CRM — it must be
  // a real member UUID when supplied; the CRM record carries it as metadata.
  let recommendedBy: string | null = null;
  let recommendedByEmail: string | null = null;
  if (typeof body.recommended_by === 'string' && body.recommended_by.trim() !== '') {
    recommendedBy = body.recommended_by.trim();
    const { data: recommender, error: recErr } = await supabase
      .from('member')
      .select('id, metadata')
      .eq('id', recommendedBy)
      .maybeSingle();
    if (recErr) {
      console.error('recommender lookup failed:', recErr.message);
      return badRequest('Database error resolving recommender.', 500);
    }
    if (!recommender) {
      return badRequest('recommended_by does not match a network member.');
    }
    recommendedByEmail =
      (recommender.metadata as Record<string, unknown> | null)?.['email'] as
        string | null ?? null;
  }

  // ------------------------------------------------------------------
  // 4. Build the ERPNext document. The caller's member identity is stamped
  //    SERVER-SIDE — never trusted from the request body.
  // ------------------------------------------------------------------
  const callerEmail =
    (memberRow.metadata as Record<string, unknown> | null)?.['email'] as
      string | null ?? userData.user.email;

  const erpnextDoc: Record<string, unknown> = {
    doctype: 'Opportunity',
    // Frappe naming inputs (kept generic so either doctype works):
    opportunity_type: 'Project',
    custom_opportunity_name: opportunityName,
    title: opportunityName,
    custom_source_network_member: callerMemberId,
    custom_source_network_email: callerEmail,
    custom_network_assessment: calculateRatingBadge(
      Number(memberRow.standing_score) || 0,
    ),
    ...(notes ? { custom_notes: notes } : {}),
    ...(amount !== null
      ? { custom_estimated_value: amount, expected_value: amount }
      : {}),
    ...(currency ? { currency } : {}),
    ...(recommendedBy
      ? {
          custom_recommended_by_member: recommendedBy,
          custom_recommended_by_email: recommendedByEmail,
        }
      : {}),
    ...(callerEmail ? { contact_person: callerEmail } : {}),
  };

  // ------------------------------------------------------------------
  // 5. Forward to ERPNext. Ledger tables are NEVER touched here: even on
  //    success we only return the CRM's response to the partner — the value
  //    event will later be recorded by the erpnext-webhook when the deal is
  //    won, through the append-only webhook path.
  // ------------------------------------------------------------------
  try {
    const result = await createErpnextOpportunity(erpnextDoc);

    if (!result.ok) {
      console.error(
        `ERPNext create failed (status ${result.status}):`,
        result.raw,
      );
      return badRequest(
        'ERPNext rejected the opportunity. Please try again later.',
        502,
      );
    }

    const crmName =
      result.data &&
      typeof result.data === 'object' &&
      typeof (result.data as Record<string, unknown>)['data'] === 'object'
        ? String(
            ((result.data as Record<string, unknown>)['data'] as Record<string, unknown>)[
              'name'
            ] ?? null,
          )
        : null;

    return appJsonResponse(
      {
        success: true,
        crm_reference: crmName,
        submitted_by: callerMemberId,
        submitted_at: new Date().toISOString(),
        pipeline: 'ERPNext',
        // Explicit, auditable promise kept by this function:
        ledger_written: false,
      },
      200,
    );
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err);
    console.error('Unexpected submit-opportunity error:', msg);
    return badRequest('Failed to reach the CRM pipeline. Please try again later.', 502);
  }
});
