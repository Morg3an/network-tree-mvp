import { sql } from "drizzle-orm";
import { z } from "zod";
import type { FastifyInstance } from "fastify";
import type { Pools } from "../../db/pools.js";
import { firstRow } from "../../db/context.js";
import { withAccess } from "../../plugins/access.js";
import { defineRoute } from "../../http/route.js";

/**
 * Group events (20261205000000). Leads and admins create, edit, publish,
 * cancel and record attendance; active members of the group RSVP. Every rule
 * (capacity and waitlist, the code of conduct, who may see the meeting link)
 * lives in the RPCs. Events never touch the ledger.
 */
export interface GroupEventsDeps {
  pools: Pools;
}

type In<S extends z.ZodType> = z.input<S>;
const ts = z.string();
const idParams = z.object({ id: z.guid() });

const eventStatus = z.enum(["draft", "published", "cancelled"]);
const rsvpStatus = z.enum(["going", "waitlisted", "maybe", "declined"]);

export const groupEventSchema = z.looseObject({
  id: z.guid(),
  group_id: z.guid(),
  title: z.string(),
  description: z.string().nullable(),
  starts_at: ts,
  ends_at: ts,
  location_kind: z.enum(["in_person", "online"]),
  location: z.string().nullable(),
  /** Leads, admins and members whose RSVP is going or maybe only. */
  meeting_url: z.string().nullable(),
  capacity: z.number().int().nullable(),
  status: eventStatus,
  cancel_reason: z.string().nullable(),
  created_at: ts,
  published_at: ts.nullable(),
  created_by_name: z.string().nullable(),
  going_count: z.number().int(),
  maybe_count: z.number().int(),
  waitlist_count: z.number().int(),
  my_rsvp: rsvpStatus.nullable(),
});

export const groupEventListSchema = z.object({
  group_id: z.guid(),
  can_manage: z.boolean(),
  events: z.array(groupEventSchema),
});

export const rsvpListSchema = z.object({
  event_id: z.guid(),
  can_manage: z.boolean(),
  rsvps: z.array(
    z.looseObject({
      member_id: z.guid(),
      full_name: z.string().nullable(),
      status: rsvpStatus,
      responded_at: ts,
      is_self: z.boolean(),
      /** Leads and admins only. */
      attended: z.boolean().nullable().optional(),
    }),
  ),
});

const eventWriteSchema = z.looseObject({ success: z.literal(true), event_id: z.guid(), status: eventStatus });
const rsvpResultSchema = z.looseObject({ success: z.literal(true), event_id: z.guid(), status: rsvpStatus });
const attendanceResultSchema = z.looseObject({
  success: z.literal(true),
  event_id: z.guid(),
  member_id: z.guid(),
  attended: z.boolean(),
});

/** Whole value for create and update; the RPC validates the combination. */
const eventBody = z.strictObject({
  title: z.string().trim().min(3).max(140),
  description: z.string().trim().max(2000).nullable(),
  starts_at: z.iso.datetime({ offset: true }),
  ends_at: z.iso.datetime({ offset: true }),
  location_kind: z.enum(["in_person", "online"]),
  location: z.string().trim().max(300).nullable(),
  meeting_url: z.string().trim().max(500).nullable(),
  capacity: z.number().int().min(1).max(10_000).nullable(),
});
type EventBody = z.infer<typeof eventBody>;

const eventArgs = (b: EventBody) =>
  sql`${b.title}, ${b.description}::text, ${b.starts_at}::timestamptz, ${b.ends_at}::timestamptz,
      ${b.location_kind}, ${b.location}::text, ${b.meeting_url}::text, ${b.capacity}::int`;

