import { createHash, timingSafeEqual } from "node:crypto";
import { sql } from "drizzle-orm";
import { z } from "zod";
import type { FastifyInstance } from "fastify";
import type { Env } from "../../env.js";
import type { Pools } from "../../db/pools.js";
import { firstRow, withIngest } from "../../db/context.js";
import { withAccess } from "../../plugins/access.js";
import { HttpError, sqlStateOf } from "../../plugins/errors.js";
import { addRouteDoc, defineRoute } from "../../http/route.js";
import { createIntasendClient, type Bank, type IntasendClient } from "../../integrations/intasend/client.js";

/**
 * Payouts, stage 2 (migration 20261119000000): an admin sends an approved
 * (`processing`) request through IntaSend; the worker does the send and the
 * status polling. Every rule (maker-checker, gates, the never-twice attempt
 * lifecycle, settlement) lives in dispatch_payout / resolve_payout_attempt and
 * the payout_attempt triggers; handlers validate shapes only.
 *
 * The IntaSend webhook is not signed: its dashboard "challenge" is a shared
 * string echoed in the body. A delivery therefore only queues a status query
 * (payout_webhook_nudge); the worker's own status call decides.
 */
export interface PayoutDispatchModuleDeps {
  env: Env;
  pools: Pools;
  /** Test hook: IntaSend client for the bank list (public endpoint). */
  intasend?: IntasendClient;
}

type In<S extends z.ZodType> = z.input<S>;

const idParams = z.object({ id: z.guid() });
const trimmed = (min: number, max: number) => z.string().trim().min(min).max(max);

export const dispatchBodySchema = z.strictObject({
  /** IntaSend PesaLink bank code; required for bank destinations, refused for M-Pesa (the RPC decides). */
  bank_code: z.string().regex(/^[0-9]{1,10}$/).optional(),
});

export const dispatchResultSchema = z.looseObject({
  success: z.literal(true),
  attempt_id: z.guid(),
  request_id: z.guid(),
  attempt_no: z.number().int(),
  status: z.literal("queued"),
  channel: z.enum(["MPESA-B2C", "PESALINK"]),
  amount: z.number(),
  currency: z.string(),
  destination_hint: z.string(),
  dispatched_by: z.guid(),
});

export const resolutionBodySchema = z
  .strictObject({
    outcome: z.enum(["paid", "failed"]),
    /** The M-Pesa / bank transaction code; optional for `paid` when IntaSend reported a transaction id. */
    payment_reference: trimmed(1, 64).optional(),
    /** What the admin checked in the IntaSend dashboard. */
    note: trimmed(10, 1000),
  })
  .refine((b) => b.outcome === "paid" || b.payment_reference === undefined, {
    message: "payment_reference is only accepted with outcome paid",
    path: ["payment_reference"],
  });

export const resolutionResultSchema = z.looseObject({
  success: z.literal(true),
  attempt_id: z.guid(),
  attempt_status: z.enum(["succeeded", "failed"]),
  request_id: z.guid(),
  request_status: z.string(),
  payment_reference: z.string().optional(),
  resolved_by: z.guid(),
});

export const bankListSchema = z.object({
  /** false when PAYOUT_DISPATCH is not `intasend`: the admin pays manually (banks is then empty). */
  dispatch_enabled: z.boolean(),
  banks: z.array(z.object({ bank_name: z.string(), bank_code: z.string() })),
});

/** IntaSend callback body: only these fields are read; everything else (names, accounts) is dropped unlogged. */
export const intasendWebhookSchema = z.looseObject({
  challenge: z.string().max(512).optional(),
  topic: z.string().max(64).optional(),
  tracking_id: z.string().min(1).max(100).optional(),
});

export const intasendWebhookResultSchema = z.object({ status: z.enum(["queued", "ignored"]) });

const BANKS_TTL_MS = 60 * 60 * 1000;

function challengeMatches(given: string | undefined, expected: string): boolean {
  if (typeof given !== "string") return false;
  const a = createHash("sha256").update(given).digest();
  const b = createHash("sha256").update(expected).digest();
  return timingSafeEqual(a, b);
}

