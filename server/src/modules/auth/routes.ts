import { sql } from "drizzle-orm";
import { z } from "zod";
import type { FastifyInstance } from "fastify";
import type { Pools } from "../../db/pools.js";
import { firstRow } from "../../db/context.js";
import { withAccess } from "../../plugins/access.js";
import { defineRoute } from "../../http/route.js";
import { identitySignalSchema, memberSchema, statusHistorySchema } from "../members/schemas.js";

export interface AuthModuleDeps {
  pools: Pools;
}

export const meSchema = z.object({
  member: memberSchema.nullable(),
  is_admin: z.boolean(),
  identity_signals: z.array(identitySignalSchema),
  status_history: z.array(statusHistorySchema),
});

/**
 * GET /v1/me — the caller's member row, admin flag, identity signals and the
 * 10 most recent status changes. One round trip under the caller's role, so
 * RLS decides visibility exactly as it does for PostgREST.
 *
 * Rows are serialized by Postgres (to_jsonb) so numerics and timestamps have
 * the same JSON form PostgREST produces.
 *
 * Signals and history are filtered to the caller's own member id explicitly:
 * admins would otherwise receive every member's rows through the admin
 * SELECT policies.
 */
export async function authRoutes(app: FastifyInstance, { pools }: AuthModuleDeps): Promise<void> {
  defineRoute(app, {
    method: "GET",
    url: "/v1/me",
    summary: "Current member, admin flag, identity signals and recent status history",
    tag: "auth",
    access: "user",
    response: meSchema,
    handler: async ({ req }) =>
      withAccess(req, pools, async ({ tx }) => {
        const result = await tx.execute(sql`
          select jsonb_build_object(
            'member', (select to_jsonb(m) from public.member m where m.auth_id = auth.uid()),
            'is_admin', public.is_admin(),
            'identity_signals', coalesce((
                select jsonb_agg(to_jsonb(s) order by s.created_at, s.id)
                  from public.identity_signal s
                 where s.member_id = public.current_member_id()), '[]'::jsonb),
            'status_history', coalesce((
                select jsonb_agg(to_jsonb(h) order by h.decided_at desc, h.id)
                  from (select *
                          from public.status_history
                         where member_id = public.current_member_id()
                         order by decided_at desc, id
                         limit 10) h), '[]'::jsonb)
          ) as me`);
        return firstRow<{ me: z.input<typeof meSchema> }>(result)?.me as z.input<typeof meSchema>;
      }),
  });
}
