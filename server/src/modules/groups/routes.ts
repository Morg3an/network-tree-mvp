import { sql } from "drizzle-orm";
import { z } from "zod";
import type { FastifyInstance } from "fastify";
import type { Pools } from "../../db/pools.js";
import { firstRow } from "../../db/context.js";
import { withAccess } from "../../plugins/access.js";
import { HttpError, sqlStateOf } from "../../plugins/errors.js";
import { defineRoute } from "../../http/route.js";

/**
 * Practice-area groups. Eligibility, join policy, capacity and the code of
 * conduct live in request_to_join_group(); decisions in
 * decide_group_membership() (admins, or a lead of the group for approve and
 * reject); invitations in invite_to_group(); leads in set_group_lead(); the
 * catalogue in create_group()/update_group(); leaving in leave_group(); the
 * roster in get_group_roster(). Events and chat: events.ts, chat.ts. Groups
 * never touch the ledger (no reward points).
 */
export interface GroupsModuleDeps {
  pools: Pools;
}

type In<S extends z.ZodType> = z.input<S>;
const ts = z.string();
const idParams = z.object({ id: z.guid() });

export const groupSchema = z.looseObject({
  id: z.guid(),
  name: z.string(),
  description: z.string().nullable(),
  admin_only: z.boolean(),
  min_standing_score: z.number().nullable(),
  created_at: ts,
  archived_at: ts.nullable(),
  join_policy: z.enum(["open", "request", "invite"]),
  capacity: z.number().int().nullable(),
  visibility: z.enum(["listed", "unlisted"]),
  posting_policy: z.enum(["members", "leads"]),
  conduct_text: z.string().nullable(),
  conduct_version: z.number().int(),
  /** Active members of the group (a count only; names come from the roster). */
  member_count: z.number().int(),
});

const membershipStatus = z.enum(["pending", "invited", "active", "rejected", "left", "removed"]);

export const groupMembershipSchema = z.looseObject({
  id: z.guid(),
  group_id: z.guid(),
  member_id: z.guid(),
  status: membershipStatus,
  created_at: ts,
  decided_at: ts.nullable(),
  decided_by: z.guid().nullable(),
  decided_reason: z.string().nullable(),
  role: z.enum(["member", "lead"]),
  conduct_version_accepted: z.number().int().nullable(),
  invited_by: z.guid().nullable(),
});

export const groupCatalogueSchema = z.object({
  groups: z.array(groupSchema),
  /** The caller's own memberships only (admins too). */
  memberships: z.array(groupMembershipSchema),
});

export const groupDetailSchema = z.object({
  group: groupSchema,
  /** The caller's own row for this group, if any. */
  membership: groupMembershipSchema.nullable(),
});

export const joinResultSchema = z.looseObject({
  success: z.literal(true),
  status: z.enum(["pending", "active"]),
});

export const adminMembershipListSchema = z.object({
  memberships: z.array(
    groupMembershipSchema.extend({
      group_name: z.string(),
      member_full_name: z.string().nullable(),
      member_email: z.string().nullable(),
    }),
  ),
  total: z.number().int(),
  limit: z.number().int(),
  offset: z.number().int(),
});

export const membershipDecisionResultSchema = z.looseObject({
  success: z.literal(true),
  membership_id: z.guid(),
  status: z.enum(["active", "rejected", "removed"]),
});

export const groupWriteResultSchema = z.looseObject({
  success: z.literal(true),
  group_id: z.guid(),
});

export const leaveResultSchema = z.looseObject({
  success: z.literal(true),
  group_id: z.guid(),
  status: z.literal("left"),
  previous_status: z.enum(["pending", "invited", "active"]),
});

export const inviteResultSchema = z.looseObject({
  success: z.literal(true),
  membership_id: z.guid(),
  status: z.enum(["invited", "active"]),
});

export const leadResultSchema = z.looseObject({
  success: z.literal(true),
  membership_id: z.guid(),
  role: z.enum(["member", "lead"]),
});

export const rosterSchema = z.object({
  group_id: z.guid(),
  is_lead: z.boolean(),
  /** Admin or lead of this group. */
  can_manage: z.boolean(),
  members: z.array(
    z.looseObject({
      member_id: z.guid(),
      full_name: z.string().nullable(),
      joined_at: ts,
      role: z.enum(["member", "lead"]),
      is_self: z.boolean(),
      /** Admins and leads only. */
      membership_id: z.guid().optional(),
    }),
  ),
  /** Admins and leads only (empty otherwise). */
  pending: z.array(
    z.looseObject({
      membership_id: z.guid(),
      member_id: z.guid(),
      full_name: z.string().nullable(),
      requested_at: ts,
      is_self: z.boolean(),
    }),
  ),
  invited: z.array(
    z.looseObject({ membership_id: z.guid(), member_id: z.guid(), full_name: z.string().nullable(), invited_at: ts }),
  ),
});

