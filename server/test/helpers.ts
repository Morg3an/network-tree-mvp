import { randomUUID } from "node:crypto";
import pg from "pg";
import { Redis } from "ioredis";
import type { FastifyInstance } from "fastify";
import { loadEnv, type Env } from "../src/env.js";
import { createPools, type Pools } from "../src/db/pools.js";
import { createRedisRateLimiter, type RateLimiter } from "../src/plugins/rate-limit.js";
import type { Authenticator } from "../src/plugins/auth.js";
import { buildApp } from "../src/app.js";
import { createRedisReplayStore, type ReplayStore } from "../src/modules/webhooks/replay.js";

/**
 * Integration tests run against the local stack (`bunx supabase start`,
 * migrations + seed applied). Defaults mirror server/.env.example; CI exports
 * the same values.
 */
export const LOCAL_DEFAULTS: Record<string, string> = {
  NODE_ENV: "test",
  LOG_LEVEL: "silent",
  SUPABASE_URL: "http://127.0.0.1:54321",
  DATABASE_URL_API: "postgres://api_authenticator:local-dev-api-authenticator@127.0.0.1:54322/postgres",
  DATABASE_URL_INGEST: "postgres://webhook_ingest:local-dev-webhook-ingest@127.0.0.1:54322/postgres",
  CORS_ORIGINS: "http://localhost:8080",
  // Project Redis (docker: network-tree-redis on 6380; CI service maps the same port).
  REDIS_URL: "redis://127.0.0.1:6380",
  // Never call the real breach API from tests (password-policy.test.ts uses a local fake).
  PASSWORD_BREACH_CHECK: "disabled",
};

export function testRedis(): Redis {
  return new Redis(testEnv().REDIS_URL, { maxRetriesPerRequest: 1, connectTimeout: 2_000 });
}

export interface TestApp {
  app: FastifyInstance;
  pools: Pools;
  redis: Redis;
  close(): Promise<void>;
}

/**
 * Real app over real pools and real Redis. Each instance gets its own
 * rate-limit key prefix so test files never share buckets.
 */
export async function makeApp(
  opts: {
    env?: Record<string, string>;
    auth?: Authenticator;
    limiter?: RateLimiter;
    replay?: ReplayStore;
    now?: () => number;
    extraRoutes?: (app: FastifyInstance) => void | Promise<void>;
  } = {},
): Promise<TestApp> {
  const env = testEnv(opts.env);
  const pools = createPools(env);
  const redis = testRedis();
  // Frozen clock per app instance: a window boundary can never fall mid-test.
  const frozen = Date.now();
  const app = await buildApp({
    env,
    pools,
    limiter: opts.limiter ?? createRedisRateLimiter(redis, `rl-test-${randomUUID()}`, () => frozen),
    replay: opts.replay ?? createRedisReplayStore(redis, `wh-test-${randomUUID()}`),
    ...(opts.now ? { now: opts.now } : {}),
    ...(opts.auth ? { auth: opts.auth } : {}),
    ...(opts.extraRoutes ? { extraRoutes: opts.extraRoutes } : {}),
  });
  return {
    app,
    pools,
    redis,
    async close() {
      await app.close();
      await pools.close();
      redis.disconnect();
    },
  };
}

/** Polls until `fn` returns a non-undefined value (audit rows are written after the response). */
export async function eventually<T>(fn: () => Promise<T | undefined>, timeoutMs = 3_000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const v = await fn();
    if (v !== undefined) return v;
    if (Date.now() > deadline) throw new Error("condition not met in time");
    await new Promise((r) => setTimeout(r, 50));
  }
}

/** The local stack's well-known demo service_role key (public, local-only, HS256). */
export const LOCAL_SERVICE_ROLE_KEY =
  "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJpc3MiOiJzdXBhYmFzZS1kZW1vIiwicm9sZSI6InNlcnZpY2Vfcm9sZSIsImV4cCI6MTk4MzgxMjk5Nn0.EGIM96RAZx35lJzdJsyH-qQwv8Hdp7fsn3W0YpN81IU";

export function testEnv(overrides: Record<string, string> = {}): Env {
  return loadEnv({ ...LOCAL_DEFAULTS, ...process.env, ...overrides, NODE_ENV: "test", LOG_LEVEL: "silent" });
}

/** Anon (publishable) key of the local stack — public by design. */
export const ANON_KEY =
  process.env["SUPABASE_ANON_KEY"] ??
  "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJpc3MiOiJzdXBhYmFzZS1kZW1vIiwicm9sZSI6ImFub24iLCJleHAiOjE5ODM4MTI5OTZ9.CRXP1A7WOeoJeXxjNni43kdQwgnWNReilDMblYTn_I0";

