import { sql } from "drizzle-orm";
import { z } from "zod";
import type { FastifyInstance } from "fastify";
import type { Pools } from "../../db/pools.js";
import { firstRow } from "../../db/context.js";
import { withAccess } from "../../plugins/access.js";
import { defineRoute } from "../../http/route.js";

/**
 * Phase 4 slice 1: ledger reads, dual sign-off and rules. Every handler wraps
 * an existing view or SECURITY DEFINER RPC; no ledger rule is re-implemented
 * here (AGENTS.md §6.1 rule 1). JSON is built in SQL so numerics and
 * timestamps match PostgREST byte for byte.
 */
export interface LedgerModuleDeps {
  pools: Pools;
}

const numeric = z.number();
const ts = z.string();

/** One row of the my_rewards view (balance columns repeat on every row). */
export const rewardRowSchema = z.looseObject({
  reward_id: z.guid(),
  value_event_id: z.guid(),
  recipient_id: z.guid(),
  level: z.number().int(),
  amount: numeric,
  event_amount: numeric,
  currency: z.string(),
  event_status: z.string(),
  actor_id: z.guid(),
  event_created_at: ts,
  incoming: z.boolean(),
  total_accrued: numeric,
  points_deducted: numeric,
  liquid_standing: numeric,
  share_status: z.string(),
  /** When an accrued/reinstated share becomes available (null for legacy payable shares). */
  share_payable_at: ts.nullable(),
  /** This share counts toward liquid_standing now. */
  share_available: z.boolean(),
  /** Σ accrued/reinstated shares not yet matured (repeats on every row). */
  maturing_balance: numeric,
});

export const rewardsSchema = z.object({
  rewards: z.array(rewardRowSchema),
  limit: z.number().int(),
  offset: z.number().int(),
});

export const valueEventSchema = z.looseObject({
  id: z.guid(),
  actor_id: z.guid(),
  amount: numeric,
  currency: z.string(),
  approver_1_id: z.guid().nullable(),
  approver_2_id: z.guid().nullable(),
  metadata: z.record(z.string(), z.unknown()),
  created_at: ts,
  status: z.enum(["pending_confirmation", "confirmed", "rejected"]),
});

export const valueEventListSchema = z.object({
  value_events: z.array(valueEventSchema),
  /** Rows visible to the caller under value_event_select_own (admins: all), after the status filter. */
  total: z.number().int(),
  limit: z.number().int(),
  offset: z.number().int(),
});

export const valueEventDetailSchema = z.looseObject({
  event: valueEventSchema,
  actor_name: z.string().nullable(),
  actor_email: z.string().nullable(),
  approver_1_name: z.string().nullable(),
  approver_2_name: z.string().nullable(),
  approvals: z.array(
    z.looseObject({
      id: z.guid(),
      approver_id: z.guid(),
      approver_name: z.string().nullable(),
      approval_slot: z.enum(["approver_1_id", "approver_2_id"]),
      approval_type: z.string(),
      created_at: ts,
    }),
  ),
  shares: z.array(
    z.looseObject({
      reward_id: z.guid(),
      recipient_id: z.guid(),
      recipient_name: z.string().nullable(),
      level: z.number().int(),
      amount: numeric,
    }),
  ),
});

/** confirm_value_event() result (frontend `confirmResultSchema`). */
export const approvalResultSchema = z.looseObject({
  success: z.literal(true),
  message: z.string(),
  event_id: z.guid(),
  fully_confirmed: z.boolean(),
  reward_shares_created: z.number().int(),
  approved_as: z.enum(["approver_1_id", "approver_2_id"]).optional(),
  approved_by: z.guid().optional(),
  already_approved: z.boolean().optional(),
});

export const networkSchema = z.object({
  nodes: z.array(
    z.looseObject({
      member_id: z.guid(),
      full_name: z.string().nullable(),
      email: z.string().nullable(),
      standing_score: numeric,
      status: z.string(),
      backer_id: z.guid().nullable(),
      depth: z.number().int(),
    }),
  ),
});

