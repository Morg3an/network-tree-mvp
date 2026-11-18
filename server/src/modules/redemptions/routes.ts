import { sql } from "drizzle-orm";
import { z } from "zod";
import type { FastifyInstance } from "fastify";
import type { Pools } from "../../db/pools.js";
import { firstRow } from "../../db/context.js";
import { withAccess } from "../../plugins/access.js";
import { HttpError } from "../../plugins/errors.js";
import { idempotent } from "../../plugins/idempotency.js";
import { defineRoute } from "../../http/route.js";

/**
 * Phase 4: cash redemption (AGENTS.md §13). The balance gate, minimum,
 * conversion rate and currency live in request_redemption(); the lifecycle in
 * process_redemption_request() and the enforce_redemption_lifecycle trigger.
 * Nothing here recomputes a balance (§6A.1 rule 1).
 */
export interface RedemptionsModuleDeps {
  pools: Pools;
}

const numeric = z.number();
const ts = z.string();

export const redemptionRowSchema = z.looseObject({
  id: z.guid(),
  member_id: z.guid(),
  points_deducted: numeric,
  fiat_value: numeric,
  currency: z.string(),
  status: z.enum(["pending", "processing", "paid", "rejected"]),
  created_at: ts,
  decided_at: ts.nullable(),
  decided_by: z.guid().nullable(),
  decided_reason: z.string().nullable(),
  /** Payout details as submitted (own rows; admins need them to pay). */
  metadata: z.record(z.string(), z.unknown()).nullable(),
});

export const redemptionListSchema = z.object({
  redemptions: z.array(redemptionRowSchema),
  limit: z.number().int(),
  offset: z.number().int(),
});

export const adminRedemptionListSchema = redemptionListSchema.extend({
  /** All rows matching the status filter. */
  total: z.number().int(),
});

/** request_redemption() result (frontend `requestRedemptionRpcSchema`). */
export const redemptionResultSchema = z.looseObject({
  success: z.literal(true),
  request_id: z.guid(),
  request_amount: numeric,
  points_deducted: numeric,
  fiat_value: numeric,
  currency: z.string(),
  status: z.literal("pending"),
});

/** process_redemption_request() result. */
export const decisionResultSchema = z.looseObject({
  success: z.literal(true),
  request_id: z.guid(),
  status: z.enum(["processing", "paid", "rejected"]),
  decided_by: z.guid(),
});

const trimmed = (min: number, max: number) => z.string().trim().min(min).max(max);

/**
 * Exactly the fields the RedeemModal collects. Strict: unknown keys are
 * refused (400) rather than stored next to payout PII.
 */
export const payoutDetailsSchema = z.discriminatedUnion("method", [
  z.strictObject({
    method: z.literal("mpesa"),
    phone: z.string().trim().regex(/^\+?[0-9()\s-]{9,20}$/),
  }),
  z.strictObject({
    method: z.literal("bank"),
    bank_name: trimmed(1, 100),
    account_number: trimmed(1, 64),
    account_name: trimmed(1, 120),
  }),
]);

export const redemptionBodySchema = z.strictObject({
  /** Points to redeem. The RPC enforces the minimum and the balance (22023 → 422 with its message). */
  request_amount: z
    .number()
    .positive()
    .max(1e12)
    .refine((v) => Math.round(v * 1e4) / 1e4 === v, { message: "At most 4 decimal places" }),
  /** Must equal the active currency (rule currency_default); default = active currency. */
  currency_code: z.string().regex(/^[A-Za-z0-9]{3,10}$/).optional(),
  payout_details: payoutDetailsSchema,
});

export const decisionBodySchema = z.strictObject({
  status: z.enum(["processing", "paid", "rejected"]),
  reason: trimmed(1, 1000).optional(),
});

const page = (max: number, dflt: number) =>
  z.object({
    limit: z.coerce.number().int().min(1).max(max).default(dflt),
    offset: z.coerce.number().int().min(0).max(100_000).default(0),
  });
const statusFilter = z.enum(["pending", "processing", "paid", "rejected"]).optional();
const idParams = z.object({ id: z.guid() });

type In<S extends z.ZodType> = z.input<S>;

const REQUEST_SCOPE = "POST /v1/redemptions";

function isPg42501(err: unknown): boolean {
  const e = err as { code?: unknown; cause?: { code?: unknown } } | null;
  return e?.code === "42501" || e?.cause?.code === "42501";
}