export const PERSONAS = {
  admin1: { email: "admin1@networktree.io", authId: "a1111111-1111-4111-a111-111111111111" },
  admin2: { email: "admin2@networktree.io", authId: "a2222222-2222-4222-a222-222222222222" },
  partner: { email: "partner@networktree.io", authId: "a3333333-3333-4333-a333-333333333333" },
} as const;
export type Persona = keyof typeof PERSONAS;

/**
 * Login password of the seeded personas: the public dev value from supabase/seed.sql
 * (local stack only; seed.sql never runs on hosted). TEST_SEED_PASSWORD overrides it.
 */
const SEED_PASSWORD = process.env["TEST_SEED_PASSWORD"] ?? "Password123!";

const tokenCache = new Map<Persona, string>();

/** Real GoTrue password grant for a seeded persona (password from seed.sql). */
export async function tokenFor(persona: Persona, { fresh = false } = {}): Promise<string> {
  const cached = tokenCache.get(persona);
  if (cached && !fresh) return cached;
  const env = testEnv();
  const res = await fetch(`${env.SUPABASE_URL}/auth/v1/token?grant_type=password`, {
    method: "POST",
    headers: { apikey: ANON_KEY, "content-type": "application/json" },
    body: JSON.stringify({ email: PERSONAS[persona].email, password: SEED_PASSWORD }),
  });
  if (!res.ok) throw new Error(`password grant for ${persona} failed: ${res.status} ${await res.text()}`);
  const body = (await res.json()) as { access_token: string };
  if (!fresh) tokenCache.set(persona, body.access_token);
  return body.access_token;
}

/* -------------------------------------------------------------------------- */
/* Fixtures (Phase 3). The gateway never connects as postgres (env.ts refuses */
/* it); tests use an owner connection ONLY to create fixtures and inspect     */
/* state.                                                                     */
/* -------------------------------------------------------------------------- */

export const TEST_ADMIN_DB_URL = process.env["TEST_DATABASE_URL_ADMIN"] ?? "postgres://postgres:postgres@127.0.0.1:54322/postgres";
export const TEST_WORKER_DB_URL =
  process.env["DATABASE_URL_WORKER"] ?? "postgres://crm_worker:local-dev-crm-worker@127.0.0.1:54322/postgres";

export function adminPool(): pg.Pool {
  return new pg.Pool({ connectionString: TEST_ADMIN_DB_URL, max: 3, application_name: "gateway-tests-fixtures" });
}

export function workerPool(): pg.Pool {
  return new pg.Pool({ connectionString: TEST_WORKER_DB_URL, max: 6, application_name: "gateway-tests-worker" });
}

/** A fresh member (own auth.users row) so tests never depend on or mutate seed links. */
export async function createTestMember(
  admin: pg.Pool,
  opts: { status?: string; fullName?: string | null; metadata?: Record<string, unknown> } = {},
): Promise<{ memberId: string; authId: string; email: string }> {
  const authId = randomUUID();
  const email = `t-${authId.slice(0, 8)}@test.internal`;
  await admin.query("insert into auth.users (id, email) values ($1, $2)", [authId, email]);
  const metadata = {
    email,
    ...(opts.fullName === null ? {} : { full_name: opts.fullName ?? `Test Member ${authId.slice(0, 4)}` }),
    ...(opts.metadata ?? {}),
  };
  const { rows } = await admin.query<{ id: string }>(
    "insert into public.member (auth_id, status, metadata) values ($1, $2, $3) returning id",
    [authId, opts.status ?? "active", JSON.stringify(metadata)],
  );
  return { memberId: rows[0]!.id, authId, email };
}

/**
 * Real GoTrue token for a member made by createTestMember: completes the
 * auth.users row the way seed.sql does (GoTrue cannot scan NULL token
 * columns), adds the email identity, then runs a password grant. No
 * `email_verified` key, so the member-on-confirmation trigger stays idle.
 */
export async function loginTestMember(admin: pg.Pool, m: { authId: string; email: string }): Promise<string> {
  const password = `T-${randomUUID()}`;
  await admin.query(
    `update auth.users
        set instance_id = '00000000-0000-0000-0000-000000000000', aud = 'authenticated', role = 'authenticated',
            encrypted_password = extensions.crypt($2, extensions.gen_salt('bf', 4)), email_confirmed_at = now(),
            confirmation_token = '', recovery_token = '', email_change_token_new = '', email_change_token_current = '',
            email_change = '', phone_change = '', phone_change_token = '', reauthentication_token = '',
            raw_app_meta_data = '{"provider":"email","providers":["email"]}', raw_user_meta_data = '{}',
            is_sso_user = false, is_anonymous = false, created_at = coalesce(created_at, now()), updated_at = now()
      where id = $1`,
    [m.authId, password],
  );
  await admin.query(
    `insert into auth.identities (id, user_id, identity_data, provider, provider_id, last_sign_in_at, created_at, updated_at)
     values ($1::uuid, $1::uuid, jsonb_build_object('sub', $3::text, 'email', $2::text), 'email', $2::text, now(), now(), now())
     on conflict do nothing`,
    [m.authId, m.email, m.authId],
  );
  const res = await fetch(`${testEnv().SUPABASE_URL}/auth/v1/token?grant_type=password`, {
    method: "POST",
    headers: { apikey: ANON_KEY, "content-type": "application/json" },
    body: JSON.stringify({ email: m.email, password }),
  });
  if (!res.ok) throw new Error(`password grant for test member failed: ${res.status} ${await res.text()}`);
  return ((await res.json()) as { access_token: string }).access_token;
}

