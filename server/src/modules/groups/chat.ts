import { sql } from "drizzle-orm";
import { z } from "zod";
import type { FastifyInstance } from "fastify";
import type { Pools } from "../../db/pools.js";
import { firstRow } from "../../db/context.js";
import { withAccess } from "../../plugins/access.js";
import { defineRoute } from "../../http/route.js";

/**
 * Group chat (20261206000000): one channel per group. Members post, edit and
 * delete their own messages and report others'; leads and admins hide, pin
 * and dismiss reports. Posting rules (membership, posting policy, archived
 * group, code of conduct) live in the RPCs. The client polls the newest page.
 */
export interface GroupChatDeps {
  pools: Pools;
}

type In<S extends z.ZodType> = z.input<S>;
const ts = z.string();
const idParams = z.object({ id: z.guid() });

export const groupMessageSchema = z.looseObject({
  id: z.guid(),
  group_id: z.guid(),
  author_id: z.guid(),
  author_name: z.string().nullable(),
  is_own: z.boolean(),
  /** Null when deleted, and when hidden for anyone but moderators. */
  body: z.string().nullable(),
  created_at: ts,
  edited_at: ts.nullable(),
  deleted: z.boolean(),
  hidden: z.boolean(),
  /** Moderators and the author only. */
  hidden_reason: z.string().nullable(),
  pinned: z.boolean(),
  /** Moderators only. */
  open_reports: z.number().int().optional(),
});

export const messagePageSchema = z.object({
  group_id: z.guid(),
  can_moderate: z.boolean(),
  can_post: z.boolean(),
  /** Newest first. */
  messages: z.array(groupMessageSchema),
  pinned: z.array(groupMessageSchema),
});

export const reportQueueSchema = z.object({
  messages: z.array(
    groupMessageSchema.extend({
      group_name: z.string(),
      reports: z.array(z.looseObject({ reporter_name: z.string().nullable(), reason: z.string(), created_at: ts })),
    }),
  ),
});

const deleteResultSchema = z.looseObject({ success: z.literal(true), message_id: z.guid(), already_deleted: z.boolean() });
const reportResultSchema = z.looseObject({
  success: z.literal(true),
  message_id: z.guid(),
  status: z.enum(["reported", "already_reported"]),
});
const moderationResultSchema = z.looseObject({
  success: z.literal(true),
  message_id: z.guid(),
  action: z.enum(["hide", "unhide", "pin", "unpin", "dismiss_reports"]),
  reports_resolved: z.number().int(),
});

const messageBody = z.strictObject({ body: z.string().min(1).max(4000) });

