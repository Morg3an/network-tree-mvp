import { groupEventEmail } from "../email/transport.js";
import type { EmailContext } from "./invitation-email.js";
import { PermanentJobError, type JobContext } from "./handlers.js";

interface GroupEventCtx {
  send: boolean;
  skip_reason: string | null;
  event_id: string;
  group_id: string;
  group_name: string;
  title: string;
  starts_at: string;
  ends_at: string;
  location_kind: "in_person" | "online";
  location: string | null;
  cancel_reason: string | null;
  email: string | null;
  name: string | null;
}

const KINDS = new Set(["published", "reminder", "cancelled"]);

/**
 * `email.group_event`: one notice to one member. group_event_email_context
 * decides whether it is still due (event state, membership, RSVP); a notice
 * that is no longer due completes without sending.
 */
export async function sendGroupEventEmail(
  ctx: JobContext & { email: EmailContext },
  eventId: string,
  memberId: string,
  kind: string,
): Promise<string> {
  if (!KINDS.has(kind)) throw new PermanentJobError("unknown notice kind");
  let c: GroupEventCtx | undefined;
  try {
    const { rows } = await ctx.pool.query<{ r: GroupEventCtx }>(
      "select public.group_event_email_context($1::uuid, $2::uuid, $3) as r",
      [eventId, memberId, kind],
    );
    c = rows[0]?.r;
  } catch (err) {
    if ((err as { code?: string }).code === "P0002") throw new PermanentJobError("record not found");
    throw err;
  }
  if (!c) throw new PermanentJobError("record not found");
  if (!c.send || !c.email) return `skipped: ${c.skip_reason ?? "not due"}`;

  const sent = await ctx.email.transport.send({
    to: c.email,
    ...groupEventEmail({
      kind: kind as "published" | "reminder" | "cancelled",
      name: c.name?.trim() || "member",
      groupName: c.group_name,
      title: c.title,
      startsAt: new Date(c.starts_at),
      endsAt: new Date(c.ends_at),
      locationKind: c.location_kind,
      location: c.location,
      cancelReason: c.cancel_reason,
      appUrl: `${ctx.email.appBaseUrl.replace(/\/+$/, "")}/groups/${c.group_id}`,
    }),
    idempotencyKey: `group-event:${eventId}:${kind}:${memberId}`,
  });
  return `sent via ${ctx.email.transport.name}${sent.id ? ` (${sent.id})` : ""}`;
}
