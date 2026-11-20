import { createHash, generateKeyPairSync, randomUUID } from "node:crypto";
import { createServer, type IncomingHttpHeaders } from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type pg from "pg";
import {
  ANON_KEY,
  adminPool,
  createTestMember,
  isolateOutbox,
  loginTestMember,
  makeApp,
  testEnv,
  tokenFor,
  workerPool,
  type TestApp,
} from "./helpers.js";
import { parseSealPrivateKey, seal, unseal } from "../src/crypto/seal.js";
import {
  createMailpitTransport,
  createResendTransport,
  EmailError,
  parseFrom,
  type EmailMessage,
  type EmailTransport,
} from "../src/email/transport.js";
import { createCircuitBreaker, createErpnextClient, type CircuitBreaker } from "../src/integrations/erpnext/client.js";
import type { EmailContext } from "../src/jobs/invitation-email.js";
import { createLogger } from "../src/jobs/log.js";
import { createWorker } from "../src/jobs/runner.js";
import { loadWorkerEnv } from "../src/worker-env.js";

const MAILPIT = process.env["TEST_MAILPIT_URL"] ?? "http://127.0.0.1:54324";
const APP_BASE = "http://localhost:8080";

/** A valid join profile (consent_policy_version() in 20261120000000). */
const profile = (over: Record<string, unknown> = {}) => ({
  policy_version: "2026-11-20",
  full_name: "Test Joiner",
  accepted: { terms: true, privacy: true, reward_rules: true, acceptable_use: true, age_18: true, invitation_notice: true },
  marketing_email: false,
  ...over,
});

const keys = generateKeyPairSync("rsa", { modulusLength: 3072 });
const PUBLIC_DER = keys.publicKey.export({ type: "spki", format: "der" }).toString("base64");
const PRIVATE_PEM = keys.privateKey.export({ type: "pkcs8", format: "pem" }).toString();
const privateKey = parseSealPrivateKey(PRIVATE_PEM);

let t: TestApp; // sealing configured
let plain: TestApp; // INVITE_SEAL_PUBLIC_KEY unset
let admin: pg.Pool;
let wpool: pg.Pool;
const mailIds: string[] = [];

beforeAll(async () => {
  admin = adminPool();
  wpool = workerPool();
  t = await makeApp({ env: { INVITE_SEAL_PUBLIC_KEY: PUBLIC_DER } });
  plain = await makeApp({ env: { INVITE_SEAL_PUBLIC_KEY: "" } });
});
afterAll(async () => {
  if (mailIds.length > 0) {
    await fetch(`${MAILPIT}/api/v1/messages`, {
      method: "DELETE",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ IDs: mailIds }),
    });
  }
  await isolateOutbox(admin); // leave no sealed jobs behind for other files / a local worker
  await t.close();
  await plain.close();
  await wpool.end();
  await admin.end();
});

const sha = (s: string) => createHash("sha256").update(s, "utf8").digest("hex");
const invitee = () => `inv-${randomUUID().slice(0, 12)}@test.internal`;

async function call(app: TestApp, method: "GET" | "POST", url: string, token: string | null, payload?: unknown) {
  return app.app.inject({
    method,
    url,
    headers: {
      ...(token ? { authorization: `Bearer ${token}` } : {}),
      ...(payload === undefined ? {} : { "content-type": "application/json" }),
    },
    ...(payload === undefined ? {} : { payload: JSON.stringify(payload) }),
  });
}

/** A fresh active inviter with a real GoTrue token (own rate-limit identity per test). */
async function inviter(opts: { fullName?: string } = {}) {
  const m = await createTestMember(admin, opts.fullName ? { fullName: opts.fullName } : {});
  return { ...m, token: await loginTestMember(admin, m) };
}

interface Created {
  invitation_id: string;
  email: string;
  expires_at: string;
  token: string;
  email_delivery: string;
}

async function invite(app: TestApp, token: string, email = invitee(), extra: Record<string, unknown> = {}) {
  const res = await call(app, "POST", "/v1/invitations", token, { email, ...extra });
  expect(res.statusCode, res.body).toBe(201);
  return res.json().data as Created;
}

async function emailJob(invitationId: string) {
  const { rows } = await admin.query<{
    id: string;
    status: string;
    sealed_secret: string | null;
    expires_at: Date | null;
    max_attempts: number;
    attempts: number;
    last_error: string | null;
  }>(
    `select id, status, sealed_secret, expires_at, max_attempts, attempts, last_error from public.outbox_job
      where dedupe_key = $1 order by id desc`,
    [`invitation-email:${invitationId}`],
  );
  return rows;
}

