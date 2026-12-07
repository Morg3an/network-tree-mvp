/**
 * Outbound e-mail for the worker. Two transports:
 *
 *   - mailpit: the local Supabase stack's Mailpit (http://127.0.0.1:54324),
 *     HTTP send API `POST /api/v1/send`. Nothing leaves the machine. Refused
 *     when NODE_ENV=production (worker-env.ts).
 *   - resend:  `POST https://api.resend.com/emails` with an Idempotency-Key, so
 *     a retry after a lost response does not send twice (Resend keeps keys 24 h).
 *
 * Errors carry an HTTP status only — never the response body (it can echo the
 * recipient) — so last_error stays PII-free.
 */

export interface EmailMessage {
  to: string;
  subject: string;
  html: string;
  text: string;
  /** Stable per logical message (e.g. `invitation:<id>`); Resend dedupes on it. */
  idempotencyKey: string;
}

export interface EmailTransport {
  readonly name: "mailpit" | "resend";
  send(message: EmailMessage): Promise<{ id: string }>;
}

/** 4xx (except 408/429): the request itself is wrong; retrying cannot help. */
export class EmailError extends Error {
  override name = "EmailError";
  constructor(
    readonly transport: string,
    readonly status: number | null,
    readonly permanent: boolean,
  ) {
    super(status === null ? `${transport} unreachable` : `${transport} HTTP ${status}`);
  }
}

export interface FromAddress {
  email: string;
  name?: string | undefined;
}

/** Parses `Name <addr@host>` or a bare address. */
export function parseFrom(value: string): FromAddress {
  const m = /^\s*(.*?)\s*<([^<>\s]+@[^<>\s]+)>\s*$/.exec(value);
  if (m) return m[1] ? { email: m[2]!, name: m[1].replace(/^"|"$/g, "") } : { email: m[2]! };
  return { email: value.trim() };
}

const formatFrom = (f: FromAddress) => (f.name ? `${f.name} <${f.email}>` : f.email);

async function post(transport: string, url: string, init: RequestInit, timeoutMs: number): Promise<Response> {
  let res: Response;
  try {
    res = await fetch(url, { ...init, method: "POST", redirect: "error", signal: AbortSignal.timeout(timeoutMs) });
  } catch {
    throw new EmailError(transport, null, false);
  }
  if (!res.ok) {
    await res.body?.cancel();
    const permanent = res.status >= 400 && res.status < 500 && res.status !== 408 && res.status !== 429;
    throw new EmailError(transport, res.status, permanent);
  }
  return res;
}

export function createMailpitTransport(baseUrl: string, from: FromAddress, timeoutMs = 8000): EmailTransport {
  const url = `${baseUrl.replace(/\/+$/, "")}/api/v1/send`;
  return {
    name: "mailpit",
    async send(m) {
      const res = await post(
        "mailpit",
        url,
        {
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            From: { Email: from.email, Name: from.name ?? "" },
            To: [{ Email: m.to }],
            Subject: m.subject,
            HTML: m.html,
            Text: m.text,
            Headers: { "X-Idempotency-Key": m.idempotencyKey },
          }),
        },
        timeoutMs,
      );
      const body = (await res.json().catch(() => ({}))) as { ID?: unknown };
      return { id: typeof body.ID === "string" ? body.ID : "" };
    },
  };
}

export const RESEND_ENDPOINT = "https://api.resend.com/emails";

export function createResendTransport(
  apiKey: string,
  from: FromAddress,
  timeoutMs = 8000,
  /** Tests only: a local stand-in for the Resend API. */
  endpoint = RESEND_ENDPOINT,
): EmailTransport {
  return {
    name: "resend",
    async send(m) {
      const res = await post(
        "resend",
        endpoint,
        {
          headers: {
            authorization: `Bearer ${apiKey}`,
            "content-type": "application/json",
            "idempotency-key": m.idempotencyKey,
          },
          body: JSON.stringify({ from: formatFrom(from), to: [m.to], subject: m.subject, html: m.html, text: m.text }),
        },
        timeoutMs,
      );
      const body = (await res.json().catch(() => ({}))) as { id?: unknown };
      return { id: typeof body.id === "string" ? body.id : "" };
    },
  };
}

const escapeHtml = (s: string) =>
  s.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);