export async function redemptionsRoutes(app: FastifyInstance, { pools }: RedemptionsModuleDeps): Promise<void> {
  /**
   * Request a payout. Idempotency-Key required: the key row commits with the
   * redemption row (plugins/idempotency.ts), so a retried request never
   * deducts twice. request_redemption takes the per-member advisory lock
   * before reading the balance; concurrent requests serialize.
   */
  defineRoute(app, {
    method: "POST",
    url: "/v1/redemptions",
    summary: "Request a cash redemption (Idempotency-Key required)",
    tag: "redemptions",
    access: "active",
    buckets: ["redemption"],
    idempotencyKey: "required",
    body: redemptionBodySchema,
    response: redemptionResultSchema,
    successStatus: 201,
    handler: async ({ req, reply, body, idempotencyKey }) =>
      withAccess(req, pools, async ({ tx }) =>
        idempotent(tx, { reply, scope: REQUEST_SCOPE, key: idempotencyKey, body, status: 201 }, async () => {
          const result = await tx.execute(
            sql`select public.request_redemption(
                  ${body.request_amount}::numeric,
                  ${body.currency_code ?? null}::text,
                  ${JSON.stringify(body.payout_details)}::jsonb) as r`,
          );
          return firstRow<{ r: In<typeof redemptionResultSchema> }>(result)?.r as In<typeof redemptionResultSchema>;
        }),
      ),
  });

  /**
   * The caller's own redemption requests, newest first. Explicit own filter:
   * redemption_select_admin would otherwise return every member's rows to an
   * admin (the payout queue is GET /v1/admin/redemptions).
   */
  defineRoute(app, {
    method: "GET",
    url: "/v1/redemptions",
    summary: "The caller's redemption requests",
    tag: "redemptions",
    access: "user",
    query: page(200, 50),
    response: redemptionListSchema,
    handler: async ({ req, query }) =>
      withAccess(req, pools, async ({ tx }) => {
        const result = await tx.execute(sql`
          select jsonb_build_object(
            'redemptions', coalesce((
                select jsonb_agg(to_jsonb(r) order by r.created_at desc, r.id)
                  from (select * from public.redemption_request
                         where member_id = public.current_member_id()
                         order by created_at desc, id
                         limit ${query.limit} offset ${query.offset}) r), '[]'::jsonb),
            'limit', ${query.limit}::int,
            'offset', ${query.offset}::int) as r`);
        return firstRow<{ r: In<typeof redemptionListSchema> }>(result)?.r as In<typeof redemptionListSchema>;
      }),
  });

  /** Admin payout queue: every member's requests (redemption_select_admin), optional status filter. */
  defineRoute(app, {
    method: "GET",
    url: "/v1/admin/redemptions",
    summary: "All redemption requests (admin payout queue)",
    tag: "redemptions",
    access: "admin",
    query: page(200, 50).extend({ status: statusFilter }),
    response: adminRedemptionListSchema,
    handler: async ({ req, query }) =>
      withAccess(req, pools, async ({ tx }) => {
        const status = query.status ?? null;
        const result = await tx.execute(sql`
          with visible as (
            select * from public.redemption_request
             where ${status}::text is null or status = ${status}::text)
          select jsonb_build_object(
            'redemptions', coalesce((
                select jsonb_agg(to_jsonb(r) order by r.created_at desc, r.id)
                  from (select * from visible
                         order by created_at desc, id
                         limit ${query.limit} offset ${query.offset}) r), '[]'::jsonb),
            'total', (select count(*) from visible)::int,
            'limit', ${query.limit}::int,
            'offset', ${query.offset}::int) as r`);
        return firstRow<{ r: In<typeof adminRedemptionListSchema> }>(result)?.r as In<
          typeof adminRedemptionListSchema
        >;
      }),
  });

  /**
   * Decide a request (pending → processing | paid | rejected, processing →
   * paid | rejected). Rejection refunds by dropping out of the balance
   * deduction (§5.4). Terminal / repeated decisions 23001 → 409; unknown 404.
   * An admin deciding their own request gets 409 `maker_checker` (the RPC
   * raises 42501, which admin routes would otherwise mask as 404 — the caller
   * already passed the admin check in this transaction, so the only 42501
   * left is the self-decision guard).
   */
  defineRoute(app, {
    method: "POST",
    url: "/v1/redemptions/:id/decision",
    summary: "Decide a redemption request (admin; never your own)",
    tag: "redemptions",
    access: "admin",
    params: idParams,
    body: decisionBodySchema,
    response: decisionResultSchema,
    handler: async ({ req, params, body }) =>
      withAccess(req, pools, async ({ tx }) => {
        try {
          const result = await tx.execute(
            sql`select public.process_redemption_request(${params.id}::uuid, ${body.status}, ${body.reason ?? null}::text) as r`,
          );
          return firstRow<{ r: In<typeof decisionResultSchema> }>(result)?.r as In<typeof decisionResultSchema>;
        } catch (err) {
          if (isPg42501(err)) {
            throw new HttpError(409, "maker_checker", "Another administrator must decide your own redemption request");
          }
          throw err;
        }
      }),
  });
}