export async function payoutDispatchRoutes(app: FastifyInstance, deps: PayoutDispatchModuleDeps): Promise<void> {
  const { env, pools } = deps;
  const enabled = env.PAYOUT_DISPATCH === "intasend";
  const requireEnabled = () => {
    if (!enabled) {
      throw new HttpError(503, "payout_dispatch_disabled", "Sending payouts through IntaSend is not enabled; pay manually");
    }
  };

  /**
   * Queue an IntaSend send of an approved request. The worker re-checks the
   * gates, validates the account and sends once. Own request → 409
   * `maker_checker` (the RPC's 42501, after the admin check passed).
   */
  defineRoute(app, {
    method: "POST",
    url: "/v1/redemptions/:id/dispatch",
    summary: "Send an approved payout through IntaSend (admin; never your own)",
    tag: "payouts",
    access: "admin",
    params: idParams,
    body: dispatchBodySchema,
    response: dispatchResultSchema,
    successStatus: 202,
    handler: async ({ req, params, body }) => {
      requireEnabled();
      return withAccess(req, pools, async ({ tx }) => {
        try {
          const result = await tx.execute(
            sql`select public.dispatch_payout(${params.id}::uuid, ${body.bank_code ?? null}::text) as r`,
          );
          return firstRow<{ r: In<typeof dispatchResultSchema> }>(result)?.r as In<typeof dispatchResultSchema>;
        } catch (err) {
          if (sqlStateOf(err) === "42501") {
            throw new HttpError(409, "maker_checker", "Another administrator must send your own payout");
          }
          throw err;
        }
      });
    },
  });

  /**
   * Record what an admin found in IntaSend: `paid` (an unknown or unsettled
   * succeeded attempt; settles the request and writes the tax record) or
   * `failed` (a queued or unknown attempt; the request stays processing).
   * Works while dispatch is disabled, so open attempts can always be closed.
   */
  defineRoute(app, {
    method: "POST",
    url: "/v1/payout-attempts/:id/resolution",
    summary: "Resolve an IntaSend payout attempt (admin; never your own)",
    tag: "payouts",
    access: "admin",
    params: idParams,
    body: resolutionBodySchema,
    response: resolutionResultSchema,
    handler: async ({ req, params, body }) =>
      withAccess(req, pools, async ({ tx }) => {
        try {
          const result = await tx.execute(
            sql`select public.resolve_payout_attempt(${params.id}::uuid, ${body.outcome},
                  ${body.payment_reference ?? null}::text, ${body.note}::text) as r`,
          );
          return firstRow<{ r: In<typeof resolutionResultSchema> }>(result)?.r as In<typeof resolutionResultSchema>;
        } catch (err) {
          if (sqlStateOf(err) === "42501") {
            throw new HttpError(409, "maker_checker", "Another administrator must resolve your own payout");
          }
          throw err;
        }
      }),
  });

  // Bank list for the Send dialog (IntaSend's public endpoint, cached 1 h).
  // Also tells the admin UI whether dispatch is on: disabled is a normal
  // state (200, dispatch_enabled false), not an error.
  const intasend =
    deps.intasend ?? createIntasendClient({ baseUrl: env.INTASEND_BASE_URL, secretKey: "", timeoutMs: 8000 });
  let banks: { at: number; rows: Bank[] } | null = null;
  defineRoute(app, {
    method: "GET",
    url: "/v1/admin/payout-banks",
    summary: "Whether IntaSend dispatch is on, and the banks it can pay (PesaLink codes)",
    tag: "payouts",
    access: "admin",
    response: bankListSchema,
    handler: async ({ req }) =>
      withAccess(req, pools, async () => {
        if (!enabled) return { dispatch_enabled: false, banks: [] };
        if (!banks || Date.now() - banks.at > BANKS_TTL_MS) {
          try {
            const rows = await intasend.bankCodes("ke");
            if (rows.length === 0) throw new Error("empty bank list");
            banks = { at: Date.now(), rows };
          } catch (err) {
            req.log.warn({ error: err instanceof Error ? err.message : "error" }, "IntaSend bank list unavailable");
            if (!banks) throw new HttpError(503, "upstream_unavailable", "The bank list is unavailable; try again shortly", {}, true);
          }
        }
        return { dispatch_enabled: true, banks: banks.rows };
      }),
  });

  addRouteDoc(app, {
    method: "POST",
    url: "/v1/webhooks/intasend",
    summary: "IntaSend send-money callback (dashboard challenge; only queues a status query)",
    tag: "webhooks",
    access: "public",
    buckets: ["webhook"],
    body: intasendWebhookSchema,
    response: intasendWebhookResultSchema,
    successStatus: 200,
  });

  await app.register(async (scope) => {
    // JSON only (every other content type → 415).
    scope.removeAllContentTypeParsers();
    scope.addContentTypeParser("application/json", { parseAs: "string" }, (_req, body, done) => {
      try {
        done(null, JSON.parse(String(body)));
      } catch {
        done(new HttpError(400, "bad_request", "Bad request"), undefined);
      }
    });

    scope.route({
      method: "POST",
      url: "/v1/webhooks/intasend",
      config: { access: "public", buckets: ["webhook"] },
      handler: async (req, reply) => {
        const expected = env.INTASEND_WEBHOOK_CHALLENGE;
        if (!expected) {
          req.log.error("INTASEND_WEBHOOK_CHALLENGE is not configured; refusing webhook");
          throw new HttpError(503, "unavailable", "Webhook receiver is not configured", { "retry-after": "60" }, true);
        }
        const parsed = intasendWebhookSchema.safeParse(req.body);
        if (!parsed.success) throw new HttpError(400, "invalid_request", "Invalid body");
        if (!challengeMatches(parsed.data.challenge, expected)) {
          throw new HttpError(401, "invalid_challenge", "Invalid webhook challenge");
        }
        const { topic, tracking_id } = parsed.data;
        let status: "queued" | "ignored" = "ignored";
        if ((topic === undefined || topic === "send_money_event") && tracking_id) {
          const row = await withIngest(pools.ingest, async (tx) =>
            firstRow<{ s: string }>(await tx.execute(sql`select public.payout_webhook_nudge(${tracking_id}::text) as s`)),
          );
          status = row?.s === "queued" ? "queued" : "ignored";
        }
        req.log.info({ topic: topic ?? null, outcome: status }, "intasend webhook");
        return reply.code(200).send({ data: { status } });
      },
    });
  });
}
