import { sql } from "drizzle-orm";
import { z } from "zod";
import type { FastifyInstance } from "fastify";
import type { Pools } from "../../db/pools.js";
import { firstRow } from "../../db/context.js";
import { withAccess } from "../../plugins/access.js";
import { HttpError, sqlStateOf } from "../../plugins/errors.js";
import { defineRoute } from "../../http/route.js";

/**
 * Phase 4: member lifecycle, sanctions, admin roles and skill vouches
 * (AGENTS.md §14, §9.4). Every rule — who may act, maker-checker, the
 * two-admin floor, network visibility — lives in the wrapped SECURITY DEFINER
 * RPC; handlers only validate shapes and translate SQLSTATEs.
 */
export interface MemberActionsDeps {
  pools: Pools;
}

type In<S extends z.ZodType> = z.input<S>;

const idParams = z.object({ id: z.guid() });
const trimmed = (min: number, max: number) => z.string().trim().min(min).max(max);

/** The RPCs refuse < 10 characters (22023); 400 here keeps the issue path. */
const reasonBody = z.strictObject({ reason: trimmed(10, 1000) });
/**
 * reinstate_shares (default false): whether the shares voided by the latest
 * suspension come back (20261112000000). The reactivating admin decides.
 */
const reactivateBody = z.strictObject({ note: trimmed(10, 1000), reinstate_shares: z.boolean().default(false) });

export const lifecycleResultSchema = z.looseObject({
  success: z.literal(true),
  member_id: z.guid(),
  status: z.enum(["active", "suspended", "revoked"]),
  voided_shares: z.number().int().optional(),
  voided_amount: z.number().optional(),
  reinstated_shares: z.number().int().optional(),
  reinstated_amount: z.number().optional(),
});

export const flagResultSchema = z.looseObject({
  success: z.literal(true),
  sanction_id: z.guid(),
  member_id: z.guid(),
  state: z.literal("raised"),
  raised_by: z.guid(),
});

export const sanctionDecisionResultSchema = z.looseObject({
  success: z.literal(true),
  sanction_id: z.guid(),
  state: z.enum(["upheld", "dismissed"]),
  decided_by: z.guid(),
});

export const adminRoleResultSchema = z.looseObject({
  success: z.literal(true),
  member_id: z.guid(),
  role: z.literal("admin"),
});

export const vouchSchema = z.looseObject({
  id: z.guid(),
  skill: z.string(),
  vouched_by_member_id: z.guid(),
  vouched_by_name: z.string().nullable(),
  created_at: z.string(),
});

export const vouchListSchema = z.object({ vouches: z.array(vouchSchema) });

export const vouchResultSchema = z.looseObject({
  success: z.literal(true),
  member_id: z.guid(),
  skill: z.string(),
});

/**
 * For RPCs whose only 23001 is a maker-checker refusal, say so: the generic
 * 409 "current state" message would send the admin looking for a state
 * problem. The admin check already passed in the same transaction, so the
 * code reveals nothing to a non-admin.
 */
async function makerChecker<T>(message: string, run: () => Promise<T>): Promise<T> {
  try {
    return await run();
  } catch (err) {
    if (sqlStateOf(err) === "23001") throw new HttpError(409, "maker_checker", message);
    throw err;
  }
}

