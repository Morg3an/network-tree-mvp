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
  /** Legacy rows: payout details as submitted before 20261118000000. New rows: {}. */
  metadata: z.record(z.string(), z.unknown()).nullable(),
  /** Payout snapshot (NULL on legacy rows, which can only be rejected). */
  destination_method: z.enum(["mpesa", "bank"]).nullable(),
  destination_hint: z.string().nullable(),
  destination_version: z.number().int().nullable(),
  gross_amount: numeric.nullable(),
  tax_rate: numeric.nullable(),
  tax_withheld: numeric.nullable(),
  net_amount: numeric.nullable(),
  approved_by: z.guid().nullable(),
  approved_at: ts.nullable(),
  payment_reference: z.string().nullable(),
});

export const redemptionListSchema = z.object({
  redemptions: z.array(redemptionRowSchema),
  limit: z.number().int(),
  offset: z.number().int(),
});

/** What an admin needs to pay: the member's CURRENT saved destination and KYC state. */
export const adminRedemptionRowSchema = redemptionRowSchema.extend({
  member_name: z.string().nullable(),
  legal_name: z.string().nullable(),
  kra_pin: z.string().nullable(),
  kyc_status: z.enum(["pending", "verified", "rejected"]).nullable(),
  destination: z
    .looseObject({
      method: z.enum(["mpesa", "bank"]),
      phone: z.string().nullable(),
      bank_name: z.string().nullable(),
      account_number: z.string().nullable(),
      account_name: z.string().nullable(),
      version: z.number().int(),
      changed_at: ts,
    })
    .nullable(),
  /** false when the member changed the destination after requesting (approval refused). */
  destination_current: z.boolean().nullable(),
  /** The newest IntaSend payout attempt (stage 2), or null. */
  latest_attempt: z
    .looseObject({
      id: z.guid(),
      attempt_no: z.number().int(),
      status: z.enum(["queued", "sending", "sent", "succeeded", "failed", "unknown"]),
      channel: z.enum(["MPESA-B2C", "PESALINK"]),
      bank_code: z.string().nullable(),
      amount: numeric,
      currency: z.string(),
      name_check: z.enum(["match", "mismatch", "unverified"]).nullable(),
      provider_account_name: z.string().nullable(),
      tracking_id: z.string().nullable(),
      transaction_id: z.string().nullable(),
      status_description: z.string().nullable(),
      failure_reason: z.string().nullable(),
      payment_reference: z.string().nullable(),
      settled_at: ts.nullable(),
      dispatched_by: z.guid(),
      resolved_by: z.guid().nullable(),
      last_checked_at: ts.nullable(),
      created_at: ts,
      updated_at: ts,
    })
    .nullable(),
});

export const adminRedemptionListSchema = z.object({
  redemptions: z.array(adminRedemptionRowSchema),
  /** All rows matching the status filter. */
  total: z.number().int(),
  limit: z.number().int(),
  offset: z.number().int(),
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
  gross_amount: numeric,
  tax_withheld: numeric,
  net_amount: numeric,
  destination_hint: z.string(),
});

/** process_redemption_request() result. */
export const decisionResultSchema = z.looseObject({
  success: z.literal(true),
  request_id: z.guid(),
  status: z.enum(["processing", "paid", "rejected"]),
  decided_by: z.guid(),
  payment_reference: z.string().optional(),
});

const trimmed = (min: number, max: number) => z.string().trim().min(min).max(max);

export const redemptionBodySchema = z.strictObject({
  /** Points to redeem. The RPC enforces the minimum and the balance (22023 → 422 with its message). */
  request_amount: z
    .number()
    .positive()
    .max(1e12)
    .refine((v) => Math.round(v * 1e4) / 1e4 === v, { message: "At most 4 decimal places" }),
  /** Must equal the active currency (rule currency_default); default = active currency. */
  currency_code: z.string().regex(/^[A-Za-z0-9]{3,10}$/).optional(),
});

export const decisionBodySchema = z
  .strictObject({
    status: z.enum(["processing", "paid", "rejected"]),
    reason: trimmed(1, 1000).optional(),
    /** The M-Pesa or bank transaction code; required for `paid` (format checked by the RPC). */
    payment_reference: trimmed(1, 64).optional(),
  })
  .refine((b) => b.status === "paid" || b.payment_reference === undefined, {
    message: "payment_reference is only accepted with status paid",
    path: ["payment_reference"],
  })
  .refine((b) => b.status !== "paid" || b.payment_reference !== undefined, {
    message: "payment_reference is required to mark a request paid",
    path: ["payment_reference"],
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
                  ${body.currency_code ?? null}::text) as r`,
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
                select jsonb_agg(
                         to_jsonb(r) || jsonb_build_object(
                           'member_name', m.metadata->>'full_name',
                           'legal_name', p.legal_name,
                           'kra_pin', p.kra_pin,
                           'kyc_status', p.kyc_status,
                           'destination', case when d.member_id is null then null else jsonb_build_object(
                             'method', d.method, 'phone', d.phone, 'bank_name', d.bank_name,
                             'account_number', d.account_number, 'account_name', d.account_name,
                             'version', d.version, 'changed_at', d.changed_at) end,
                           'destination_current', case when r.destination_version is null then null
                                                       else d.version is not distinct from r.destination_version end,
                           'latest_attempt', (
                             select jsonb_build_object(
                                      'id', a.id, 'attempt_no', a.attempt_no, 'status', a.status,
                                      'channel', a.channel, 'bank_code', a.bank_code, 'amount', a.amount,
                                      'currency', a.currency, 'name_check', a.name_check,
                                      'provider_account_name', a.provider_account_name,
                                      'tracking_id', a.tracking_id, 'transaction_id', a.transaction_id,
                                      'status_description', a.status_description,
                                      'failure_reason', a.failure_reason, 'payment_reference', a.payment_reference,
                                      'settled_at', a.settled_at, 'dispatched_by', a.dispatched_by,
                                      'resolved_by', a.resolved_by, 'last_checked_at', a.last_checked_at,
                                      'created_at', a.created_at, 'updated_at', a.updated_at)
                               from public.payout_attempt a
                              where a.request_id = r.id
                              order by a.attempt_no desc
                              limit 1))
                         order by r.created_at desc, r.id)
                  from (select * from visible
                         order by created_at desc, id
                         limit ${query.limit} offset ${query.offset}) r
                  left join public.member m on m.id = r.member_id
                  left join public.member_payout_profile p on p.member_id = r.member_id
                  left join public.payout_destination d on d.member_id = r.member_id), '[]'::jsonb),
            'total', (select count(*) from visible)::int,
            'limit', ${query.limit}::int,
            'offset', ${query.offset}::int) as r`);
        return firstRow<{ r: In<typeof adminRedemptionListSchema> }>(result)?.r as In<
          typeof adminRedemptionListSchema
        >;
      }),
  });

  /**
   * Decide a request: pending → processing (the approval: pause, global daily
   * cap, verified KYC, unchanged destination) | rejected; processing → paid
   * (payment_reference required, writes payout_tax_record) | rejected.
   * Rejection refunds by dropping out of the balance deduction (§5.4).
   * Terminal / repeated / skipped decisions 23001 → 409; a reused payment
   * reference 23505 → 409; unknown 404.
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
            sql`select public.process_redemption_request(${params.id}::uuid, ${body.status},
                  ${body.reason ?? null}::text, ${body.payment_reference ?? null}::text) as r`,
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