describe("POST /v1/invitations", () => {
  it("creates the invitation and queues a sealed e-mail job in the same transaction (201)", async () => {
    const me = await inviter();
    const email = invitee();
    const data = await invite(t, me.token, `  ${email.toUpperCase()} `);
    expect(data).toMatchObject({ email, email_delivery: "queued" });
    expect(data.token).toMatch(/^[A-Za-z0-9_-]{43}$/);

    const { rows: inv } = await admin.query<{ token_hash: string; inviter_id: string; expires_at: Date }>(
      "select token_hash, inviter_id, expires_at from public.invitation where id = $1",
      [data.invitation_id],
    );
    expect(inv[0]).toMatchObject({ token_hash: sha(data.token), inviter_id: me.memberId });

    const jobs = await emailJob(data.invitation_id);
    expect(jobs).toHaveLength(1);
    expect(jobs[0]).toMatchObject({ status: "pending", max_attempts: 5 });
    expect(jobs[0]!.expires_at?.getTime()).toBe(inv[0]!.expires_at.getTime());
    // Ciphertext, not the token; only the worker's private key opens it.
    expect(jobs[0]!.sealed_secret).not.toContain(data.token);
    expect(unseal(privateKey, jobs[0]!.sealed_secret!)).toBe(data.token);
  });

  it("send_email:false creates the invitation only; without a seal key delivery is 'disabled'", async () => {
    const me = await inviter();
    const skipped = await invite(t, me.token, invitee(), { send_email: false });
    expect(skipped.email_delivery).toBe("skipped");
    expect(await emailJob(skipped.invitation_id)).toHaveLength(0);

    const disabled = await invite(plain, me.token);
    expect(disabled.email_delivery).toBe("disabled");
    expect(await emailJob(disabled.invitation_id)).toHaveLength(0);
  });

  it("validates the body (400 issue paths), refuses suspended (403) and anonymous (401) callers", async () => {
    const me = await inviter();
    const bad = await call(t, "POST", "/v1/invitations", me.token, { email: "not-an-email" });
    expect(bad.statusCode).toBe(400);
    expect(bad.json().error.issues[0].path).toBe("body.email");
    expect(JSON.stringify(bad.json())).not.toContain("not-an-email");
    expect((await call(t, "POST", "/v1/invitations", me.token, { email: invitee(), send_email: "yes" })).statusCode).toBe(400);

    const suspended = await createTestMember(admin, { status: "suspended" });
    const sTok = await loginTestMember(admin, suspended);
    const before = await admin.query("select count(*)::int as n from public.invitation where inviter_id = $1", [suspended.memberId]);
    expect((await call(t, "POST", "/v1/invitations", sTok, { email: invitee() })).statusCode).toBe(403);
    const after = await admin.query("select count(*)::int as n from public.invitation where inviter_id = $1", [suspended.memberId]);
    expect(after.rows[0].n).toBe(before.rows[0].n);

    expect((await call(t, "POST", "/v1/invitations", null, { email: invitee() })).statusCode).toBe(401);
  });

  it("declares the invitations bucket (10/min per inviter, fail closed)", async () => {
    const doc = (await call(t, "GET", "/v1/openapi.json", null)).json() as {
      paths: Record<string, Record<string, { "x-access": string; "x-rate-limit-buckets": string[] }>>;
    };
    expect(doc.paths["/v1/invitations"]?.["post"]).toMatchObject({ "x-access": "active", "x-rate-limit-buckets": ["user", "invitations"] });
    expect(doc.paths["/v1/invitations/{id}/email"]?.["post"]?.["x-rate-limit-buckets"]).toEqual(["user", "invitations"]);
    expect(doc.paths["/v1/invitations"]?.["get"]?.["x-access"]).toBe("user");
    for (const p of ["/v1/join/validate", "/v1/join/redeem"]) {
      expect(doc.paths[p]?.["post"]).toMatchObject({ "x-access": "public", "x-rate-limit-buckets": ["public"] });
    }
  });
});