export async function groupEventRoutes(app: FastifyInstance, { pools }: GroupEventsDeps): Promise<void> {
  /** Events of a group (newest first, ≤ 200). Admins and active members; drafts for leads and admins. */
  defineRoute(app, {
    method: "GET",
    url: "/v1/groups/:id/events",
    summary: "Events of a group",
    tag: "groups",
    access: "user",
    params: idParams,
    response: groupEventListSchema,
    handler: async ({ req, params }) =>
      withAccess(req, pools, async ({ tx }) => {
        const result = await tx.execute(sql`select public.get_group_events(${params.id}::uuid) as r`);
        return firstRow<{ r: In<typeof groupEventListSchema> }>(result)?.r as In<typeof groupEventListSchema>;
      }),
  });

  /** Create a draft event (leads and admins). Not a manager → 403; invalid → 422. */
  defineRoute(app, {
    method: "POST",
    url: "/v1/groups/:id/events",
    summary: "Create a draft group event (lead or admin)",
    tag: "groups",
    access: "active",
    successStatus: 201,
    params: idParams,
    body: eventBody,
    response: eventWriteSchema,
    handler: async ({ req, params, body }) =>
      withAccess(req, pools, async ({ tx }) => {
        const result = await tx.execute(
          sql`select public.create_group_event(${params.id}::uuid, ${eventArgs(body)}) as r`,
        );
        return firstRow<{ r: In<typeof eventWriteSchema> }>(result)?.r as In<typeof eventWriteSchema>;
      }),
  });

  /** Replace a draft or published event that has not started (whole value). Cancelled/started → 409. */
  defineRoute(app, {
    method: "PUT",
    url: "/v1/group-events/:id",
    summary: "Update a group event (lead or admin)",
    tag: "groups",
    access: "active",
    params: idParams,
    body: eventBody,
    response: eventWriteSchema,
    handler: async ({ req, params, body }) =>
      withAccess(req, pools, async ({ tx }) => {
        const result = await tx.execute(
          sql`select public.update_group_event(${params.id}::uuid, ${eventArgs(body)}) as r`,
        );
        return firstRow<{ r: In<typeof eventWriteSchema> }>(result)?.r as In<typeof eventWriteSchema>;
      }),
  });

  /** Publish a draft; queues a notice e-mail to every active member but the publisher. */
  defineRoute(app, {
    method: "POST",
    url: "/v1/group-events/:id/publish",
    summary: "Publish a group event (lead or admin)",
    tag: "groups",
    access: "active",
    params: idParams,
    response: eventWriteSchema,
    handler: async ({ req, params }) =>
      withAccess(req, pools, async ({ tx }) => {
        const result = await tx.execute(sql`select public.publish_group_event(${params.id}::uuid) as r`);
        return firstRow<{ r: In<typeof eventWriteSchema> }>(result)?.r as In<typeof eventWriteSchema>;
      }),
  });

  /** Cancel with a reason members see; a published event e-mails everyone who answered. */
  defineRoute(app, {
    method: "POST",
    url: "/v1/group-events/:id/cancel",
    summary: "Cancel a group event (lead or admin)",
    tag: "groups",
    access: "active",
    params: idParams,
    body: z.strictObject({ reason: z.string().trim().min(3).max(500) }),
    response: eventWriteSchema,
    handler: async ({ req, params, body }) =>
      withAccess(req, pools, async ({ tx }) => {
        const result = await tx.execute(sql`select public.cancel_group_event(${params.id}::uuid, ${body.reason}) as r`);
        return firstRow<{ r: In<typeof eventWriteSchema> }>(result)?.r as In<typeof eventWriteSchema>;
      }),
  });

  /** Answer going / maybe / declined. Going beyond capacity → waitlisted. */
  defineRoute(app, {
    method: "POST",
    url: "/v1/group-events/:id/rsvp",
    summary: "Answer a group event",
    tag: "groups",
    access: "active",
    params: idParams,
    body: z.strictObject({ response: z.enum(["going", "maybe", "declined"]) }),
    response: rsvpResultSchema,
    handler: async ({ req, params, body }) =>
      withAccess(req, pools, async ({ tx }) => {
        const result = await tx.execute(sql`select public.rsvp_group_event(${params.id}::uuid, ${body.response}) as r`);
        return firstRow<{ r: In<typeof rsvpResultSchema> }>(result)?.r as In<typeof rsvpResultSchema>;
      }),
  });

  /** Who answered (members of the group; attendance flags for leads and admins). */
  defineRoute(app, {
    method: "GET",
    url: "/v1/group-events/:id/rsvps",
    summary: "Answers to a group event",
    tag: "groups",
    access: "user",
    params: idParams,
    response: rsvpListSchema,
    handler: async ({ req, params }) =>
      withAccess(req, pools, async ({ tx }) => {
        const result = await tx.execute(sql`select public.get_group_event_rsvps(${params.id}::uuid) as r`);
        return firstRow<{ r: In<typeof rsvpListSchema> }>(result)?.r as In<typeof rsvpListSchema>;
      }),
  });

  /** Record attendance after the start (leads and admins); a record only, never points. */
  defineRoute(app, {
    method: "PUT",
    url: "/v1/group-events/:id/attendance/:memberId",
    summary: "Record attendance at a group event (lead or admin)",
    tag: "groups",
    access: "active",
    params: z.object({ id: z.guid(), memberId: z.guid() }),
    body: z.strictObject({ attended: z.boolean() }),
    response: attendanceResultSchema,
    handler: async ({ req, params, body }) =>
      withAccess(req, pools, async ({ tx }) => {
        const result = await tx.execute(
          sql`select public.set_group_event_attendance(${params.id}::uuid, ${params.memberId}::uuid, ${body.attended}) as r`,
        );
        return firstRow<{ r: In<typeof attendanceResultSchema> }>(result)?.r as In<typeof attendanceResultSchema>;
      }),
  });
}
