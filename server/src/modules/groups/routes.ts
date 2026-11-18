import { sql } from "drizzle-orm";
import { z } from "zod";
import type { FastifyInstance } from "fastify";
import type { Pools } from "../../db/pools.js";
import { firstRow } from "../../db/context.js";
import { withAccess } from "../../plugins/access.js";
import { defineRoute } from "../../http/route.js";

/**
 * Phase 4: practice-area groups. Eligibility (active status, net-positive
 * standing, admin_only, min_standing_score) lives in request_to_join_group();
 * decisions in decide_group_membership(). Reads ride the table policies.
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
});

const membershipStatus = z.enum(["pending", "active", "rejected"]);

export const groupMembershipSchema = z.looseObject({
  id: z.guid(),
  group_id: z.guid(),
  member_id: z.guid(),
  status: membershipStatus,
  created_at: ts,
  decided_at: ts.nullable(),
  decided_by: z.guid().nullable(),
  decided_reason: z.string().nullable(),
});

export const groupCatalogueSchema = z.object({
  groups: z.array(groupSchema),
  /** The caller's own memberships only (admins too). */
  memberships: z.array(groupMembershipSchema),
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
  status: z.enum(["active", "rejected"]),
});

const adminQuery = z.object({
  status: membershipStatus.default("pending"),
  limit: z.coerce.number().int().min(1).max(200).default(100),
  offset: z.coerce.number().int().min(0).max(100_000).default(0),
});

export async function groupsRoutes(app: FastifyInstance, { pools }: GroupsModuleDeps): Promise<void> {
  /**
   * Catalogue (group_select_all) plus the caller's memberships. Explicit own
   * filter: the admin policy would return every member's rows.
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
            'groups', coalesce((select jsonb_agg(to_jsonb(g) order by g.created_at, g.id)
                                  from public."group" g), '[]'::jsonb),
            'memberships', coalesce((select jsonb_agg(to_jsonb(gm) order by gm.created_at, gm.id)
                                       from public.group_membership gm
                                      where gm.member_id = public.current_member_id()), '[]'::jsonb)
          ) as r`);
        return firstRow<{ r: In<typeof groupCatalogueSchema> }>(result)?.r as In<typeof groupCatalogueSchema>;
      }),
  });

  /**
   * Ask to join. Idempotent per (group, member): already a member / already
   * requested return 200 with a flag; a rejected request is re-opened.
   * Ineligible (status, standing, admin-only group) → 403; unknown → 404.
   */
  defineRoute(app, {
    method: "POST",
    url: "/v1/groups/:id/join-requests",
    summary: "Request to join a group",
    tag: "groups",
    access: "active",
    params: idParams,
    response: joinResultSchema,
    handler: async ({ req, params }) =>
      withAccess(req, pools, async ({ tx }) => {
        const result = await tx.execute(sql`select public.request_to_join_group(${params.id}::uuid) as r`);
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

  /** Approve or reject. Already approved → 409; unknown → 404. */
  defineRoute(app, {
    method: "POST",
    url: "/v1/group-memberships/:id/decision",
    summary: "Approve or reject a group join request (admin)",
    tag: "groups",
    access: "admin",
    params: idParams,
    body: z.strictObject({
      action: z.enum(["approve", "reject"]),
      reason: z.string().trim().min(1).max(1000).optional(),
    }),
    response: membershipDecisionResultSchema,
    handler: async ({ req, params, body }) =>
      withAccess(req, pools, async ({ tx }) => {
        const result = await tx.execute(
          sql`select public.decide_group_membership(${params.id}::uuid, ${body.action}, ${body.reason ?? null}::text) as r`,
        );
        return firstRow<{ r: In<typeof membershipDecisionResultSchema> }>(result)?.r as In<
          typeof membershipDecisionResultSchema
        >;
      }),
  });
}