describe("POST /v1/invitations/:id/email", () => {
  it("requires the token; unknown, foreign and wrong-token requests all answer 404", async () => {
    const me = await inviter();
    const other = await inviter();
    const data = await invite(t, me.token, invitee(), { send_email: false });
    const url = `/v1/invitations/${data.invitation_id}/email`;

    const wrong = await call(t, "POST", url, me.token, { token: "x".repeat(43) });
    const foreign = await call(t, "POST", url, other.token, { token: data.token });
    const unknown = await call(t, "POST", `/v1/invitations/${randomUUID()}/email`, me.token, { token: data.token });
    for (const r of [wrong, foreign, unknown]) {
      expect(r.statusCode).toBe(404);
      expect(r.json().error.code).toBe("not_found");
    }
    expect(await emailJob(data.invitation_id)).toHaveLength(0);

    const ok = await call(t, "POST", url, me.token, { token: data.token });
    expect(ok.statusCode).toBe(202);
    expect(ok.json().data).toEqual({ invitation_id: data.invitation_id, email_delivery: "queued" });
    const again = await call(t, "POST", url, me.token, { token: data.token });
    expect(again.json().data.email_delivery).toBe("already_queued");
    expect(await emailJob(data.invitation_id)).toHaveLength(1);

    expect((await call(t, "POST", "/v1/invitations/nope/email", me.token, { token: data.token })).json().error.issues[0].path).toBe(
      "params.id",
    );
    const off = await call(plain, "POST", url, me.token, { token: data.token });
    expect(off.statusCode).toBe(503);
    expect(off.json().error.code).toBe("email_disabled");
  });

  it("PostgREST cannot queue e-mail (gateway marker) nor read the ciphertext column", async () => {
    const me = await inviter();
    const data = await invite(t, me.token, invitee(), { send_email: false });
    const rest = `${testEnv().SUPABASE_URL}/rest/v1`;
    const headers = { apikey: ANON_KEY, authorization: `Bearer ${me.token}`, "content-type": "application/json" };
    const rpc = await fetch(`${rest}/rpc/queue_invitation_email`, {
      method: "POST",
      headers,
      body: JSON.stringify({ p_invitation_id: data.invitation_id, p_token_hash: sha(data.token), p_sealed: "A".repeat(64) }),
    });
    expect(rpc.status).toBe(403);
    expect(((await rpc.json()) as { code: string }).code).toBe("42501");
    expect(await emailJob(data.invitation_id)).toHaveLength(0);

    const adminTok = await tokenFor("admin1");
    const col = await fetch(`${rest}/outbox_job?select=sealed_secret&limit=1`, { headers: { ...headers, authorization: `Bearer ${adminTok}` } });
    expect(col.status).toBe(403);
    await col.body?.cancel();
    const ok = await fetch(`${rest}/outbox_job?select=id,status&limit=1`, { headers: { ...headers, authorization: `Bearer ${adminTok}` } });
    expect(ok.status).toBe(200);
    await ok.body?.cancel();
  });
});

describe("GET /v1/invitations", () => {
  it("returns only the caller's invitations, newest first, without token_hash (PostgREST parity)", async () => {
    const me = await inviter();
    const other = await inviter();
    const a = await invite(t, me.token, invitee(), { send_email: false });
    const b = await invite(t, me.token, invitee(), { send_email: false });
    await invite(t, other.token, invitee(), { send_email: false });

    const res = await call(t, "GET", "/v1/invitations?limit=10", me.token);
    expect(res.statusCode).toBe(200);
    const rows = res.json().data.invitations as Array<Record<string, unknown>>;
    expect(rows.map((r) => r["id"])).toEqual([b.invitation_id, a.invitation_id]);
    expect(Object.keys(rows[0]!).sort()).toEqual(["created_at", "email", "expires_at", "id", "redeemed_at", "status"]);

    const pr = await fetch(
      `${testEnv().SUPABASE_URL}/rest/v1/invitation?select=id,email,status,created_at,expires_at,redeemed_at&inviter_id=eq.${me.memberId}&order=created_at.desc,id.asc`,
      { headers: { apikey: ANON_KEY, authorization: `Bearer ${me.token}` } },
    );
    const prRows = (await pr.json()) as Array<Record<string, unknown>>;
    expect(rows.map((r) => [r["id"], r["status"], r["email"]])).toEqual(prRows.map((r) => [r["id"], r["status"], r["email"]]));
    expect(rows.map((r) => Date.parse(String(r["created_at"])))).toEqual(prRows.map((r) => Date.parse(String(r["created_at"]))));
  });

  it("admins also get only their own (the admin SELECT policy would return everyone's)", async () => {
    const other = await inviter();
    await invite(t, other.token, invitee(), { send_email: false }); // at least one foreign row exists
    const res = await call(t, "GET", "/v1/invitations?limit=200", await tokenFor("admin1"));
    expect(res.statusCode).toBe(200);
    const ids = (res.json().data.invitations as Array<{ id: string }>).map((r) => r.id);
    const { rows } = await admin.query<{ id: string }>(
      `select i.id from public.invitation i join public.member m on m.id = i.inviter_id
        where m.auth_id = 'a1111111-1111-4111-a111-111111111111' order by i.created_at desc, i.id limit 200`,
    );
    expect(ids).toEqual(rows.map((r) => r.id));
  });
});

