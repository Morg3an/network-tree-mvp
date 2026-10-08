// supabase/functions/send-invitation-email/index.ts
//
// Sends an invitation email via Resend for a token the caller already holds.
// The Edge Function is a *relay only*: it never mints tokens (that is
// create_invitation's job) and never returns them — the raw token exists only
// in the inviter's browser, and only its SHA-256 hash is stored in the DB.
// Security model:
//   1. Supabase gateway JWT verification (default, no verify_jwt override).
//   2. Caller must be an authenticated, active member (member.auth_id match).
//   3. Caller must own the invitation (inviter_id = their member id).
//   4. Caller must present the raw token, whose SHA-256 hash must match the
//      stored hash — the function can only re-deliver a token the caller
//      already has, so a leaked DB row alone is useless for sending.
//   5. The join URL is built server-side from APP_BASE_URL — the client
//      cannot inject a phishing link into the email body.
//   6. Per-caller rate limit (sliding window, shared helper).

import { appJsonResponse, buildAppCorsHeaders } from '../_shared/cors.ts';
import { createClient } from 'npm:@supabase/supabase-js@2';

const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const EMAIL_RE = /^[^@\s]+@[^@\s]+\.[^@\s]+$/;

// Rate limiting for email sending: much tighter than the webhook's general
// limit — each successful send costs real money and reputation.
const EMAIL_RATE_LIMIT_MAX = 10;
const EMAIL_RATE_LIMIT_WINDOW_MS = 60_000;

const emailBuckets = new Map<string, number[]>();

function isEmailRateLimited(callerKey: string): boolean {
  const now = Date.now();
  const windowStart = now - EMAIL_RATE_LIMIT_WINDOW_MS;
  const hits = (emailBuckets.get(callerKey) ?? []).filter((t) => t > windowStart);
  if (hits.length >= EMAIL_RATE_LIMIT_MAX) return true;
  hits.push(now);
  emailBuckets.set(callerKey, hits);
  if (emailBuckets.size > 10_000) {
    for (const [key, times] of emailBuckets) {
      if (times.every((t) => t <= windowStart)) emailBuckets.delete(key);
    }
  }
  return false;
}

interface SendRequestBody {
  invitation_id?: unknown;
  token?: unknown;
}

function badRequest(error: string, status = 400): Response {
  return appJsonResponse({ error }, status);
}

async function sha256Hex(input: string): Promise<string> {
  const bytes = await crypto.subtle.digest(
    'SHA-256',
    new TextEncoder().encode(input),
  );
  return Array.from(new Uint8Array(bytes))
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('');
}

async function verifyResendConfig(): Promise<string | null> {
  const apiKey = Deno.env.get('RESEND_API_KEY')?.trim();
  if (!apiKey) {
    return 'Email delivery is not configured (RESEND_API_KEY missing). Copy the join link instead.';
  }
  if (!/^re_[A-Za-z0-9_]{20,}$/.test(apiKey)) {
    return 'Email delivery is misconfigured (RESEND_API_KEY format invalid).';
  }
  return null;
}

interface ResendSendResult {
  ok: boolean;
  status: number;
  body: string;
}