export const dashboardSchema = z.looseObject({
  is_admin: z.boolean(),
  personal_pending_forecast: numeric,
  global_confirmed_standing: numeric.nullable(),
  global_pending_forecast: numeric.nullable(),
});

export const rulesSchema = z.object({ rules: z.record(z.string(), z.unknown()) });

export const ruleUpdateResultSchema = z.looseObject({
  success: z.literal(true),
  key: z.string(),
  value: z.unknown(),
  updated_by: z.guid(),
});

const page = (max: number, dflt: number) =>
  z.object({
    limit: z.coerce.number().int().min(1).max(max).default(dflt),
    offset: z.coerce.number().int().min(0).max(100_000).default(0),
  });

const eventListQuery = page(200, 50).extend({
  status: z.enum(["pending_confirmation", "confirmed", "rejected"]).optional(),
});

const eventParams = z.object({ id: z.guid() });
/** The RPC owns the key allowlist (22023 → 422 with its message); this only bounds the path segment. */
const ruleParams = z.object({ key: z.string().regex(/^[a-z_]{1,64}$/) });
const ruleBody = z.object({
  value: z.unknown().refine((v) => v !== undefined, { message: "Required" }),
});

type In<S extends z.ZodType> = z.input<S>;

export async function ledgerRoutes(app: FastifyInstance, { pools }: LedgerModuleDeps): Promise<void> {
  /**
   * The caller's reward shares (incoming) and shares minted from the caller's
   * own events (outgoing), newest event first. my_rewards filters on
   * current_member_id() itself, so admins see only their own rows here too.
   */
  defineRoute(app, {
    method: "GET",
    url: "/v1/rewards",
    summary: "The caller's reward shares and liquid balance (my_rewards)",
    tag: "ledger",
    access: "user",
    query: page(500, 200),
    response: rewardsSchema,
    handler: async ({ req, query }) =>
      withAccess(req, pools, async ({ tx }) => {
        const result = await tx.execute(sql`
          select jsonb_build_object(
            'rewards', coalesce((
                select jsonb_agg(to_jsonb(r) order by r.event_created_at desc, r.reward_id)
                  from (select * from public.my_rewards
                         order by event_created_at desc, reward_id
                         limit ${query.limit} offset ${query.offset}) r), '[]'::jsonb),
            'limit', ${query.limit}::int,
            'offset', ${query.offset}::int) as r`);
        return firstRow<{ r: In<typeof rewardsSchema> }>(result)?.r as In<typeof rewardsSchema>;
      }),
  });

  /**
   * Value events visible under value_event_select_own: the caller's own events
   * and events they are designated to approve; admins see every event (the
   * sign-off queue). No own-member filter on purpose — this is the admin list.
   */
  defineRoute(app, {
    method: "GET",
    url: "/v1/value-events",
    summary: "Value events visible to the caller (admins: all, for sign-off)",
    tag: "ledger",
    access: "user",
    query: eventListQuery,
    response: valueEventListSchema,
    handler: async ({ req, query }) =>
      withAccess(req, pools, async ({ tx }) => {
        const status = query.status ?? null;
        const result = await tx.execute(sql`
          with visible as (
            select * from public.value_event
             where ${status}::text is null or status = ${status}::text)
          select jsonb_build_object(
            'value_events', coalesce((
                select jsonb_agg(to_jsonb(v) order by v.created_at desc, v.id)
                  from (select * from visible
                         order by created_at desc, id
                         limit ${query.limit} offset ${query.offset}) v), '[]'::jsonb),
            'total', (select count(*) from visible)::int,
            'limit', ${query.limit}::int,
            'offset', ${query.offset}::int) as r`);
        return firstRow<{ r: In<typeof valueEventListSchema> }>(result)?.r as In<typeof valueEventListSchema>;
      }),
  });

  /** Event detail with approvals and minted shares (get_value_event_detail: 403 not visible, 404 unknown). */
  defineRoute(app, {
    method: "GET",
    url: "/v1/value-events/:id",
    summary: "Value event detail with approvals and reward shares",
    tag: "ledger",
    access: "user",
    params: eventParams,
    response: valueEventDetailSchema,
    handler: async ({ req, params }) =>
      withAccess(req, pools, async ({ tx }) => {
        const result = await tx.execute(sql`select public.get_value_event_detail(${params.id}::uuid) as r`);
        return firstRow<{ r: In<typeof valueEventDetailSchema> }>(result)?.r as In<typeof valueEventDetailSchema>;
      }),
  });

  /**
   * Record the caller's signature (maker-checker, AGENTS.md §9.4). The second
   * valid signature confirms the event and mints shares in the same
   * transaction. Idempotent per signer (already_approved). Access is `active`,
   * not `admin`: designated non-admin approvers sign through the same RPC,
   * which re-derives every authorization rule (42501 → 403, own or rejected
   * event 23001 → 409, concurrent slot fill 40001 → 409 retryable).
   */
  defineRoute(app, {
    method: "POST",
    url: "/v1/value-events/:id/approvals",
    summary: "Sign off a value event (dual sign-off)",
    tag: "ledger",
    access: "active",
    params: eventParams,
    response: approvalResultSchema,
    handler: async ({ req, params }) =>
      withAccess(req, pools, async ({ tx }) => {
        const result = await tx.execute(sql`select public.confirm_value_event(${params.id}::uuid) as r`);
        return firstRow<{ r: In<typeof approvalResultSchema> }>(result)?.r as In<typeof approvalResultSchema>;
      }),
  });

  /** Backing tree (get_network: caller + two levels down; admins: whole forest). */
  defineRoute(app, {
    method: "GET",
    url: "/v1/network",
    summary: "The caller's backing network",
    tag: "ledger",
    access: "user",
    response: networkSchema,
    handler: async ({ req }) =>
      withAccess(req, pools, async ({ tx }) => {
        const result = await tx.execute(sql`select jsonb_build_object('nodes', public.get_network()) as r`);
        return firstRow<{ r: In<typeof networkSchema> }>(result)?.r as In<typeof networkSchema>;
      }),
  });

  /** Dashboard forecast figures (get_dashboard_summary; global figures null for non-admins). */
  defineRoute(app, {
    method: "GET",
    url: "/v1/dashboard",
    summary: "Dashboard summary (personal forecast; global figures for admins)",
    tag: "ledger",
    access: "user",
    response: dashboardSchema,
    handler: async ({ req }) =>
      withAccess(req, pools, async ({ tx }) => {
        const result = await tx.execute(sql`select public.get_dashboard_summary() as r`);
        return firstRow<{ r: In<typeof dashboardSchema> }>(result)?.r as In<typeof dashboardSchema>;
      }),
  });

  /** Active rule values (get_active_rules), keyed by rule key. */
  defineRoute(app, {
    method: "GET",
    url: "/v1/rules",
    summary: "Active rule configuration",
    tag: "rules",
    access: "user",
    response: rulesSchema,
    handler: async ({ req }) =>
      withAccess(req, pools, async ({ tx }) => {
        const result = await tx.execute(
          sql`select jsonb_build_object('rules', coalesce(public.get_active_rules(), '{}'::jsonb)) as r`,
        );
        return firstRow<{ r: In<typeof rulesSchema> }>(result)?.r as In<typeof rulesSchema>;
      }),
  });

  /**
   * Replace one rule's value (update_rule_config: versioned swap, structural
   * validation per key in SQL → 422 with the RPC's message). Admin only;
   * non-admins get the unknown-route 404.
   */
  defineRoute(app, {
    method: "PUT",
    url: "/v1/rules/:key",
    summary: "Update a rule value (admin)",
    tag: "rules",
    access: "admin",
    params: ruleParams,
    body: ruleBody,
    response: ruleUpdateResultSchema,
    handler: async ({ req, params, body }) =>
      withAccess(req, pools, async ({ tx }) => {
        const result = await tx.execute(
          sql`select public.update_rule_config(${params.key}, ${JSON.stringify(body.value)}::jsonb) as r`,
        );
        return firstRow<{ r: In<typeof ruleUpdateResultSchema> }>(result)?.r as In<typeof ruleUpdateResultSchema>;
      }),
  });
}