export async function groupChatRoutes(app: FastifyInstance, { pools }: GroupChatDeps): Promise<void> {
  /** Newest messages first (`before` pages back), plus the pinned ones. Admins and active members. */
  defineRoute(app, {
    method: "GET",
    url: "/v1/groups/:id/messages",
    summary: "Group discussion",
    tag: "groups",
    access: "user",
    params: idParams,
    query: z.object({
      before: z.iso.datetime({ offset: true }).optional(),
      limit: z.coerce.number().int().min(1).max(100).default(50),
    }),
    response: messagePageSchema,
    handler: async ({ req, params, query }) =>
      withAccess(req, pools, async ({ tx }) => {
        const result = await tx.execute(
          sql`select public.get_group_messages(${params.id}::uuid, ${query.before ?? null}::timestamptz, ${query.limit}::int) as r`,
        );
        return firstRow<{ r: In<typeof messagePageSchema> }>(result)?.r as In<typeof messagePageSchema>;
      }),
  });

  /** Post (1..2000 characters after trimming; the RPC decides). Not a member → 403; policy, archive, conduct → 422. */
  defineRoute(app, {
    method: "POST",
    url: "/v1/groups/:id/messages",
    summary: "Post in a group's discussion",
    tag: "groups",
    access: "active",
    buckets: ["group_post"],
    successStatus: 201,
    params: idParams,
    body: messageBody,
    response: groupMessageSchema,
    handler: async ({ req, params, body }) =>
      withAccess(req, pools, async ({ tx }) => {
        const result = await tx.execute(sql`select public.post_group_message(${params.id}::uuid, ${body.body}) as r`);
        return firstRow<{ r: In<typeof groupMessageSchema> }>(result)?.r as In<typeof groupMessageSchema>;
      }),
  });

  /** Edit the caller's own message. Someone else's → 403; deleted → 409; hidden → 422. */
  defineRoute(app, {
    method: "PUT",
    url: "/v1/group-messages/:id",
    summary: "Edit your own group message",
    tag: "groups",
    access: "active",
    buckets: ["group_post"],
    params: idParams,
    body: messageBody,
    response: groupMessageSchema,
    handler: async ({ req, params, body }) =>
      withAccess(req, pools, async ({ tx }) => {
        const result = await tx.execute(sql`select public.edit_group_message(${params.id}::uuid, ${body.body}) as r`);
        return firstRow<{ r: In<typeof groupMessageSchema> }>(result)?.r as In<typeof groupMessageSchema>;
      }),
  });

  /** Delete the caller's own message (the text is erased). `user`: suspended members may still delete. */
  defineRoute(app, {
    method: "DELETE",
    url: "/v1/group-messages/:id",
    summary: "Delete your own group message",
    tag: "groups",
    access: "user",
    params: idParams,
    response: deleteResultSchema,
    handler: async ({ req, params }) =>
      withAccess(req, pools, async ({ tx }) => {
        const result = await tx.execute(sql`select public.delete_group_message(${params.id}::uuid) as r`);
        return firstRow<{ r: In<typeof deleteResultSchema> }>(result)?.r as In<typeof deleteResultSchema>;
      }),
  });

  /** Report a message to the group's moderators. Own message → 422; repeat → already_reported. */
  defineRoute(app, {
    method: "POST",
    url: "/v1/group-messages/:id/reports",
    summary: "Report a group message",
    tag: "groups",
    access: "active",
    buckets: ["group_post"],
    successStatus: 201,
    params: idParams,
    body: z.strictObject({ reason: z.string().trim().min(3).max(500) }),
    response: reportResultSchema,
    handler: async ({ req, params, body }) =>
      withAccess(req, pools, async ({ tx }) => {
        const result = await tx.execute(sql`select public.report_group_message(${params.id}::uuid, ${body.reason}) as r`);
        return firstRow<{ r: In<typeof reportResultSchema> }>(result)?.r as In<typeof reportResultSchema>;
      }),
  });

  /** Hide (reason required) / unhide / pin / unpin / dismiss reports. Leads and admins; others → 403. */
  defineRoute(app, {
    method: "POST",
    url: "/v1/group-messages/:id/moderation",
    summary: "Moderate a group message (lead or admin)",
    tag: "groups",
    access: "active",
    params: idParams,
    body: z.strictObject({
      action: z.enum(["hide", "unhide", "pin", "unpin", "dismiss_reports"]),
      reason: z.string().trim().min(1).max(500).optional(),
    }),
    response: moderationResultSchema,
    handler: async ({ req, params, body }) =>
      withAccess(req, pools, async ({ tx }) => {
        const result = await tx.execute(
          sql`select public.moderate_group_message(${params.id}::uuid, ${body.action}, ${body.reason ?? null}::text) as r`,
        );
        return firstRow<{ r: In<typeof moderationResultSchema> }>(result)?.r as In<typeof moderationResultSchema>;
      }),
  });

  /** Messages with open reports across all groups, oldest report first (admin). */
  defineRoute(app, {
    method: "GET",
    url: "/v1/admin/group-message-reports",
    summary: "Reported group messages (admin)",
    tag: "groups",
    access: "admin",
    response: reportQueueSchema,
    handler: async ({ req }) =>
      withAccess(req, pools, async ({ tx }) => {
        const result = await tx.execute(sql`select public.get_group_message_reports() as r`);
        return firstRow<{ r: In<typeof reportQueueSchema> }>(result)?.r as In<typeof reportQueueSchema>;
      }),
  });
}