async function sendViaResend(
  apiKey: string,
  from: string,
  to: string,
  subject: string,
  html: string,
): Promise<ResendSendResult> {
  const resp = await fetch('https://api.resend.com/emails', {
    method: 'POST',
    headers: {
      'Authorization': `Bearer ${apiKey}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      from,
      to: [to],
      subject,
      html,
    }),
  });
  const body = await resp.text();
  return { ok: resp.ok, status: resp.status, body };
}

function buildInvitationEmailHtml(joinUrl: string, inviterEmail: string): string {
  const esc = (s: string): string =>
    s.replace(/[&<>"']/g, (c) => {
      switch (c) {
        case '&': return '&amp;';
        case '<': return '&lt;';
        case '>': return '&gt;';
        case '"': return '&quot;';
        default: return '&#39;';
      }
    });
  const inviter = esc(inviterEmail);
  const url = esc(joinUrl);

  return `<!DOCTYPE html>
<html>
  <body style="margin:0;padding:0;background:#f6f7f9;font-family:Arial,Helvetica,sans-serif;">
    <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:#f6f7f9;padding:24px 12px;">
      <tr>
        <td align="center">
          <table role="presentation" width="520" cellpadding="0" cellspacing="0" style="background:#ffffff;border-radius:8px;padding:32px;border:1px solid #e5e7eb;">
            <tr>
              <td>
                <h1 style="margin:0 0 12px;font-size:20px;color:#111827;">You're invited to the Network Tree</h1>
                <p style="margin:0 0 16px;font-size:14px;line-height:1.6;color:#374151;">
                  <strong>${inviter}</strong> has invited you to join their trust network on Cygnite.Africa.
                </p>
                <p style="margin:0 0 24px;font-size:14px;line-height:1.6;color:#374151;">
                  This link is single-use and expires in 72 hours. If you did not expect this
                  invitation, you can safely ignore this email.
                </p>
                <p style="margin:0 0 24px;">
                  <a href="${url}" style="display:inline-block;background:#4f46e5;color:#ffffff;text-decoration:none;padding:12px 24px;border-radius:6px;font-size:14px;font-weight:600;">Join the network</a>
                </p>
                <p style="margin:0;font-size:12px;line-height:1.6;color:#6b7280;word-break:break-all;">
                  Or paste this link into your browser:<br/>${url}
                </p>
              </td>
      </tr>
          </table>
        </td>
      </tr>
    </table>
  </body>
</html>`;
}

Deno.serve(async (req: Request): Promise<Response> => {
  if (req.method === 'OPTIONS') {
    return new Response('ok', { headers: buildAppCorsHeaders() });
  }

  if (req.method !== 'POST') {
    return badRequest('Method not allowed. Use POST.', 405);
  }

  // Rate limit BEFORE any expensive work (per-JWT, not per-IP — JWT is the
  // authenticated identity here).
  const authHeader = req.headers.get('authorization') ?? '';
  if (!authHeader.startsWith('Bearer ')) {
    return badRequest('Missing bearer token.', 401);
  }
  const jwt = authHeader.slice('Bearer '.length);
  if (isEmailRateLimited(jwt)) {
    return badRequest('Email rate limit exceeded. Try again in a minute.', 429);
  }

  const appBaseUrl = (Deno.env.get('APP_BASE_URL') || '').trim();
  if (!appBaseUrl) {
    console.error('APP_BASE_URL is not configured; refusing to build join links');
    return badRequest('Server configuration error: APP_BASE_URL missing.', 500);
  }

  const configErr = await verifyResendConfig();
  if (configErr) {
    console.error('Resend config check failed:', configErr);
    return badRequest(configErr, 503);
  }
  const resendApiKey = Deno.env.get('RESEND_API_KEY')!.trim();

  // ------------------------------------------------------------------
  // 1. Authenticate the caller via Supabase Auth (JWT from the gateway).
  // ------------------------------------------------------------------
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
    .select('id, status')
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
  // 3. Parse + validate body.
  // { invitation_id, token } — token is the RAW string the inviter holds.
  // ------------------------------------------------------------------
  let body: SendRequestBody;
  try {
    body = (await req.json()) as SendRequestBody;
  } catch {
    return badRequest('Invalid JSON body.');
  }

  const invitationId = typeof body.invitation_id === 'string' ? body.invitation_id : '';
  const rawToken = typeof body.token === 'string' ? body.token : '';
  if (!UUID_RE.test(invitationId)) {
    return badRequest('invitation_id must be a valid UUID.');
  }
  if (rawToken.length < 20 || rawToken.length > 200) {
    return badRequest('token length invalid.');
  }

  // ------------------------------------------------------------------
  // 4. Load the invitation; caller must own it and hold the raw token.
  // ------------------------------------------------------------------
  const { data: invitation, error: invErr } = await supabase
    .from('invitation')
    .select('id, inviter_id, email, status, expires_at')
    .eq('id', invitationId)
    .maybeSingle();
  if (invErr) {
    console.error('invitation lookup failed:', invErr.message);
    return badRequest('Database error loading invitation.', 500);
  }
  if (!invitation || invitation.inviter_id !== callerMemberId) {
    // Uniform error for not-found and not-owner (no existence leak).
    return badRequest('Invitation not found.', 404);
  }
  if (invitation.status !== 'pending') {
    return badRequest('Invitation is not pending.', 409);
  }
  const expiresAt = Date.parse(invitation.expires_at);
  if (Number.isNaN(expiresAt) || expiresAt <= Date.now()) {
    return badRequest('Invitation is not pending.', 409);
  }

  const tokenHash = await sha256Hex(rawToken);
  const { data: hashRow, error: hashErr } = await supabase
    .from('invitation')
    .select('token_hash')
    .eq('id', invitationId)
    .maybeSingle();
  if (hashErr || !hashRow) {
    console.error('token_hash lookup failed:', hashErr?.message ?? 'missing');
    return badRequest('Database error verifying token.', 500);
  }
  const storedHash = String(hashRow.token_hash ?? '');
  if (tokenHash !== storedHash) {
    return badRequest('Invitation not found.', 404); // same uniform error
  }

  // ------------------------------------------------------------------
  // 5. Build the join URL server-side and send via Resend.
  // ------------------------------------------------------------------
  const joinUrl = `${appBaseUrl.replace(/\/+$/, '')}/join?token=${encodeURIComponent(rawToken)}`;
  const html = buildInvitationEmailHtml(joinUrl, userData.user.email ?? '');

  // RESEND_FROM_EMAIL requires a verified domain on Resend. Until DNS
  // verification completes, leave it unset and the Resend test sender
  // (onboarding@resend.dev) is used — deliverable to any address while
  // your account is unverified.
  const fromEmail = (Deno.env.get('RESEND_FROM_EMAIL') || 'onboarding@resend.dev').trim();
  const result = await sendViaResend(
    resendApiKey,
    fromEmail,
    invitation.email,
    `You're invited to the Network Tree`,
    html,
  );
  if (!result.ok) {
    console.error(`Resend send failed (${result.status}):`, result.body);
    return badRequest('Failed to send the invitation email. Try again later.', 502);
  }

  return appJsonResponse(
    {
      success: true,
      invitation_id: invitation.id,
      email: invitation.email,
      sent_at: new Date().toISOString(),
    },
    200,
  );
});
