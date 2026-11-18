import type { KeyObject } from "node:crypto";
import { tokenHash, unseal } from "../crypto/seal.js";
import { invitationEmail, type EmailTransport } from "../email/transport.js";
import { PermanentJobError, type JobContext } from "./handlers.js";

/** Worker-side e-mail configuration; absent → `email.invitation` jobs are not claimed. */
export interface EmailContext {
  transport: EmailTransport;
  /** RSA private key matching the gateway's INVITE_SEAL_PUBLIC_KEY. */
  sealKey: KeyObject;
  /** Frontend origin the join link points at (`<APP_BASE_URL>/join?token=…`). */
  appBaseUrl: string;
}

interface InvitationCtx {
  invitation_id: string;
  status: string;
  email: string;
  token_hash: string;
  expires_at: string;
  inviter_status: string | null;
  inviter_name: string | null;
  inviter_email: string | null;
}

/**
 * `email.invitation`: decrypts the sealed token, proves it is the
 * invitation's token (sha256 = token_hash), and sends the join link.
 *
 * Re-checked at send time, not only at queue time: the invitation must still
 * be pending and unexpired and the inviter still active — otherwise the job
 * is dead-lettered (the token would be useless or the inviter is sanctioned).
 * The sealed secret is wiped by trigger when the job reaches done/dead.
 */
export async function sendInvitationEmail(
  ctx: JobContext & { email: EmailContext },
  invitationId: string,
  sealed: string | null,
): Promise<string> {
  if (!sealed) throw new PermanentJobError("sealed secret missing");
  const { rows } = await ctx.pool.query<{ r: InvitationCtx }>("select public.invitation_email_context($1::uuid) as r", [
    invitationId,
  ]);
  const inv = rows[0]?.r;
  if (!inv) throw new PermanentJobError("record not found");
  if (inv.status !== "pending") throw new PermanentJobError(`invitation ${inv.status}`);
  if (new Date(inv.expires_at).getTime() <= Date.now()) throw new PermanentJobError("invitation expired");
  if (inv.inviter_status !== "active") throw new PermanentJobError("inviter not active");

  let token: string;
  try {
    token = unseal(ctx.email.sealKey, sealed);
  } catch {
    // Wrong key pair between gateway and worker, or a tampered row.
    throw new PermanentJobError("sealed secret unreadable (seal key mismatch?)");
  }
  if (tokenHash(token) !== inv.token_hash) throw new PermanentJobError("sealed secret does not match the invitation");

  const joinUrl = `${ctx.email.appBaseUrl.replace(/\/+$/, "")}/join?token=${encodeURIComponent(token)}`;
  const inviter = inv.inviter_name?.trim() || inv.inviter_email || "A Cygnite.Africa member";
  const sent = await ctx.email.transport.send({
    to: inv.email,
    ...invitationEmail(inviter, joinUrl),
    idempotencyKey: `invitation:${inv.invitation_id}`,
  });
  return `sent via ${ctx.email.transport.name}${sent.id ? ` (${sent.id})` : ""}`;
}