/** Same copy and layout as supabase/functions/send-invitation-email (replaced at cutover). */
export function invitationEmail(inviter: string, joinUrl: string): { subject: string; html: string; text: string } {
  const who = escapeHtml(inviter);
  const url = escapeHtml(joinUrl);
  const html = `<!DOCTYPE html>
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
                  <strong>${who}</strong> has invited you to join their trust network on Cygnite.Africa.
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
  const text = [
    "You're invited to the Network Tree",
    "",
    `${inviter} has invited you to join their trust network on Cygnite.Africa.`,
    "",
    `Join: ${joinUrl}`,
    "",
    "This link is single-use and expires in 72 hours. If you did not expect this invitation, you can safely ignore this email.",
  ].join("\n");
  return { subject: "You're invited to the Network Tree", html, text };
}

/**
 * Security notice after a payout destination change (migration
 * 20261118000000). Carries only the masked destination and the time payouts
 * resume, never the full number.
 */
export function payoutDestinationChangedEmail(input: {
  name: string;
  method: "mpesa" | "bank";
  hint: string;
  changedAt: Date;
  availableAt: Date;
  appUrl: string;
}): { subject: string; html: string; text: string } {
  const fmt = (d: Date) =>
    new Intl.DateTimeFormat("en-KE", { timeZone: "Africa/Nairobi", dateStyle: "medium", timeStyle: "short" }).format(d) +
    " EAT";
  const method = input.method === "mpesa" ? "M-Pesa number" : "bank account";
  const name = escapeHtml(input.name);
  const hint = escapeHtml(input.hint);
  const url = escapeHtml(input.appUrl);
  const subject = "Your payout destination was changed";
  const html = `<!DOCTYPE html>
<html>
  <body style="margin:0;padding:0;background:#f6f7f9;font-family:Arial,Helvetica,sans-serif;">
    <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:#f6f7f9;padding:24px 12px;">
      <tr>
        <td align="center">
          <table role="presentation" width="520" cellpadding="0" cellspacing="0" style="background:#ffffff;border-radius:8px;padding:32px;border:1px solid #e5e7eb;">
            <tr>
              <td>
                <h1 style="margin:0 0 12px;font-size:20px;color:#111827;">${subject}</h1>
                <p style="margin:0 0 16px;font-size:14px;line-height:1.6;color:#374151;">Hello ${name},</p>
                <p style="margin:0 0 16px;font-size:14px;line-height:1.6;color:#374151;">
                  Your Network Tree payouts now go to the ${method} <strong>${hint}</strong>
                  (changed ${escapeHtml(fmt(input.changedAt))}).
                </p>
                <p style="margin:0 0 16px;font-size:14px;line-height:1.6;color:#374151;">
                  For your protection, payouts are on hold until ${escapeHtml(fmt(input.availableAt))}.
                </p>
                <p style="margin:0 0 24px;font-size:14px;line-height:1.6;color:#b91c1c;">
                  If you did not make this change, sign in, change your password and contact an administrator straight away.
                </p>
                <p style="margin:0;font-size:12px;line-height:1.6;color:#6b7280;word-break:break-all;">${url}</p>
              </td>
            </tr>
          </table>
        </td>
      </tr>
    </table>
  </body>
</html>`;
  const text = [
    subject,
    "",
    `Hello ${input.name},`,
    "",
    `Your Network Tree payouts now go to the ${method} ${input.hint} (changed ${fmt(input.changedAt)}).`,
    `For your protection, payouts are on hold until ${fmt(input.availableAt)}.`,
    "",
    "If you did not make this change, sign in, change your password and contact an administrator straight away.",
    "",
    input.appUrl,
  ].join("\n");
  return { subject, html, text };
}

/**
 * Group event notices (published / reminder / cancelled). Never carries the
 * meeting link: members open the event page, which shows it only to those
 * who answered going or maybe.
 */
export function groupEventEmail(input: {
  kind: "published" | "reminder" | "cancelled";
  name: string;
  groupName: string;
  title: string;
  startsAt: Date;
  endsAt: Date;
  locationKind: "in_person" | "online";
  location: string | null;
  cancelReason: string | null;
  appUrl: string;
}): { subject: string; html: string; text: string } {
  const fmt = (d: Date) =>
    new Intl.DateTimeFormat("en-KE", { timeZone: "Africa/Nairobi", dateStyle: "medium", timeStyle: "short" }).format(d) +
    " EAT";
  const subject =
    input.kind === "published"
      ? `New event in ${input.groupName}: ${input.title}`
      : input.kind === "reminder"
        ? `Reminder: ${input.title} starts ${fmt(input.startsAt)}`
        : `Cancelled: ${input.title}`;
  const where =
    input.locationKind === "online"
      ? "Online (the meeting link is on the event page once you answer going or maybe)"
      : (input.location ?? "See the event page");
  const lines = [
    `When: ${fmt(input.startsAt)} to ${fmt(input.endsAt)}`,
    `Where: ${where}`,
    ...(input.kind === "cancelled" && input.cancelReason ? [`Reason: ${input.cancelReason}`] : []),
  ];
  const intro =
    input.kind === "published"
      ? `${input.groupName} has a new event: ${input.title}.`
      : input.kind === "reminder"
        ? `${input.title} (${input.groupName}) starts within a day.`
        : `${input.title} (${input.groupName}) has been cancelled.`;
  const html = `<!DOCTYPE html>
<html>
  <body style="margin:0;padding:0;background:#f6f7f9;font-family:Arial,Helvetica,sans-serif;">
    <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:#f6f7f9;padding:24px 12px;">
      <tr>
        <td align="center">
          <table role="presentation" width="520" cellpadding="0" cellspacing="0" style="background:#ffffff;border-radius:8px;padding:32px;border:1px solid #e5e7eb;">
            <tr>
              <td>
                <h1 style="margin:0 0 12px;font-size:20px;color:#111827;">${escapeHtml(subject)}</h1>
                <p style="margin:0 0 16px;font-size:14px;line-height:1.6;color:#374151;">Hello ${escapeHtml(input.name)},</p>
                <p style="margin:0 0 16px;font-size:14px;line-height:1.6;color:#374151;">${escapeHtml(intro)}</p>
                ${lines
                  .map((l) => `<p style="margin:0 0 8px;font-size:14px;line-height:1.6;color:#374151;">${escapeHtml(l)}</p>`)
                  .join("\n                ")}
                <p style="margin:16px 0 0;font-size:12px;line-height:1.6;color:#6b7280;word-break:break-all;">${escapeHtml(input.appUrl)}</p>
              </td>
            </tr>
          </table>
        </td>
      </tr>
    </table>
  </body>
</html>`;
  const text = [subject, "", `Hello ${input.name},`, "", intro, ...lines, "", input.appUrl].join("\n");
  return { subject, html, text };
}