describe("POST /v1/join/*", () => {
  // Separate app: the public bucket is 20/min per IP and every inject comes from 127.0.0.1.
  let j: TestApp;
  beforeAll(async () => {
    j = await makeApp({ env: { INVITE_SEAL_PUBLIC_KEY: PUBLIC_DER } });
  });
  afterAll(async () => {
    await j.close();
  });

  it("validate: shows the bound e-mail for a live token; anything else is one uniform 422", async () => {
    const me = await inviter();
    const data = await invite(t, me.token, invitee(), { send_email: false });
    const ok = await call(j, "POST", "/v1/join/validate", null, { token: data.token });
    expect(ok.statusCode).toBe(200);
    expect(ok.json().data).toMatchObject({ valid: true, email: data.email });

    for (const token of ["x".repeat(43), "short"]) {
      const r = await call(j, "POST", "/v1/join/validate", null, { token });
      expect(r.statusCode).toBe(422);
      expect(r.json().error.message).toBe("Invalid or expired invitation");
    }
    expect((await call(j, "POST", "/v1/join/validate", null, {})).statusCode).toBe(400);
  });

  it("redeem (new e-mail): creates the account, narrows the response, single-use", async () => {
    const me = await inviter();
    const data = await invite(t, me.token, invitee(), { send_email: false });

    const short = await call(j, "POST", "/v1/join/redeem", null, { token: data.token, password: "x".repeat(5), profile: profile() });
    expect(short.statusCode).toBe(422);
    expect(short.json().error).toMatchObject({ code: "weak_password", message: "Use at least 12 characters." });
    const common = await call(j, "POST", "/v1/join/redeem", null, { token: data.token, password: "Password1234", profile: profile() });
    expect(common.json().error.code).toBe("weak_password");
    const tooLong = await call(j, "POST", "/v1/join/redeem", null, { token: data.token, password: "é".repeat(37), profile: profile() });
    expect(tooLong.statusCode).toBe(400);
    expect(tooLong.json().error.issues[0].path).toBe("body.password");
    expect((await call(j, "POST", "/v1/join/redeem", null, { token: data.token, password: `Pw-${randomUUID()}` })).statusCode).toBe(400);
    const noPw = await call(j, "POST", "/v1/join/redeem", null, { token: data.token, profile: profile() });
    expect(noPw.statusCode).toBe(422);
    expect(noPw.json().error.message).toBe("Password must be at least 12 characters");
    for (const bad of [
      profile({ accepted: { ...profile().accepted, invitation_notice: false } }),
      profile({ accepted: { ...profile().accepted, age_18: false } }),
    ]) {
      const r = await call(j, "POST", "/v1/join/redeem", null, { token: data.token, password: `Pw-${randomUUID()}`, profile: bad });
      expect(r.statusCode).toBe(422);
      expect(r.json().error.message).toBe("Accept every required policy (marked *) to continue");
    }
    const stale = await call(j, "POST", "/v1/join/redeem", null, {
      token: data.token, password: `Pw-${randomUUID()}`, profile: profile({ policy_version: "2026-01-01" }),
    });
    expect(stale.json().error.message).toMatch(/^The policies changed/);
    const noName = await call(j, "POST", "/v1/join/redeem", null, { token: data.token, password: `Pw-${randomUUID()}`, profile: profile({ full_name: " " }) });
    expect(noName.json().error.message).toBe("Enter your full name (2 to 140 characters)");

    const res = await call(j, "POST", "/v1/join/redeem", null, {
      token: data.token, password: `Pw-${randomUUID()}`, profile: profile({ full_name: "  Test   Joiner ", marketing_email: true }),
    });
    expect(res.statusCode, res.body).toBe(200);
    const out = res.json().data as Record<string, unknown>;
    expect(Object.keys(out).sort()).toEqual(["email", "joined_via_invitation_id", "member_id", "success"]);
    expect(out).toMatchObject({ success: true, email: data.email, joined_via_invitation_id: data.invitation_id });
    const { rows } = await admin.query<{ status: string; full_name: string; joined_via: string }>(
      "select status, metadata->>'full_name' as full_name, metadata->>'joined_via' as joined_via from public.member where id = $1",
      [out["member_id"]],
    );
    expect(rows[0]).toEqual({ status: "pending", full_name: "Test Joiner", joined_via: "invitation" });
    const consents = await admin.query<{ policy: string; accepted: boolean; source: string; version: string }>(
      "select policy, accepted, source, version from public.member_consent where member_id = $1 order by policy",
      [out["member_id"]],
    );
    expect(consents.rows.map((c) => `${c.policy}:${c.accepted}`)).toEqual([
      "acceptable_use:true", "age_18:true", "invitation_notice:true", "marketing_email:true",
      "privacy:true", "reward_rules:true", "terms:true",
    ]);
    expect(consents.rows.every((c) => c.source === "invitation" && c.version === "2026-11-20")).toBe(true);
    // Consent records are immutable, even for the owner.
    await expect(admin.query("update public.member_consent set accepted = false where member_id = $1", [out["member_id"]]))
      .rejects.toMatchObject({ code: "23001" });

    const again = await call(j, "POST", "/v1/join/redeem", null, { token: data.token, password: `Pw-${randomUUID()}`, profile: profile() });
    expect(again.statusCode).toBe(422);
    expect((await call(j, "POST", "/v1/join/validate", null, { token: data.token })).statusCode).toBe(422);
  });

  it("redeem (existing account): needs that account's own token; credentials never change", async () => {
    const me = await inviter();
    // An auth account without a member row (signed up, never joined).
    const authId = randomUUID();
    const email = invitee();
    await admin.query("insert into auth.users (id, email) values ($1, $2)", [authId, email]);
    const ownToken = await loginTestMember(admin, { authId, email });
    const hash = async () =>
      (await admin.query<{ h: string }>("select encrypted_password as h from auth.users where id = $1", [authId])).rows[0]!.h;
    const before = await hash();
    const data = await invite(t, me.token, email, { send_email: false });

    const anon = await call(j, "POST", "/v1/join/redeem", null, { token: data.token, password: `Attacker-${randomUUID()}`, profile: profile() });
    expect(anon.statusCode).toBe(403);
    const stranger = await call(j, "POST", "/v1/join/redeem", me.token, { token: data.token, profile: profile() });
    expect(stranger.statusCode).toBe(403);
    const forged = await call(j, "POST", "/v1/join/redeem", `${ownToken.slice(0, -4)}AAAA`, { token: data.token, profile: profile() });
    expect(forged.statusCode).toBe(401);
    expect(await hash()).toBe(before);

    const ok = await call(j, "POST", "/v1/join/redeem", ownToken, { token: data.token, profile: profile() });
    expect(ok.statusCode, ok.body).toBe(200);
    expect(await hash()).toBe(before);
    const { rows } = await admin.query<{ auth_id: string }>("select auth_id from public.member where id = $1", [
      ok.json().data.member_id,
    ]);
    expect(rows[0]?.auth_id).toBe(authId);
  });
});