const groupRules = {
  join_policy: z.enum(["open", "request", "invite"]),
  capacity: z.number().int().min(1).max(10_000).nullable(),
  visibility: z.enum(["listed", "unlisted"]),
  posting_policy: z.enum(["members", "leads"]),
  conduct_text: z.string().trim().max(4000).nullable(),
};
const createGroupBody = z.strictObject({
  name: z.string().trim().min(2).max(100),
  description: z.string().trim().max(500).nullable().optional(),
  admin_only: z.boolean().optional(),
  min_standing_score: z.number().min(0).max(1e12).nullable().optional(),
  join_policy: groupRules.join_policy.optional(),
  capacity: groupRules.capacity.optional(),
  visibility: groupRules.visibility.optional(),
  posting_policy: groupRules.posting_policy.optional(),
  conduct_text: groupRules.conduct_text.optional(),
});
/** Whole value: every field is sent, like PUT /v1/rules/:key. */
const updateGroupBody = z.strictObject({
  name: z.string().trim().min(2).max(100),
  description: z.string().trim().max(500).nullable(),
  admin_only: z.boolean(),
  min_standing_score: z.number().min(0).max(1e12).nullable(),
  archived: z.boolean(),
  ...groupRules,
});

/** Lifts the group's member_count into a row; shared by the catalogue and the detail. */
const groupJson = sql`to_jsonb(g) || jsonb_build_object('member_count', public.group_member_count(g.id))`;

const adminQuery = z.object({
  status: membershipStatus.default("pending"),
  limit: z.coerce.number().int().min(1).max(200).default(100),
  offset: z.coerce.number().int().min(0).max(100_000).default(0),
});

