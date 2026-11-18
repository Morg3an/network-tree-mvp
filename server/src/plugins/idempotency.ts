import { createHash } from "node:crypto";
import { sql } from "drizzle-orm";
import type { FastifyReply } from "fastify";
import type { Tx } from "../db/pools.js";
import { firstRow } from "../db/context.js";
import { HttpError } from "./errors.js";

/**
 * Idempotency-Key for money routes (AGENTS.md §6.7). The key row lives in
 * Postgres (gateway_idempotency_key), not Redis, and is written in the SAME
 * transaction as the money write:
 *
 *   - success → key row and ledger row commit together; a retry with the same
 *     key and body replays the stored response (`Idempotent-Replayed: true`);
 *   - failure → both roll back, so a retry executes again;
 *   - concurrent requests with one key → the second blocks on the unique index
 *     until the first commits (replay) or aborts (executes);
 *   - same key, different body → 422 `idempotency_key_reuse`.
 *
 * The caller is auth.uid() inside the SQL functions, never a parameter. Keys
 * expire after 24 h (pg_cron `gateway-idempotency-purge`).
 */

/** JSON with object keys sorted at every level, so key order never changes the hash. */
export function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value) ?? "null";
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, v]) => v !== undefined)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${canonicalJson(v)}`).join(",")}}`;
}

export function requestHash(body: unknown): string {
  return createHash("sha256").update(canonicalJson(body ?? null), "utf8").digest("hex");
}

type Begin =
  | { state: "new" }
  | { state: "mismatch" }
  | { state: "replay"; status_code: number; response: unknown };

export interface IdempotentOptions {
  reply: FastifyReply;
  /** Stable per route, e.g. `POST /v1/redemptions`. */
  scope: string;
  key: string;
  /** The validated body (hash input). */
  body: unknown;
  /** Status the route answers with on success (stored with the response). */
  status: number;
}

export async function idempotent<T>(tx: Tx, opts: IdempotentOptions, fn: () => Promise<T>): Promise<T> {
  const begun = firstRow<{ r: Begin }>(
    await tx.execute(
      sql`select public.gateway_idempotency_begin(${opts.scope}, ${opts.key}, ${requestHash(opts.body)}) as r`,
    ),
  )?.r;
  if (!begun) throw new Error("gateway_idempotency_begin returned no row");
  if (begun.state === "mismatch") {
    throw new HttpError(422, "idempotency_key_reuse", "This Idempotency-Key was already used with a different request");
  }
  if (begun.state === "replay") {
    void opts.reply.header("idempotent-replayed", "true");
    return begun.response as T;
  }
  const result = await fn();
  await tx.execute(
    sql`select public.gateway_idempotency_finish(${opts.scope}, ${opts.key}, ${opts.status}::int, ${JSON.stringify(result)}::jsonb)`,
  );
  return result;
}