describe("worker: email.invitation", () => {
  beforeEach(async () => {
    await isolateOutbox(admin);
  });

  function emailCtx(transport: EmailTransport, sealKey = privateKey): EmailContext {
    return { transport, sealKey, appBaseUrl: APP_BASE };
  }
  function worker(email: EmailContext | undefined, breaker?: CircuitBreaker) {
    return createWorker(
      {
        pool: wpool,
        log: createLogger("silent"),
        writebackDisabled: true,
        // Never contacted by e-mail jobs; an unroutable URL proves it.
        erp: createErpnextClient(
          { baseUrl: "http://127.0.0.1:9", apiKey: "k", apiSecret: "s", timeoutMs: 500, maxRetries: 0 },
          breaker ?? createCircuitBreaker(5, 60_000),
        ),
        email,
      },
      { batch: 10, leaseSec: 60 },
    );
  }
  const mailpit = () => createMailpitTransport(MAILPIT, parseFrom("Network Tree Tests <invitations@networktree.local>"));

  async function mailFor(to: string) {
    const res = await fetch(`${MAILPIT}/api/v1/search?query=${encodeURIComponent(`to:"${to}"`)}`);
    const found = (await res.json()) as { messages: Array<{ ID: string }> };
    mailIds.push(...found.messages.map((m) => m.ID));
    return found.messages;
  }

  it("delivers through Mailpit with a working join link, then wipes the ciphertext", async () => {
    const me = await inviter({ fullName: "Wanjiru <b>Test</b>" });
    const data = await invite(t, me.token);
    const r = await worker(emailCtx(mailpit())).tick();
    expect(r).toMatchObject({ claimed: 1, done: 1, dead: 0 });

    const [job] = await emailJob(data.invitation_id);
    expect(job).toMatchObject({ status: "done", sealed_secret: null });

    const msgs = await mailFor(data.email);
    expect(msgs).toHaveLength(1);
    const msg = (await (await fetch(`${MAILPIT}/api/v1/message/${msgs[0]!.ID}`)).json()) as {
      Subject: string;
      Text: string;
      HTML: string;
      From: { Address: string };
    };
    expect(msg.Subject).toBe("You're invited to the Network Tree");
    expect(msg.From.Address).toBe("invitations@networktree.local");
    const link = `${APP_BASE}/join?token=${encodeURIComponent(data.token)}`;
    expect(msg.Text).toContain(link);
    expect(msg.HTML).toContain(link);
    expect(msg.HTML).toContain("Wanjiru &lt;b&gt;Test&lt;/b&gt;"); // inviter name escaped
    expect(msg.HTML).not.toContain("<b>Test</b>");

    // The mailed token is the live one.
    const v = await call(t, "POST", "/v1/join/validate", null, { token: data.token });
    expect(v.statusCode).toBe(200);
  });

  it("claims e-mail jobs only with a transport, and keeps sending while the ERPNext circuit is open", async () => {
    const me = await inviter();
    const data = await invite(t, me.token);
    expect(await worker(undefined).tick()).toMatchObject({ claimed: 0 });
    expect((await emailJob(data.invitation_id))[0]?.status).toBe("pending");

    const sent: EmailMessage[] = [];
    const stub: EmailTransport = { name: "mailpit", send: async (m) => (sent.push(m), { id: "stub" }) };
    const open = createCircuitBreaker(1, 60_000);
    open.failure();
    const r = await worker(emailCtx(stub), open).tick();
    expect(r).toMatchObject({ claimed: 1, done: 1, skipped: "circuit_open" });
    expect(sent).toHaveLength(1);
    expect(sent[0]).toMatchObject({ to: data.email, idempotencyKey: `invitation:${data.invitation_id}` });
  });

  it("dead-letters without sending: wrong key pair, redeemed invitation, suspended inviter", async () => {
    const sent: EmailMessage[] = [];
    const stub: EmailTransport = { name: "mailpit", send: async (m) => (sent.push(m), { id: "stub" }) };

    const me = await inviter();
    const a = await invite(t, me.token);
    const otherKey = parseSealPrivateKey(
      generateKeyPairSync("rsa", { modulusLength: 3072 }).privateKey.export({ type: "pkcs8", format: "pem" }).toString(),
    );
    expect(await worker(emailCtx(stub, otherKey)).tick()).toMatchObject({ dead: 1 });
    expect((await emailJob(a.invitation_id))[0]).toMatchObject({ status: "dead", sealed_secret: null });
    expect((await emailJob(a.invitation_id))[0]?.last_error).toMatch(/seal key mismatch/);

    const b = await invite(t, me.token);
    expect((await call(t, "POST", "/v1/join/redeem", null, { token: b.token, password: `Pw-${randomUUID()}`, profile: profile() })).statusCode).toBe(200);
    expect(await worker(emailCtx(stub)).tick()).toMatchObject({ dead: 1 });
    expect((await emailJob(b.invitation_id))[0]?.last_error).toBe("invitation redeemed");

    const c = await invite(t, me.token);
    await admin.query("update public.member set status = 'suspended' where id = $1", [me.memberId]);
    expect(await worker(emailCtx(stub)).tick()).toMatchObject({ dead: 1 });
    expect((await emailJob(c.invitation_id))[0]?.last_error).toBe("inviter not active");
    await admin.query("update public.member set status = 'active' where id = $1", [me.memberId]);

    // A row rewritten with a valid seal of ANOTHER token: the hash check refuses to mail it.
    const d = await invite(t, me.token);
    await admin.query("update public.outbox_job set sealed_secret = $2 where dedupe_key = $1 and status = 'pending'", [
      `invitation-email:${d.invitation_id}`,
      seal(keys.publicKey, "y".repeat(43)),
    ]);
    expect(await worker(emailCtx(stub)).tick()).toMatchObject({ dead: 1 });
    expect((await emailJob(d.invitation_id))[0]?.last_error).toBe("sealed secret does not match the invitation");
    expect(sent).toHaveLength(0);
  });

  it("transport 5xx/network → retried with backoff; 4xx → dead; never logs the body", async () => {
    const me = await inviter();
    const a = await invite(t, me.token);
    const failing = (status: number | null): EmailTransport => ({
      name: "resend",
      send: async () => {
        throw new EmailError("resend", status, status !== null && status >= 400 && status < 500 && status !== 429);
      },
    });
    expect(await worker(emailCtx(failing(503))).tick()).toMatchObject({ retried: 1 });
    const [j1] = await emailJob(a.invitation_id);
    expect(j1).toMatchObject({ status: "pending", attempts: 1, last_error: "resend HTTP 503" });
    expect(j1!.sealed_secret).not.toBeNull(); // still needed for the retry

    await admin.query("update public.outbox_job set run_after = now() where id = $1", [j1!.id]);
    expect(await worker(emailCtx(failing(422))).tick()).toMatchObject({ dead: 1 });
    expect((await emailJob(a.invitation_id))[0]).toMatchObject({ status: "dead", sealed_secret: null, last_error: "resend HTTP 422" });
  });
});

