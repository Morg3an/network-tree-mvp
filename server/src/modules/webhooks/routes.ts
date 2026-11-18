import { sql } from "drizzle-orm";
import { z } from "zod";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import type { Env } from "../../env.js";
import type { Pools } from "../../db/pools.js";
import { firstRow, withIngest } from "../../db/context.js";
import { addRouteDoc } from "../../http/route.js";
import { HttpError } from "../../plugins/errors.js";
import { FRAPPE_SIGNATURE_HEADER, bodyDigest, verifyFrappeSignature } from "./signature.js";
import { frappeTimeToEpochMs } from "./frappe-time.js";
import type { ReplayStore } from "./replay.js";

export interface WebhooksModuleDeps {
  env: Env;
  pools: Pools;
  replay: ReplayStore;
  /** Clock for the sent_at window (tests). */
  now?: () => number;
}

/** A Frappe document name: 1–140 chars, no control characters, no padding. */
const frappeName = z
  .string()
  .min(1)
  .max(140)
  .regex(/^[^\u0000-\u001f\u007f]+$/, "must not contain control characters")
  .refine((s) => s === s.trim(), "must not have surrounding whitespace");

/**
 * Strict allowlist for the Opportunity webhook's JSON template. Unknown keys
 * are dropped before the RPC (and their names logged): identity/approval
 * fields can never reach the ledger from a payload (AGENTS.md §15).
 */
export const opportunityPayloadSchema = z.object({
  doctype: z.literal("Opportunity"),
  name: frappeName,
  status: z.string().max(40),
  contact_person: frappeName.nullish(),
  opportunity_amount: z.union([z.string().max(40), z.number()]).nullish(),
  currency: z.string().max(10).nullish(),
  modified: z.string().max(40).nullish(),
  custom_cygnite_tracker_id: z.string().max(64).nullish(),
  sent_at: z.string().max(40),
});

export const contactPayloadSchema = z.object({
  doctype: z.literal("Contact"),
  name: frappeName,
  modified: z.string().max(40).nullish(),
  sent_at: z.string().max(40),
});

/** Template fields we know and deliberately do not use (not worth a log line). */
const KNOWN_UNUSED = new Set(["opportunity_from", "party_name"]);

export const webhookResultSchema = z.object({
  status: z.enum(["recorded", "duplicate", "ignored", "queued"]),
  deal_id: z.string().optional(),
  contact_id: z.string().optional(),
  event_id: z.guid().nullable().optional(),
  tracker_updated: z.boolean().optional(),
  /** true when answered from the replay cache without touching the database. */
  replay: z.boolean().optional(),
});
type WebhookResult = z.infer<typeof webhookResultSchema>;

interface IngestRow {
  status: string;
  deal_id?: string;
  contact_id?: string;
  event_id?: string | null;
  tracker_updated?: boolean;
}

