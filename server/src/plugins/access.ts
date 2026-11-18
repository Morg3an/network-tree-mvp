import { sql } from "drizzle-orm";
import type { FastifyRequest } from "fastify";
import type { Pools, Tx } from "../db/pools.js";
import { firstRow, withUser, type Principal } from "../db/context.js";
import { principalOf } from "./auth.js";
import { HttpError } from "./errors.js";

/**
 * Route access levels (declared on every /v1 route; app.ts refuses to start
 * otherwise):
 *   public — no JWT (join flow, OpenAPI, signed webhooks). Must declare an IP bucket.
 *   user   — any valid user JWT; the member row may not exist yet.
 *   active — caller resolves to an ACTIVE member.
 *   admin  — caller is an active admin (is_admin()). Failures answer 404.
 *
 * The check runs inside the same transaction as the handler's queries, so a
 * suspension or admin revocation takes effect on the very next request. The
 * RPCs re-check authorization themselves; this layer fails fast and keeps
 * admin routes from revealing that they exist.
 */
export type Access = "public" | "user" | "active" | "admin";

export interface AccessContext {
  tx: Tx;
  principal: Principal;
  /** Caller's member id for `active` and `admin` routes; null for `user`. */
  memberId: string | null;
}

export async function withAccess<T>(
  req: FastifyRequest,
  pools: Pools,
  fn: (ctx: AccessContext) => Promise<T>,
): Promise<T> {
  const access = req.routeOptions.config.access;
  if (access === undefined || access === "public") {
    throw new Error(`withAccess used on a ${access ?? "undeclared"} route: ${req.routeOptions.url ?? "?"}`);
  }
  const principal = principalOf(req);
  return withUser(pools.api, principal, async (tx) => {
    let memberId: string | null = null;
    if (access === "active") {
      // Raises 42501 when the caller is not an active member → 403.
      const row = firstRow<{ id: string }>(await tx.execute(sql`select public.active_caller_member_id()::text as id`));
      memberId = row?.id ?? null;
    } else if (access === "admin") {
      const row = firstRow<{ admin: boolean; id: string | null }>(
        await tx.execute(sql`select public.is_admin() as admin, public.current_member_id()::text as id`),
      );
      if (!row?.admin) throw new HttpError(403, "forbidden", "You are not allowed to do that");
      memberId = row.id;
    }
    return fn({ tx, principal, memberId });
  });
}