describe("email transports", () => {
  it("Resend: bearer key, idempotency key, from/to/subject; errors carry the status only", async () => {
    const seen: Array<{ headers: IncomingHttpHeaders; body: string }> = [];
    let status = 200;
    const server = createServer((req, res) => {
      let body = "";
      req.on("data", (c: Buffer) => (body += c.toString()));
      req.on("end", () => {
        seen.push({ headers: req.headers, body });
        res.writeHead(status, { "content-type": "application/json" });
        res.end(status === 200 ? '{"id":"re_123"}' : '{"message":"recipient leak@example.com rejected"}');
      });
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/emails`;
    try {
      const tr = createResendTransport("re_test_key", parseFrom("Network Tree <invites@example.org>"), 2000, url);
      const msg = { to: "x@example.org", subject: "S", html: "<p>h</p>", text: "t", idempotencyKey: "invitation:abc" };
      expect(await tr.send(msg)).toEqual({ id: "re_123" });
      expect(seen[0]!.headers["authorization"]).toBe("Bearer re_test_key");
      expect(seen[0]!.headers["idempotency-key"]).toBe("invitation:abc");
      expect(JSON.parse(seen[0]!.body)).toEqual({
        from: "Network Tree <invites@example.org>",
        to: ["x@example.org"],
        subject: "S",
        html: "<p>h</p>",
        text: "t",
      });
      status = 422;
      const err = await tr.send(msg).catch((e: unknown) => e);
      expect(err).toBeInstanceOf(EmailError);
      expect((err as EmailError).permanent).toBe(true);
      expect((err as EmailError).message).toBe("resend HTTP 422");
      status = 429;
      expect(((await tr.send(msg).catch((e: unknown) => e)) as EmailError).permanent).toBe(false);
    } finally {
      server.close();
    }
  });

  it("parseFrom accepts `Name <addr>` and bare addresses", () => {
    expect(parseFrom("Network Tree <a@b.co>")).toEqual({ email: "a@b.co", name: "Network Tree" });
    expect(parseFrom('"Quoted Name" <a@b.co>')).toEqual({ email: "a@b.co", name: "Quoted Name" });
    expect(parseFrom(" a@b.co ")).toEqual({ email: "a@b.co" });
  });
});

describe("seal-key and e-mail configuration", () => {
  const weak = generateKeyPairSync("rsa", { modulusLength: 2048 });
  const weakPub = weak.publicKey.export({ type: "spki", format: "der" }).toString("base64");
  const weakPriv = weak.privateKey.export({ type: "pkcs8", format: "pem" }).toString();

  it("gateway: refuses < 3072-bit and unparseable public keys; empty = unset; parses PEM and DER", () => {
    expect(() => testEnv({ INVITE_SEAL_PUBLIC_KEY: weakPub })).toThrow(/INVITE_SEAL_PUBLIC_KEY: must be/);
    expect(() => testEnv({ INVITE_SEAL_PUBLIC_KEY: "garbage" })).toThrow(/INVITE_SEAL_PUBLIC_KEY: could not be parsed/);
    expect(() => testEnv({ INVITE_SEAL_PUBLIC_KEY: PRIVATE_PEM })).toThrow(/INVITE_SEAL_PUBLIC_KEY: must be a public key/); // private half refused
    const derPriv = keys.privateKey.export({ type: "pkcs8", format: "der" }).toString("base64");
    expect(() => testEnv({ INVITE_SEAL_PUBLIC_KEY: derPriv })).toThrow(/INVITE_SEAL_PUBLIC_KEY/);
    expect(testEnv({ INVITE_SEAL_PUBLIC_KEY: "" }).inviteSealKey).toBeNull();
    expect(testEnv({ INVITE_SEAL_PUBLIC_KEY: PUBLIC_DER }).inviteSealKey?.asymmetricKeyType).toBe("rsa");
    const pem = keys.publicKey.export({ type: "spki", format: "pem" }).toString();
    expect(testEnv({ INVITE_SEAL_PUBLIC_KEY: pem }).inviteSealKey?.asymmetricKeyType).toBe("rsa");
  });

  it("worker: transport needs key + APP_BASE_URL; mailpit refused in production; resend needs a key", () => {
    const base = {
      DATABASE_URL_WORKER: "postgres://crm_worker:x@127.0.0.1:54322/postgres",
      ERPNEXT_URL: "https://erp.example.com",
      ERPNEXT_API_KEY: "k",
      ERPNEXT_API_SECRET: "s",
    };
    const mail = { ...base, EMAIL_TRANSPORT: "mailpit", APP_BASE_URL: APP_BASE, INVITE_SEAL_PRIVATE_KEY: PRIVATE_PEM };
    expect(loadWorkerEnv(base).inviteSealKey).toBeNull();
    expect(loadWorkerEnv(mail).inviteSealKey?.type).toBe("private");
    // Both DER encodings: PKCS#8 and the PKCS#1 that `openssl pkey -outform DER` (OpenSSL 3.x) writes.
    for (const type of ["pkcs8", "pkcs1"] as const) {
      const b64 = keys.privateKey.export({ type, format: "der" }).toString("base64");
      const k = loadWorkerEnv({ ...mail, INVITE_SEAL_PRIVATE_KEY: b64 }).inviteSealKey!;
      expect(unseal(k, seal(keys.publicKey, "round-trip"))).toBe("round-trip");
    }
    expect(() => loadWorkerEnv({ ...mail, INVITE_SEAL_PRIVATE_KEY: "" })).toThrow(/INVITE_SEAL_PRIVATE_KEY: required/);
    expect(() => loadWorkerEnv({ ...mail, APP_BASE_URL: "" })).toThrow(/APP_BASE_URL/);
    expect(() => loadWorkerEnv({ ...mail, INVITE_SEAL_PRIVATE_KEY: weakPriv })).toThrow(/INVITE_SEAL_PRIVATE_KEY: must be/);
    expect(() => loadWorkerEnv({ ...mail, INVITE_SEAL_PRIVATE_KEY: "garbage" })).toThrow(/INVITE_SEAL_PRIVATE_KEY: not a valid/);
    expect(() => loadWorkerEnv({ ...mail, NODE_ENV: "production", APP_BASE_URL: "https://app.example.org" })).toThrow(
      /mailpit is a local catcher/,
    );
    expect(() => loadWorkerEnv({ ...mail, NODE_ENV: "production", EMAIL_TRANSPORT: "resend", RESEND_API_KEY: "re_x" })).toThrow(
      /APP_BASE_URL: must use https/,
    );
    expect(() => loadWorkerEnv({ ...mail, EMAIL_TRANSPORT: "resend" })).toThrow(/RESEND_API_KEY: required/);
    // Errors never echo key material.
    const msg = (() => {
      try {
        loadWorkerEnv({ ...mail, INVITE_SEAL_PRIVATE_KEY: weakPriv });
        return "";
      } catch (e) {
        return (e as Error).message;
      }
    })();
    expect(msg).not.toContain("PRIVATE KEY");
  });
});
