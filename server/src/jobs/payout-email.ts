import { payoutDestinationChangedEmail } from "../email/transport.js";
import type { EmailContext } from "./invitation-email.js";
import { PermanentJobError, type JobContext } from "./handlers.js";

interface DestinationCtx {
  member_id: string;
  email: string | null;
  name: string | null;
  method: "mpesa" | "bank";
  destination_hint: string;
  version: number;
  changed_at: string;
  payouts_available_at: string;
}

/**
 * `email.payout_destination_changed`: tells the member their payout
 * destination changed (masked hint only) and when payouts resume. Sent
 * whatever the member's status: it is a security notice. A job for an older
 * version completes without sending once a newer change exists (that change
 * has its own job and notice).
 */
export async function sendPayoutDestinationEmail(
  ctx: JobContext & { email: EmailContext },
  memberId: string,
  version: number,
): Promise<string> {
  const { rows } = await ctx.pool.query<{ r: DestinationCtx }>(
    "select public.payout_destination_email_context($1::uuid) as r",
    [memberId],
  );
  const d = rows[0]?.r;
  if (!d) throw new PermanentJobError("record not found");
  if (d.version > version) return `superseded by version ${d.version}`;
  if (d.version !== version) throw new PermanentJobError("destination version not found");
  if (!d.email) throw new PermanentJobError("member has no e-mail address");

  const sent = await ctx.email.transport.send({
    to: d.email,
    ...payoutDestinationChangedEmail({
      name: d.name?.trim() || "member",
      method: d.method,
      hint: d.destination_hint,
      changedAt: new Date(d.changed_at),
      availableAt: new Date(d.payouts_available_at),
      appUrl: `${ctx.email.appBaseUrl.replace(/\/+$/, "")}/rewards`,
    }),
    idempotencyKey: `payout-destination:${d.member_id}:${d.version}`,
  });
  return `sent via ${ctx.email.transport.name}${sent.id ? ` (${sent.id})` : ""}`;
}