export async function groupsRoutes(app: FastifyInstance, { pools }: GroupsModuleDeps): Promise<void> {
  /**
   * Catalogue (group_select_all) plus the caller's memberships. Archived and
   * unlisted groups are listed for admins and for members with a membership
   * row only.
   * Explicit own filter on memberships: the admin policy would return every
   * member's rows.
   */
  defineRoute(app, {
    method: "GET",
    url: "/v1/groups",
    summary: "Group catalogue and the caller's memberships",
    tag: "groups",
    access: "user",
    response: groupCatalogueSchema,
    handler: async ({ req }) =>
      withAccess(req, pools, async ({ tx }) => {
        const result = await tx.execute(sql`
          select jsonb_build_object(
            'groups', coalesce((
                select jsonb_agg(${groupJson} order by g.created_at, g.id)
                  from public."group" g
                 where (g.archived_at is null and g.visibility = 'listed')
                    or public.is_admin()
                    or exists (select 1 from public.group_membership own
                                where own.group_id = g.id
                                  and own.member_id = public.current_member_id())), '[]'::jsonb),
            'memberships', coalesce((select jsonb_agg(to_jsonb(gm) order by gm.created_at, gm.id)
                                       from public.group_membership gm
                                      where gm.member_id = public.current_member_id()), '[]'::jsonb)
          ) as r`);
        return firstRow<{ r: In<typeof groupCatalogueSchema> }>(result)?.r as In<typeof groupCatalogueSchema>;
      }),
  });

  /**
   * Ask to join. Open groups admit at once below capacity, request groups
   * queue the request, invite-only groups need an invitation (which this call
   * accepts). Already a member / already requested return 200 with a flag and
   * record `conduct_version` (re-accepting a changed code of conduct); a
   * rejected, left or removed membership is re-opened. Ineligible (status,
   * standing, admin-only group for a non-admin) → 403; archived, full,
   * invite-only, code of conduct not accepted → 422; unknown → 404.
   */
  defineRoute(app, {
    method: "POST",
    url: "/v1/groups/:id/join-requests",
    summary: "Join, request to join, accept an invitation or accept a new code of conduct",
    tag: "groups",
    access: "active",
    params: idParams,
    body: z.strictObject({ conduct_version: z.number().int().min(0).max(1_000_000).optional() }).optional(),
    response: joinResultSchema,
    handler: async ({ req, params, body }) =>
      withAccess(req, pools, async ({ tx }) => {
        const result = await tx.execute(
          sql`select public.request_to_join_group(${params.id}::uuid, ${body?.conduct_version ?? null}::int) as r`,
        );
        return firstRow<{ r: In<typeof joinResultSchema> }>(result)?.r as In<typeof joinResultSchema>;
      }),
  });

  /** Admin review queue (group_membership_select_admin), oldest first. */
  defineRoute(app, {
    method: "GET",
    url: "/v1/admin/group-memberships",
    summary: "Group membership review queue (admin)",
    tag: "groups",
    access: "admin",
    query: adminQuery,
    response: adminMembershipListSchema,
    handler: async ({ req, query }) =>
      withAccess(req, pools, async ({ tx }) => {
        const result = await tx.execute(sql`
          select jsonb_build_object(
            'memberships', coalesce((
                select jsonb_agg(to_jsonb(gm) || jsonb_build_object(
                                   'group_name', g.name,
                                   'member_full_name', m.metadata->>'full_name',
                                   'member_email', m.metadata->>'email')
                                 order by gm.created_at, gm.id)
                  from (select * from public.group_membership
                         where status = ${query.status}
                         order by created_at, id
                         limit ${query.limit} offset ${query.offset}) gm
                  join public."group" g on g.id = gm.group_id
                  left join public.member m on m.id = gm.member_id), '[]'::jsonb),
            'total', (select count(*) from public.group_membership where status = ${query.status})::int,
            'limit', ${query.limit}::int,
            'offset', ${query.offset}::int
          ) as r`);
        return firstRow<{ r: In<typeof adminMembershipListSchema> }>(result)?.r as In<typeof adminMembershipListSchema>;
      }),
  });

  /**
   * Approve or reject a pending request (admins and leads of the group), or
   * remove an active member (admins). `active`, not `admin`: leads are not
   * admins. Wrong state → 409; archived or full group on approve → 422; the
   * caller's own membership → 409 maker_checker (checked first: the caller
   * can always read their own row); not admin and not a lead of the group
   * → 403; unknown → 404.
   */
  defineRoute(app, {
    method: "POST",
    url: "/v1/group-memberships/:id/decision",
    summary: "Approve, reject or remove a group membership (admin or group lead)",
    tag: "groups",
    access: "active",
    params: idParams,
    body: z.strictObject({
      action: z.enum(["approve", "reject", "remove"]),
      reason: z.string().trim().min(1).max(1000).optional(),
    }),
    response: membershipDecisionResultSchema,
    handler: async ({ req, params, body }) =>
      withAccess(req, pools, async ({ tx }) => {
        const own = await tx.execute(sql`
          select exists (select 1 from public.group_membership
                          where id = ${params.id}::uuid and member_id = public.current_member_id()) as own`);
        if (firstRow<{ own: boolean }>(own)?.own) {
          throw new HttpError(409, "maker_checker", "Someone else must decide your own group membership");
        }
        const result = await tx.execute(
          sql`select public.decide_group_membership(${params.id}::uuid, ${body.action}, ${body.reason ?? null}::text) as r`,
        );
        return firstRow<{ r: In<typeof membershipDecisionResultSchema> }>(result)?.r as In<
          typeof membershipDecisionResultSchema
        >;
      }),
  });

  /** Create a group (admin). Duplicate name → 409; invalid → 400/422. */
  defineRoute(app, {
    method: "POST",
    url: "/v1/groups",
    summary: "Create a group (admin)",
    tag: "groups",
    access: "admin",
    successStatus: 201,
    body: createGroupBody,
    response: groupWriteResultSchema,
    handler: async ({ req, body }) =>
      withAccess(req, pools, async ({ tx }) => {
        const result = await tx.execute(
          sql`select public.create_group(${body.name}, ${body.description ?? null}::text,
                ${body.admin_only ?? false}, ${body.min_standing_score ?? null}::numeric,
                ${body.join_policy ?? "request"}, ${body.capacity ?? null}::int, ${body.visibility ?? "listed"},
                ${body.posting_policy ?? "members"}, ${body.conduct_text ?? null}::text) as r`,
        );
        return firstRow<{ r: In<typeof groupWriteResultSchema> }>(result)?.r as In<typeof groupWriteResultSchema>;
      }),
  });

  /**
   * Replace a group's settings and rules (admin, whole value). `archived:
   * true` stops new requests and approvals; existing members stay. A
   * tightened requirement or a lower capacity never removes anyone. A changed
   * code of conduct bumps conduct_version. Duplicate name → 409; unknown → 404.
   */
  defineRoute(app, {
    method: "PUT",
    url: "/v1/groups/:id",
    summary: "Update or archive a group (admin)",
    tag: "groups",
    access: "admin",
    params: idParams,
    body: updateGroupBody,
    response: groupWriteResultSchema,
    handler: async ({ req, params, body }) =>
      withAccess(req, pools, async ({ tx }) => {
        const result = await tx.execute(
          sql`select public.update_group(${params.id}::uuid, ${body.name}, ${body.description}::text,
                ${body.admin_only}, ${body.min_standing_score}::numeric, ${body.archived},
                ${body.join_policy}, ${body.capacity}::int, ${body.visibility}, ${body.posting_policy},
                ${body.conduct_text}::text) as r`,
        );
        return firstRow<{ r: In<typeof groupWriteResultSchema> }>(result)?.r as In<typeof groupWriteResultSchema>;
      }),
  });

  /**
   * Withdraw a pending request, decline an invitation or leave a group.
   * `user`, not `active`: a suspended member may still leave. Nothing open
   * → 404.
   */
  defineRoute(app, {
    method: "POST",
    url: "/v1/groups/:id/leave",
    summary: "Withdraw a join request or leave a group",
    tag: "groups",
    access: "user",
    params: idParams,
    response: leaveResultSchema,
    handler: async ({ req, params }) =>
      withAccess(req, pools, async ({ tx }) => {
        const result = await tx.execute(sql`select public.leave_group(${params.id}::uuid) as r`);
        return firstRow<{ r: In<typeof leaveResultSchema> }>(result)?.r as In<typeof leaveResultSchema>;
      }),
  });

  /**
   * Active members of a group (names and roles). Admins and the group's own
   * active members; anyone else → 403; unknown → 404. Admins and leads also
   * get membership ids, pending requests and open invitations.
   */
  defineRoute(app, {
    method: "GET",
    url: "/v1/groups/:id/members",
    summary: "Group roster",
    tag: "groups",
    access: "user",
    params: idParams,
    response: rosterSchema,
    handler: async ({ req, params }) =>
      withAccess(req, pools, async ({ tx }) => {
        const result = await tx.execute(sql`select public.get_group_roster(${params.id}::uuid) as r`);
        return firstRow<{ r: In<typeof rosterSchema> }>(result)?.r as In<typeof rosterSchema>;
      }),
  });

  /**
   * One group by id, for links to unlisted groups. Visible unless archived
   * (archived: admins and members with a row only); otherwise 404.
   */
  defineRoute(app, {
    method: "GET",
    url: "/v1/groups/:id",
    summary: "One group and the caller's membership",
    tag: "groups",
    access: "user",
    params: idParams,
    response: groupDetailSchema,
    handler: async ({ req, params }) =>
      withAccess(req, pools, async ({ tx }) => {
        const result = await tx.execute(sql`
          select jsonb_build_object(
            'group', ${groupJson},
            'membership', (select to_jsonb(gm) from public.group_membership gm
                            where gm.group_id = g.id and gm.member_id = public.current_member_id())
          ) as r
            from public."group" g
           where g.id = ${params.id}::uuid
             and (g.archived_at is null or public.is_admin()
                  or exists (select 1 from public.group_membership own
                              where own.group_id = g.id and own.member_id = public.current_member_id()))`);
        const row = firstRow<{ r: In<typeof groupDetailSchema> }>(result);
        if (!row) throw new HttpError(404, "not_found", "Not found");
        return row.r;
      }),
  });

  /**
   * Invite an active member by e-mail (admins and the group's leads). The
   * invitee accepts with POST /join-requests and declines with POST /leave.
   * Not a lead → 403; unknown e-mail, archived group, pending request,
   * removed member (leads) → 422 with the RPC's message.
   */
  defineRoute(app, {
    method: "POST",
    url: "/v1/groups/:id/invitations",
    summary: "Invite a member into a group (admin or group lead)",
    tag: "groups",
    access: "active",
    successStatus: 201,
    params: idParams,
    body: z.strictObject({ email: z.email().max(254) }),
    response: inviteResultSchema,
    handler: async ({ req, params, body }) =>
      withAccess(req, pools, async ({ tx }) => {
        const result = await tx.execute(sql`select public.invite_to_group(${params.id}::uuid, ${body.email}) as r`);
        return firstRow<{ r: In<typeof inviteResultSchema> }>(result)?.r as In<typeof inviteResultSchema>;
      }),
  });

  /**
   * Make an active member a lead of their group, or back to member (admin).
   * Own membership → 409 maker_checker; not active → 409; unknown → 404.
   */
  defineRoute(app, {
    method: "POST",
    url: "/v1/group-memberships/:id/role",
    summary: "Appoint or stand down a group lead (admin)",
    tag: "groups",
    access: "admin",
    params: idParams,
    body: z.strictObject({ role: z.enum(["member", "lead"]) }),
    response: leadResultSchema,
    handler: async ({ req, params, body }) =>
      withAccess(req, pools, async ({ tx }) => {
        try {
          const result = await tx.execute(
            sql`select public.set_group_lead(${params.id}::uuid, ${body.role === "lead"}) as r`,
          );
          return firstRow<{ r: In<typeof leadResultSchema> }>(result)?.r as In<typeof leadResultSchema>;
        } catch (err) {
          if (sqlStateOf(err) === "42501") {
            throw new HttpError(409, "maker_checker", "Another administrator must change your own group role");
          }
          throw err;
        }
      }),
  });
}