export async function memberActionsRoutes(app: FastifyInstance, { pools }: MemberActionsDeps): Promise<void> {
  /** pending → active. Not pending → 422 (RPC message); unknown → 404. */
  defineRoute(app, {
    method: "POST",
    url: "/v1/members/:id/activate",
    summary: "Activate a pending member (admin)",
    tag: "members",
    access: "admin",
    params: idParams,
    response: lifecycleResultSchema,
    handler: async ({ req, params }) =>
      withAccess(req, pools, async ({ tx }) => {
        const result = await tx.execute(sql`select public.activate_member(${params.id}::uuid) as r`);
        return firstRow<{ r: In<typeof lifecycleResultSchema> }>(result)?.r as In<typeof lifecycleResultSchema>;
      }),
  });

  /**
   * active → suspended. The RPC changes member.status, writes status_history
   * and voids the member's unmatured accrued/reinstated shares (owner decision
   * 2026-11-12: shares mature after the reward_maturity business days;
   * migration 20261112000000). Matured shares are earned and stay. Backing
   * edges are kept; while suspended the member's new shares are minted voided.
   * Result carries voided_shares / voided_amount. The raiser of the member's
   * open sanction cannot suspend on it → 409 maker_checker.
   */
  defineRoute(app, {
    method: "POST",
    url: "/v1/members/:id/suspend",
    summary: "Suspend an active member (admin, maker-checker)",
    tag: "members",
    access: "admin",
    params: idParams,
    body: reasonBody,
    response: lifecycleResultSchema,
    handler: async ({ req, params, body }) =>
      withAccess(req, pools, async ({ tx }) =>
        makerChecker("The administrator who raised this member's open sanction cannot also suspend on it", async () => {
          const result = await tx.execute(
            sql`select public.suspend_member(${params.id}::uuid, ${body.reason}::text) as r`,
          );
          return firstRow<{ r: In<typeof lifecycleResultSchema> }>(result)?.r as In<typeof lifecycleResultSchema>;
        }),
      ),
  });

  /**
   * suspended → active. The admin who suspended cannot reactivate → 409
   * maker_checker. Body `reinstate_shares: true` reinstates exactly the shares
   * voided since the latest suspension (result: reinstated_shares /
   * reinstated_amount); they keep their payable_at.
   */
  defineRoute(app, {
    method: "POST",
    url: "/v1/members/:id/reactivate",
    summary: "Reactivate a suspended member (admin, distinct decider)",
    tag: "members",
    access: "admin",
    params: idParams,
    body: reactivateBody,
    response: lifecycleResultSchema,
    handler: async ({ req, params, body }) =>
      withAccess(req, pools, async ({ tx }) =>
        makerChecker("The administrator who suspended this member cannot reactivate them", async () => {
          const result = await tx.execute(
            sql`select public.reactivate_member(${params.id}::uuid, ${body.note}::text, ${body.reinstate_shares}::boolean) as r`,
          );
          return firstRow<{ r: In<typeof lifecycleResultSchema> }>(result)?.r as In<typeof lifecycleResultSchema>;
        }),
      ),
  });

  /**
   * → revoked (terminal). Own membership, or a target that still holds a live
   * admin role (revoke the role first) → 409 conflict; pending/already
   * revoked → 422.
   */
  defineRoute(app, {
    method: "POST",
    url: "/v1/members/:id/revoke",
    summary: "Revoke a membership (admin)",
    tag: "members",
    access: "admin",
    params: idParams,
    body: reasonBody,
    response: lifecycleResultSchema,
    handler: async ({ req, params, body }) =>
      withAccess(req, pools, async ({ tx }) => {
        const result = await tx.execute(sql`select public.revoke_member(${params.id}::uuid, ${body.reason}::text) as r`);
        return firstRow<{ r: In<typeof lifecycleResultSchema> }>(result)?.r as In<typeof lifecycleResultSchema>;
      }),
  });

  /**
   * Raise a sanction (any active member). Self → 409; an open sanction
   * already exists → 409; target not active → 422; unknown → 404.
   */
  defineRoute(app, {
    method: "POST",
    url: "/v1/members/:id/flag",
    summary: "Flag a member for review (raises a sanction)",
    tag: "members",
    access: "active",
    params: idParams,
    body: reasonBody,
    response: flagResultSchema,
    successStatus: 201,
    handler: async ({ req, params, body }) =>
      withAccess(req, pools, async ({ tx }) => {
        const result = await tx.execute(sql`select public.flag_member(${params.id}::uuid, ${body.reason}::text) as r`);
        return firstRow<{ r: In<typeof flagResultSchema> }>(result)?.r as In<typeof flagResultSchema>;
      }),
  });

  /**
   * Uphold or dismiss a raised sanction. The raiser cannot decide it → 409
   * maker_checker; already decided → 422; concurrent decision → 409 retryable.
   */
  defineRoute(app, {
    method: "POST",
    url: "/v1/sanctions/:id/decision",
    summary: "Decide a raised sanction (admin, maker-checker)",
    tag: "members",
    access: "admin",
    params: idParams,
    body: z.strictObject({ uphold: z.boolean() }),
    response: sanctionDecisionResultSchema,
    handler: async ({ req, params, body }) =>
      withAccess(req, pools, async ({ tx }) =>
        makerChecker("Another administrator must decide a sanction you raised", async () => {
          const result = await tx.execute(
            sql`select public.decide_sanction(${params.id}::uuid, ${body.uphold}::boolean) as r`,
          );
          return firstRow<{ r: In<typeof sanctionDecisionResultSchema> }>(result)?.r as In<
            typeof sanctionDecisionResultSchema
          >;
        }),
      ),
  });

  /** Grant the admin role (idempotent). Self → 409; target not active → 422. */
  defineRoute(app, {
    method: "POST",
    url: "/v1/members/:id/admin-role",
    summary: "Grant the admin role (admin)",
    tag: "members",
    access: "admin",
    params: idParams,
    response: adminRoleResultSchema,
    handler: async ({ req, params }) =>
      withAccess(req, pools, async ({ tx }) => {
        const result = await tx.execute(sql`select public.grant_admin(${params.id}::uuid) as r`);
        return firstRow<{ r: In<typeof adminRoleResultSchema> }>(result)?.r as In<typeof adminRoleResultSchema>;
      }),
  });

  /** Revoke the admin role. Self or below the two-admin floor → 409; not an admin → 404. */
  defineRoute(app, {
    method: "POST",
    url: "/v1/members/:id/admin-role/revoke",
    summary: "Revoke the admin role (admin, two-admin floor)",
    tag: "members",
    access: "admin",
    params: idParams,
    response: adminRoleResultSchema,
    handler: async ({ req, params }) =>
      withAccess(req, pools, async ({ tx }) => {
        const result = await tx.execute(sql`select public.revoke_admin(${params.id}::uuid) as r`);
        return firstRow<{ r: In<typeof adminRoleResultSchema> }>(result)?.r as In<typeof adminRoleResultSchema>;
      }),
  });

  /**
   * Skill vouches for a member visible from the caller's network position
   * (self, up to two hops down; admins all). Invisible → 403.
   */
  defineRoute(app, {
    method: "GET",
    url: "/v1/members/:id/vouches",
    summary: "Skill vouches for a member",
    tag: "members",
    access: "user",
    params: idParams,
    response: vouchListSchema,
    handler: async ({ req, params }) =>
      withAccess(req, pools, async ({ tx }) => {
        const result = await tx.execute(
          sql`select jsonb_build_object('vouches', public.get_skill_vouches(${params.id}::uuid)) as r`,
        );
        return firstRow<{ r: In<typeof vouchListSchema> }>(result)?.r as In<typeof vouchListSchema>;
      }),
  });

  /**
   * Vouch for a skill. The RPC owns the skill allowlist (22023 → 422
   * "Unsupported skill"); self → 409; invisible or inactive target → 403.
   * `active`: the RPC itself does not check the caller's status.
   */
  defineRoute(app, {
    method: "POST",
    url: "/v1/members/:id/vouches",
    summary: "Vouch for a member's skill",
    tag: "members",
    access: "active",
    params: idParams,
    body: z.strictObject({ skill: trimmed(1, 64) }),
    response: vouchResultSchema,
    successStatus: 201,
    handler: async ({ req, params, body }) =>
      withAccess(req, pools, async ({ tx }) => {
        const result = await tx.execute(
          sql`select public.record_skill_vouch(${params.id}::uuid, ${body.skill}::text) as r`,
        );
        return firstRow<{ r: In<typeof vouchResultSchema> }>(result)?.r as In<typeof vouchResultSchema>;
      }),
  });
}
