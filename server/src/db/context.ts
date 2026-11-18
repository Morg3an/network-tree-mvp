import { sql } from "drizzle-orm";
import type { Db, Tx } from "./pools.js";

/** Verified identity of the caller. Identity only — never authorization. */
export interface Principal {
  /** auth.users.id (JWT `sub`). */
  authId: string;
  /** The verified JWT payload, forwarded as request.jwt.claims (PostgREST parity). */
  claims: Readonly<Record<string, unknown>>;
}

/**
 * Runs `fn` in one transaction as role `authenticated` with the caller's JWT
 * claims, mirroring what PostgREST does per request. RLS and every
 * SECURITY DEFINER RPC (auth.uid(), current_member_id(), is_admin()) see the
 * same caller they would see through PostgREST.
 *
 * Both settings are transaction-local (is_local = true): they end at
 * COMMIT/ROLLBACK, so nothing leaks to the next request on a pooled
 * connection (risk R3) — including behind a transaction-mode pooler.
 */
export async function withUser<T>(db: Db, principal: Principal, fn: (tx: Tx) => Promise<T>): Promise<T> {
  const claims = JSON.stringify({ ...principal.claims, sub: principal.authId, role: "authenticated" });
  return db.transaction(async (tx) => {
    // auth.uid() reads request.jwt.claim.sub BEFORE request.jwt.claims, so
    // both are set: a stale claim.sub can never override the verified caller.
    // app.gateway_request marks the transaction as gateway-originated: RPCs
    // that must not be reachable through PostgREST (they would skip the
    // gateway's rate limits, e.g. submit_opportunity) require it. PostgREST
    // requests cannot set it.
    await tx.execute(sql`
      select set_config('role', 'authenticated', true),
             set_config('request.jwt.claims', ${claims}, true),
             set_config('request.jwt.claim.sub', ${principal.authId}, true),
             set_config('app.gateway_request', 'on', true)`);
    return fn(tx);
  });
}

/**
 * One transaction as role `anon` for public routes (join validate/redeem),
 * mirroring a PostgREST request made with the anon key. Claims carry no
 * `sub`, and claim.sub is set to '' so auth.uid() is NULL even if a pooled
 * session ever held a value. Marked as a gateway transaction like withUser.
 */
export async function withAnon<T>(db: Db, fn: (tx: Tx) => Promise<T>): Promise<T> {
  return db.transaction(async (tx) => {
    await tx.execute(sql`
      select set_config('role', 'anon', true),
             set_config('request.jwt.claims', '{"role":"anon"}', true),
             set_config('request.jwt.claim.sub', '', true),
             set_config('app.gateway_request', 'on', true)`);
    return fn(tx);
  });
}

/**
 * One transaction on the webhook_ingest pool. No role switch and no JWT
 * claims: the role's only power is EXECUTE on the ingest RPCs.
 */
export async function withIngest<T>(db: Db, fn: (tx: Tx) => Promise<T>): Promise<T> {
  return db.transaction(fn);
}

/** First row of a raw query result, or undefined. */
export function firstRow<T>(result: { rows: unknown[] }): T | undefined {
  return result.rows[0] as T | undefined;
}