/** Runs submit_opportunity as `authId` inside a gateway-style transaction. */
export async function submitAs(
  admin: pg.Pool,
  authId: string,
  args: { type?: string; title?: string; amount?: number | null; currency?: string | null; refs?: string[] } = {},
): Promise<string> {
  const client = await admin.connect();
  try {
    await client.query("begin");
    await client.query(
      `select set_config('role', 'authenticated', true),
              set_config('request.jwt.claims', $1, true),
              set_config('request.jwt.claim.sub', $2, true),
              set_config('app.gateway_request', 'on', true)`,
      [JSON.stringify({ sub: authId, role: "authenticated" }), authId],
    );
    const { rows } = await client.query<{ r: { tracker_id: string } }>(
      "select public.submit_opportunity($1, $2, $3, $4, null, $5::uuid[]) as r",
      [args.type ?? "B", args.title ?? "Worker test opportunity", args.amount ?? 2500, args.currency ?? "KES", args.refs ?? []],
    );
    await client.query("commit");
    return rows[0]!.r.tracker_id;
  } catch (err) {
    await client.query("rollback");
    throw err;
  } finally {
    client.release();
  }
}

/**
 * Worker tests claim from the shared local queue. Jobs left pending by other
 * test files (or local manual runs) are parked as dead so a test only ever
 * processes the jobs it created. Local stack only.
 */
export async function isolateOutbox(admin: pg.Pool): Promise<void> {
  await admin.query(
    `update public.outbox_job
        set status = 'dead', lease_id = null, locked_until = null, last_error = 'parked by gateway test isolation'
      where status in ('pending', 'running')`,
  );
}

/** Makes every pending job due now (skips backoff in tests). */
export async function makeJobsDue(admin: pg.Pool): Promise<void> {
  await admin.query("update public.outbox_job set run_after = now() - interval '1 second' where status = 'pending'");
}

/** Direct PostgREST read with the same token — the parity oracle. */
export async function postgrest(token: string, path: string, init: RequestInit = {}): Promise<unknown> {
  const env = testEnv();
  const res = await fetch(`${env.SUPABASE_URL}/rest/v1/${path}`, {
    ...init,
    headers: {
      apikey: ANON_KEY,
      authorization: `Bearer ${token}`,
      "content-type": "application/json",
      ...(init.headers ?? {}),
    },
  });
  if (!res.ok) throw new Error(`PostgREST ${path} → ${res.status} ${await res.text()}`);
  return res.json();
}

/** A syntactically valid, random KRA PIN (A + 9 digits + letter). */
export function randomKraPin(): string {
  const digits = Array.from({ length: 9 }, () => Math.floor(Math.random() * 10)).join("");
  return `A${digits}${String.fromCharCode(65 + Math.floor(Math.random() * 26))}`;
}

/**
 * Owner fixture (migration 20261118000000): a payout profile verified by the
 * seeded admin1 and an M-Pesa destination saved `changedHoursAgo` hours ago
 * (default past the 72 h freeze), so the member can request and be paid.
 * Pass `kyc: "pending"` or a recent `changedHoursAgo` to test the gates.
 */
export async function readyForPayout(
  admin: pg.Pool,
  memberId: string,
  opts: { kyc?: "pending" | "verified" | "rejected"; changedHoursAgo?: number; phone?: string } = {},
): Promise<{ kraPin: string; phone: string }> {
  const kraPin = randomKraPin();
  const phone = opts.phone ?? `2547${String(Math.floor(Math.random() * 1e8)).padStart(8, "0")}`;
  const kyc = opts.kyc ?? "verified";
  const decided = kyc !== "pending";
  await admin.query(
    `insert into public.member_payout_profile (member_id, legal_name, kra_pin, kyc_status, kyc_decided_by, kyc_decided_at)
     values ($1, 'Test Payee', $2, $3, $4, $5)`,
    [memberId, kraPin, kyc, decided ? "b1111111-1111-4111-b111-111111111111" : null, decided ? new Date() : null],
  );
  await admin.query(
    `insert into public.payout_destination (member_id, method, phone, changed_at)
     values ($1, 'mpesa', $2, now() - make_interval(hours => $3::int))`,
    [memberId, phone, opts.changedHoursAgo ?? 96],
  );
  return { kraPin, phone };
}