export async function webhooksRoutes(app: FastifyInstance, deps: WebhooksModuleDeps): Promise<void> {
  const now = deps.now ?? Date.now;

  for (const [url, summary, body] of [
    ["/v1/webhooks/erpnext/opportunity", "ERPNext Opportunity webhook (HMAC-signed)", opportunityPayloadSchema],
    ["/v1/webhooks/erpnext/contact", "ERPNext Contact webhook (HMAC-signed)", contactPayloadSchema],
  ] as const) {
    addRouteDoc(app, {
      method: "POST",
      url,
      summary,
      tag: "webhooks",
      access: "public",
      buckets: ["webhook"],
      body,
      response: webhookResultSchema,
      successStatus: 200,
    });
  }

  /**
   * Shared front half: signature over the raw bytes, then JSON, schema,
   * freshness. Returns the parsed payload and the body digest.
   */
  function authenticate<S extends z.ZodType>(req: FastifyRequest, schema: S): { payload: z.output<S>; digest: string } {
    const secret = deps.env.ERPNEXT_WEBHOOK_SECRET;
    if (!secret) {
      req.log.error("ERPNEXT_WEBHOOK_SECRET is not configured; refusing webhook");
      throw new HttpError(503, "unavailable", "Webhook receiver is not configured", { "retry-after": "60" }, true);
    }
    const raw = req.body;
    if (!Buffer.isBuffer(raw) || raw.length === 0) throw new HttpError(400, "bad_request", "Bad request");
    if (!verifyFrappeSignature(raw, req.headers[FRAPPE_SIGNATURE_HEADER], secret)) {
      throw new HttpError(401, "invalid_signature", "Invalid webhook signature");
    }

    let json: unknown;
    try {
      json = JSON.parse(raw.toString("utf8"));
    } catch {
      throw new HttpError(400, "bad_request", "Bad request");
    }
    const parsed = schema.safeParse(json);
    if (!parsed.success) {
      throw new HttpError(400, "invalid_request", "Invalid body", {}, false, {
        issues: parsed.error.issues.map((i) => ({ path: ["body", ...i.path.map(String)].join("."), message: i.message })),
      });
    }
    if (json && typeof json === "object") {
      const allowed = (schema as unknown as z.ZodObject).shape as Record<string, unknown>;
      const ignored = Object.keys(json).filter((k) => !(k in allowed) && !KNOWN_UNUSED.has(k));
      if (ignored.length) req.log.warn({ ignored_fields: ignored.slice(0, 20) }, "webhook payload fields ignored");
    }

    const payload = parsed.data as z.output<S> & { sent_at: string };
    const sentAt = frappeTimeToEpochMs(payload.sent_at, deps.env.ERPNEXT_TIME_ZONE);
    if (!Number.isFinite(sentAt)) {
      throw new HttpError(400, "invalid_request", "Invalid body", {}, false, {
        issues: [{ path: "body.sent_at", message: "must be a Frappe datetime" }],
      });
    }
    if (Math.abs(now() - sentAt) > deps.env.ERPNEXT_WEBHOOK_MAX_SKEW_SEC * 1000) {
      throw new HttpError(401, "stale_delivery", "Webhook delivery is outside the accepted time window");
    }
    return { payload, digest: bodyDigest(raw) };
  }

  /** Replay cache around the database work. */
  async function withReplayGuard(req: FastifyRequest, digest: string, work: () => Promise<WebhookResult>): Promise<WebhookResult> {
    let claimed: boolean | null = null;
    try {
      claimed = await deps.replay.claim(digest);
    } catch (err) {
      // Fail open: the database enforces idempotency on erpnext_deal_id.
      req.log.warn({ err }, "webhook replay cache unavailable");
    }
    if (claimed === false) return { status: "duplicate", replay: true };
    try {
      return await work();
    } catch (err) {
      if (claimed) {
        await deps.replay.release(digest).catch((e: unknown) => req.log.warn({ err: e }, "replay release failed"));
      }
      throw err;
    }
  }

  function send(reply: FastifyReply, req: FastifyRequest, result: WebhookResult) {
    const out = webhookResultSchema.safeParse(result);
    if (!out.success) {
      req.log.error({ issues: out.error.issues.slice(0, 5) }, "webhook response contract violation");
      throw new HttpError(500, "internal", "Something went wrong");
    }
    return reply.code(200).send({ data: out.data });
  }

  await app.register(async (scope) => {
    // Raw bytes for this scope only: the HMAC covers the exact body Frappe sent.
    // Every other content type (incl. Fastify's default text/plain) → 415.
    scope.removeAllContentTypeParsers();
    scope.addContentTypeParser("application/json", { parseAs: "buffer" }, (_req, body, done) => done(null, body));

    scope.route({
      method: "POST",
      url: "/v1/webhooks/erpnext/opportunity",
      config: { access: "public", buckets: ["webhook"] },
      handler: async (req, reply) => {
        const { payload, digest } = authenticate(req, opportunityPayloadSchema);
        const result = await withReplayGuard(req, digest, async () => {
          const doc = {
            doctype: payload.doctype,
            name: payload.name,
            status: payload.status,
            contact_person: payload.contact_person ?? null,
            opportunity_amount: payload.opportunity_amount ?? null,
            currency: payload.currency ?? null,
            modified: payload.modified ?? null,
            custom_cygnite_tracker_id: payload.custom_cygnite_tracker_id ?? null,
          };
          const row = await withIngest(deps.pools.ingest, async (tx) =>
            firstRow<{ r: IngestRow }>(
              await tx.execute(sql`select public.ingest_erpnext_opportunity(${JSON.stringify(doc)}::jsonb, 'webhook') as r`),
            ),
          );
          const r = row?.r;
          if (!r) throw new HttpError(500, "internal", "Something went wrong");
          req.log.info({ deal: payload.name, erp_status: payload.status, outcome: r.status }, "erpnext opportunity webhook");
          if (r.status === "unmapped") {
            throw new HttpError(422, "unmapped_contact", "No active network member is mapped to this ERPNext contact");
          }
          if (r.status === "member_inactive") {
            throw new HttpError(422, "member_inactive", "The mapped network member is not active");
          }
          return {
            status: r.status as WebhookResult["status"],
            ...(r.deal_id ? { deal_id: r.deal_id } : {}),
            ...(r.event_id !== undefined ? { event_id: r.event_id } : {}),
            ...(r.tracker_updated !== undefined ? { tracker_updated: r.tracker_updated } : {}),
          };
        });
        return send(reply, req, result);
      },
    });

    scope.route({
      method: "POST",
      url: "/v1/webhooks/erpnext/contact",
      config: { access: "public", buckets: ["webhook"] },
      handler: async (req, reply) => {
        const { payload, digest } = authenticate(req, contactPayloadSchema);
        const result = await withReplayGuard(req, digest, async () => {
          const row = await withIngest(deps.pools.ingest, async (tx) =>
            firstRow<{ r: IngestRow }>(
              await tx.execute(
                sql`select public.ingest_erpnext_contact(${JSON.stringify({ doctype: "Contact", name: payload.name })}::jsonb) as r`,
              ),
            ),
          );
          const r = row?.r;
          if (!r) throw new HttpError(500, "internal", "Something went wrong");
          // Contacts of non-members are routine (staff edit any Contact): not an error.
          return { status: r.status === "queued" ? "queued" : "ignored", contact_id: payload.name };
        });
        return send(reply, req, result);
      },
    });
  });
}
