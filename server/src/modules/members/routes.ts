import { sql } from "drizzle-orm";
import { z } from "zod";
import type { FastifyInstance } from "fastify";
import type { Pools } from "../../db/pools.js";
import { firstRow } from "../../db/context.js";
import { withAccess } from "../../plugins/access.js";
import { defineRoute } from "../../http/route.js";
import { memberSchema, openSanctionSchema } from "./schemas.js";
import { memberActionsRoutes } from "./actions.js";

export interface MembersModuleDeps {
  pools: Pools;
}

export const memberDirectorySchema = z.object({
  members: z.array(memberSchema),
  open_sanctions: z.array(openSanctionSchema),
  limit: z.number().int(),
  offset: z.number().int(),
});

const directoryQuery = z.object({
  limit: z.coerce.number().int().min(1).max(200).default(100),
  offset: z.coerce.number().int().min(0).max(100_000).default(0),
});

export async function membersRoutes(app: FastifyInstance, { pools }: MembersModuleDeps): Promise<void> {
  // Admin directory: member rows through the member_select_admin policy plus
  // open sanctions. Non-admins get 404 (route existence is not revealed).
  defineRoute(app, {
    method: "GET",
    url: "/v1/members",
    summary: "Member directory with open sanctions (admin)",
    tag: "members",
    access: "admin",
    query: directoryQuery,
    response: memberDirectorySchema,
    handler: async ({ req, query }) =>
      withAccess(req, pools, async ({ tx }) => {
        const result = await tx.execute(sql`
          select jsonb_build_object(
            'members', coalesce((
                select jsonb_agg(to_jsonb(m) order by m.created_at desc, m.id)
                  from (select * from public.member
                         order by created_at desc, id
                         limit ${query.limit} offset ${query.offset}) m), '[]'::jsonb),
            'open_sanctions', coalesce((
                select jsonb_agg(to_jsonb(s) order by s.raised_at, s.sanction_id)
                  from public.open_sanctions() s), '[]'::jsonb),
            'limit', ${query.limit}::int,
            'offset', ${query.offset}::int
          ) as r`);
        return firstRow<{ r: z.input<typeof memberDirectorySchema> }>(result)?.r as z.input<typeof memberDirectorySchema>;
      }),
  });

  await memberActionsRoutes(app, { pools });
}
