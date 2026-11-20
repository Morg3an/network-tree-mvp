import { randomBytes, randomUUID } from "node:crypto";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type pg from "pg";
import {
  adminPool,
  createTestMember,
  isolateOutbox,
  loginTestMember,
  makeApp,
  makeJobsDue,
  readyForPayout,
  workerPool,
  type TestApp,
} from "./helpers.js";
import { startFakeIntasend, type FakeIntasend } from "./fake-intasend.js";
import { createCircuitBreaker, createErpnextClient } from "../src/integrations/erpnext/client.js";
import { createIntasendClient } from "../src/integrations/intasend/client.js";
import { createLogger } from "../src/jobs/log.js";
import { createWorker } from "../src/jobs/runner.js";

/**
 * Payouts stage 2 (migration 20261119000000): an admin sends an approved
 * request through IntaSend, the worker sends it once and polls it, and a
 * success with a matching account name settles the request (IS-<transaction
 * id> + tax record). Everything else waits for an admin's resolution.
 *
 * IntaSend is the in-process fake (test/fake-intasend.ts), reached through the
 * real client, so request shapes and response parsing are exercised too.
 */
const SEED_ADMIN1_MEMBER = "b1111111-1111-4111-b111-111111111111";
const CHALLENGE = randomBytes(32).toString("hex");
const tid = () => `TX${randomUUID().replace(/-/g, "").slice(0, 10).toUpperCase()}`;

let t: TestApp;
let off: TestApp;
let admin: pg.Pool;
let wpool: pg.Pool;
let fake: FakeIntasend;
type Who = { memberId: string; authId: string; email: string; token: string };
let A1: Who;
let A2: Who;
const freshAdmins: string[] = [];
const members: string[] = [];

async function fresh(): Promise<Who> {
  const created = await createTestMember(admin);
  members.push(created.memberId);
  return { ...created, token: await loginTestMember(admin, created) };
}

async function payee(opts: { bank?: boolean } = {}): Promise<Who> {
  const m = await fresh();
  await readyForPayout(admin, m.memberId);
  if (opts.bank) {
    await admin.query(
      `update public.payout_destination
          set method = 'bank', phone = null, bank_name = 'Equity Bank', account_number = '0123456789', account_name = 'Test Payee'
        where member_id = $1`,
      [m.memberId],
    );
  }
  return m;
}

async function fund(memberId: string, amount: number): Promise<void> {
  const actor = await createTestMember(admin);
  await admin.query("insert into public.backing (backer_id, backed_id) values ($1, $2)", [memberId, actor.memberId]);
  const { rows } = await admin.query<{ id: string }>(
    `insert into public.value_event (actor_id, amount, currency, status, approver_1_id, approver_2_id, metadata)
     values ($1, $2, 'KES', 'confirmed', 'b1111111-1111-4111-b111-111111111111', 'b2222222-2222-4222-b222-222222222222',
             jsonb_build_object('erpnext_deal_id', $3::text, 'description', 'dispatch test'))
     returning id`,
    [actor.memberId, amount, `DISPATCH-TEST-${randomUUID()}`],
  );
  await admin.query(
    "insert into public.reward_share (value_event_id, recipient_id, level, amount, status) values ($1, $2, 1, $3, 'payable')",
    [rows[0]!.id, memberId, amount],
  );
}

async function makeAdmin(who: Who): Promise<void> {
  await admin.query("insert into public.member_role (member_id, role, granted_by) values ($1, 'admin', $2)", [
    who.memberId,
    SEED_ADMIN1_MEMBER,
  ]);
  freshAdmins.push(who.memberId);
}

const call = (app: TestApp, method: "GET" | "POST", url: string, token?: string, payload?: unknown) =>
  app.app.inject({
    method,
    url,
    headers: token ? { authorization: `Bearer ${token}` } : {},
    ...(payload === undefined ? {} : { payload: payload as Record<string, unknown> }),
  });

/** A funded payee's request, approved by A2 (→ processing). */
async function approved(who: Who, amount = 1000): Promise<string> {
  await fund(who.memberId, amount);
  const res = await t.app.inject({
    method: "POST",
    url: "/v1/redemptions",
    headers: { authorization: `Bearer ${who.token}`, "idempotency-key": randomUUID() },
    payload: { request_amount: amount },
  });
  expect(res.statusCode, res.body).toBe(201);
  const id = res.json().data.request_id as string;
  const ok = await call(t, "POST", `/v1/redemptions/${id}/decision`, A2.token, { status: "processing" });
  expect(ok.statusCode, ok.body).toBe(200);
  return id;
}

const dispatch = (token: string, id: string, body: Record<string, unknown> = {}) =>
  call(t, "POST", `/v1/redemptions/${id}/dispatch`, token, body);

const resolve = (token: string, attemptId: string, body: Record<string, unknown>) =>
  call(t, "POST", `/v1/payout-attempts/${attemptId}/resolution`, token, body);

const nudge = (trackingId: string, challenge = CHALLENGE, topic = "send_money_event") =>
  call(t, "POST", "/v1/webhooks/intasend", undefined, { challenge, topic, tracking_id: trackingId, invoice_id: "x" });

async function dispatched(who: Who, body: Record<string, unknown> = {}): Promise<{ requestId: string; attemptId: string }> {
  const requestId = await approved(who, body["bank_code"] ? 1000 : 500);
  const res = await dispatch(A1.token, requestId, body);
  expect(res.statusCode, res.body).toBe(202);
  return { requestId, attemptId: res.json().data.attempt_id as string };
}

async function attempt(id: string): Promise<Record<string, any>> {
  const { rows } = await admin.query("select * from public.payout_attempt where id = $1", [id]);
  return rows[0]!;
}

async function request(id: string): Promise<{ status: string; payment_reference: string | null }> {
  const { rows } = await admin.query("select status, payment_reference from public.redemption_request where id = $1", [id]);
  return rows[0]!;
}

function worker() {
  return createWorker(
    {
      pool: wpool,
      log: createLogger("silent"),
      writebackDisabled: true,
      erp: createErpnextClient(
        { baseUrl: "http://127.0.0.1:9", apiKey: "k", apiSecret: "s", timeoutMs: 500, maxRetries: 0 },
        createCircuitBreaker(5, 60_000),
      ),
      payout: {
        client: createIntasendClient({ baseUrl: fake.url, secretKey: fake.secretKey, timeoutMs: 3000, maxRetries: 0 }),
      },
    },
    { batch: 10, leaseSec: 60 },
  );
}

/** Runs the queued dispatch job; returns the attempt's tracking id. */
async function send(attemptId: string): Promise<string> {
  expect(await worker().tick()).toMatchObject({ claimed: 1, done: 1 });
  const a = await attempt(attemptId);
  expect(a["status"]).toBe("sent");
  return a["tracking_id"] as string;
}

/** Webhook nudge, then the status query it queued. */
async function check(trackingId: string): Promise<void> {
  const res = await nudge(trackingId);
  expect(res.json(), res.body).toEqual({ data: { status: "queued" } });
  expect(await worker().tick()).toMatchObject({ claimed: 1, done: 1 });
}

const settleRule = async (key: string, value: unknown) => {
  await admin.query("update public.rule_config set is_active = false where key = $1 and is_active", [key]);
  await admin.query("insert into public.rule_config (key, value, is_active) values ($1, $2::jsonb, true)", [
    key,
    JSON.stringify(value),
  ]);
};

beforeAll(async () => {
  fake = await startFakeIntasend();
  const permissive = { hit: async () => ({ allowed: true, limit: 1000, remaining: 1000, resetSec: 60 }) };
  t = await makeApp({
    limiter: permissive,
    env: { PAYOUT_DISPATCH: "intasend", INTASEND_BASE_URL: fake.url, INTASEND_WEBHOOK_CHALLENGE: CHALLENGE },
  });
  off = await makeApp({ limiter: permissive, env: { PAYOUT_DISPATCH: "disabled", INTASEND_WEBHOOK_CHALLENGE: "" } });
  admin = adminPool();
  wpool = workerPool();
  A1 = await payee();
  A2 = await payee();
  await makeAdmin(A1);
  await makeAdmin(A2);
});
beforeEach(async () => {
  await isolateOutbox(admin);
  fake.wallet.balance = 1_000_000;
  fake.wallet.canDisburse = true;
  fake.validatedName = null;
  fake.initiateMode = "ok";
});
afterAll(async () => {
  if (freshAdmins.length > 0) {
    await admin.query(
      "update public.member_role set revoked_at = now(), revoked_by = $2 where member_id = any($1::uuid[]) and revoked_at is null",
      [freshAdmins, SEED_ADMIN1_MEMBER],
    );
  }
  // Close this file's open attempts: a local worker with a real sandbox key
  // must never poll IntaSend for the fake's tracking ids.
  await admin.query(
    `update public.payout_attempt a
        set status = 'failed', failure_reason = 'test cleanup',
            resolved_by = case when a.status = 'unknown' then $2::uuid end,
            resolved_at = case when a.status = 'unknown' then now() end,
            resolution_note = case when a.status = 'unknown' then 'test cleanup' end
       from public.redemption_request r
      where r.id = a.request_id and r.member_id = any($1::uuid[]) and a.status in ('queued', 'sending', 'sent', 'unknown')`,
    [members, SEED_ADMIN1_MEMBER],
  );
  await isolateOutbox(admin); // and never leave a payout job behind
  await wpool.end();
  await admin.end();
  await off.close();
  await t.close();
  await fake.close();
});

describe("POST /v1/redemptions/:id/dispatch", () => {
  it("queues one M-Pesa attempt and its job; a second dispatch is refused while it is live", async () => {
    const m = await payee();
    const id = await approved(m, 500);
    const res = await dispatch(A1.token, id);
    expect(res.statusCode, res.body).toBe(202);
    const d = res.json().data;
    expect(d).toMatchObject({ success: true, request_id: id, attempt_no: 1, status: "queued", channel: "MPESA-B2C", amount: 500, currency: "KES", dispatched_by: A1.memberId });
    expect(d.destination_hint).toMatch(/\*{2,}/);
    const a = await attempt(d.attempt_id);
    expect(a).toMatchObject({ idempotency_key: `nt-${id}-1`, legal_name: "Test Payee", bank_code: null });
    const { rows: jobs } = await admin.query("select kind, payload from public.outbox_job where dedupe_key = $1 and status = 'pending'", [
      `payout-dispatch:${d.attempt_id}`,
    ]);
    expect(jobs).toEqual([{ kind: "payout.dispatch", payload: { attempt_id: d.attempt_id } }]);

    const again = await dispatch(A2.token, id);
    expect(again.statusCode).toBe(409);
    expect(again.json().error.code).toBe("conflict");
  });

  it("never your own payout (409 maker_checker, also for its resolution); not processing → 409", async () => {
    const id = await approved(A1, 500);
    const own = await dispatch(A1.token, id);
    expect(own.statusCode).toBe(409);
    expect(own.json().error).toMatchObject({ code: "maker_checker", message: "Another administrator must send your own payout" });
    const ok = await dispatch(A2.token, id);
    expect(ok.statusCode, ok.body).toBe(202);
    const attemptId = ok.json().data.attempt_id as string;
    const ownResolve = await resolve(A1.token, attemptId, { outcome: "failed", note: "checked the IntaSend dashboard" });
    expect(ownResolve.statusCode).toBe(409);
    expect(ownResolve.json().error.code).toBe("maker_checker");
    expect((await resolve(A2.token, attemptId, { outcome: "failed", note: "checked the IntaSend dashboard" })).statusCode).toBe(200);

    // A pending (unapproved) request cannot be sent.
    const m = await payee();
    await fund(m.memberId, 500);
    const pending = await t.app.inject({
      method: "POST",
      url: "/v1/redemptions",
      headers: { authorization: `Bearer ${m.token}`, "idempotency-key": randomUUID() },
      payload: { request_amount: 500 },
    });
    const res = await dispatch(A1.token, pending.json().data.request_id);
    expect(res.statusCode).toBe(409);
    expect(res.json().error.code).toBe("conflict");
  });

  it("bank codes: refused for M-Pesa, required for a bank destination; 400 for a malformed code or unknown key", async () => {
    const mpesa = await approved(await payee(), 500);
    const withCode = await dispatch(A1.token, mpesa, { bank_code: "68" });
    expect(withCode.statusCode).toBe(422);
    expect(withCode.json().error.message).toBe("An M-Pesa payout takes no bank code");

    const bankPayee = await payee({ bank: true });
    const bank = await approved(bankPayee, 1000);
    const missing = await dispatch(A1.token, bank);
    expect(missing.statusCode).toBe(422);
    expect(missing.json().error.message).toBe("Choose the member's bank for a bank payout");
    for (const body of [{ bank_code: "x1" }, { bank_code: "68", account: "1" }]) {
      expect((await dispatch(A1.token, bank, body)).statusCode, JSON.stringify(body)).toBe(400);
    }
    const ok = await dispatch(A1.token, bank, { bank_code: "68" });
    expect(ok.statusCode, ok.body).toBe(202);
    expect(ok.json().data).toMatchObject({ channel: "PESALINK", amount: 1000 });
    expect(await attempt(ok.json().data.attempt_id)).toMatchObject({ bank_code: "68" });
  });

  it("non-admins get the unknown-route 404; dispatch disabled → 503, while resolution still works", async () => {
    const m = await payee();
    const { requestId, attemptId } = await dispatched(m);
    expect((await dispatch(m.token, requestId)).statusCode).toBe(404);
    const disabled = await call(off, "POST", `/v1/redemptions/${requestId}/dispatch`, A1.token, {});
    expect(disabled.statusCode).toBe(503);
    expect(disabled.json().error.code).toBe("payout_dispatch_disabled");
    const banksOff = await call(off, "GET", "/v1/admin/payout-banks", A1.token);
    expect(banksOff.statusCode, banksOff.body).toBe(200);
    expect(banksOff.json().data).toEqual({ dispatch_enabled: false, banks: [] });
    const r = await call(off, "POST", `/v1/payout-attempts/${attemptId}/resolution`, A1.token, {
      outcome: "failed",
      note: "dispatch was switched off, cancelling",
    });
    expect(r.statusCode, r.body).toBe(200);
    expect(r.json().data).toMatchObject({ attempt_status: "failed", request_status: "processing" });
  });

  it("an open attempt blocks reject and manual paid on the request", async () => {
    const m = await payee();
    const { requestId } = await dispatched(m);
    const reject = await call(t, "POST", `/v1/redemptions/${requestId}/decision`, A2.token, { status: "rejected" });
    expect(reject.statusCode).toBe(422);
    expect(reject.json().error.message).toMatch(/sent through IntaSend .*Resolve the attempt before rejecting/);
    const paid = await call(t, "POST", `/v1/redemptions/${requestId}/decision`, A2.token, {
      status: "paid",
      payment_reference: `QX${randomUUID().slice(0, 8).toUpperCase()}`,
    });
    expect(paid.statusCode).toBe(422);
    expect(paid.json().error.message).toMatch(/IntaSend attempt in progress/);
  });

  it("the admin queue shows the latest attempt", async () => {
    const m = await payee();
    const { requestId, attemptId } = await dispatched(m);
    const res = await call(t, "GET", "/v1/admin/redemptions?status=processing&limit=200", A1.token);
    expect(res.statusCode, res.body).toBe(200);
    const row = (res.json().data.redemptions as Array<Record<string, any>>).find((r) => r["id"] === requestId);
    expect(row?.["latest_attempt"]).toMatchObject({ id: attemptId, attempt_no: 1, status: "queued", channel: "MPESA-B2C", amount: 500 });
  });
});

describe("worker: payout.dispatch and payout.check", () => {
  it("sends once, then settles on TS100 with a matching account name (IS- reference + tax record)", async () => {
    const m = await payee();
    const { requestId, attemptId } = await dispatched(m);
    fake.validatedName = "TEST PAYEE";
    const tracking = await send(attemptId);
    expect(fake.count("/send-money/initiate/")).toBeGreaterThan(0);
    const sent = fake.log.filter((l) => l.path === "/send-money/initiate/").at(-1)!.body!;
    expect(sent).toMatchObject({ currency: "KES", provider: "MPESA-B2C", requires_approval: "NO" });
    expect((sent["transactions"] as any[])[0]).toMatchObject({ name: "Test Payee", amount: "500", idempotency_key: `nt-${requestId}-1` });
    expect(await attempt(attemptId)).toMatchObject({ name_check: "match", validated_name: "TEST PAYEE" });

    // The send queued a status query: still processing at IntaSend.
    expect(await worker().tick()).toMatchObject({ claimed: 1, done: 1 });
    expect((await attempt(attemptId))["status"]).toBe("sent");

    const txId = tid();
    fake.setStatus(tracking, { batch: "BC100", tx: "TS100", transaction_id: txId, account_name: "TEST PAYEE" });
    await check(tracking);
    const a = await attempt(attemptId);
    expect(a).toMatchObject({ status: "succeeded", name_check: "match", payment_reference: `IS-${txId}`, transaction_id: txId });
    expect(a["settled_at"]).not.toBeNull();
    expect(await request(requestId)).toEqual({ status: "paid", payment_reference: `IS-${txId}` });
    const { rows } = await admin.query(
      "select payment_reference, net_amount::float8 as net, paid_by, destination_method from public.payout_tax_record where request_id = $1",
      [requestId],
    );
    expect(rows).toEqual([{ payment_reference: `IS-${txId}`, net: 500, paid_by: A1.memberId, destination_method: "mpesa" }]);

    // A later delivery changes nothing.
    expect((await nudge(tracking)).json()).toEqual({ data: { status: "ignored" } });
  });

  it("TS100 without a matching name waits for an admin: mismatch → resolve paid with the code", async () => {
    const m = await payee();
    const { requestId, attemptId } = await dispatched(m);
    const tracking = await send(attemptId);
    fake.setStatus(tracking, { batch: "BC100", tx: "TS100", transaction_id: tid(), account_name: "JOHN DOE" });
    await check(tracking);
    expect(await attempt(attemptId)).toMatchObject({ status: "succeeded", name_check: "mismatch", settled_at: null });
    expect((await request(requestId)).status).toBe("processing");

    expect((await resolve(A2.token, attemptId, { outcome: "failed", note: "money left already, cannot fail" })).statusCode).toBe(409);
    const code = `QX${randomUUID().replace(/-/g, "").slice(0, 10).toUpperCase()}`;
    const r = await resolve(A2.token, attemptId, { outcome: "paid", payment_reference: code.toLowerCase(), note: "recipient confirmed on the phone" });
    expect(r.statusCode, r.body).toBe(200);
    expect(r.json().data).toMatchObject({ attempt_status: "succeeded", request_status: "paid", payment_reference: code, resolved_by: A2.memberId });
    expect(await request(requestId)).toEqual({ status: "paid", payment_reference: code });
  });

  it("TS100 without any account name is unverified and waits as well", async () => {
    const m = await payee();
    const { requestId, attemptId } = await dispatched(m);
    const tracking = await send(attemptId);
    fake.setStatus(tracking, { batch: "BC100", tx: "TS100", transaction_id: tid() });
    await check(tracking);
    expect(await attempt(attemptId)).toMatchObject({ status: "succeeded", name_check: "unverified", settled_at: null });
    expect((await request(requestId)).status).toBe("processing");
  });

  it("TF103 fails the attempt; the request stays processing and can be sent again as attempt 2", async () => {
    const m = await payee();
    const { requestId, attemptId } = await dispatched(m);
    const tracking = await send(attemptId);
    fake.setStatus(tracking, { batch: "BC100", tx: "TF103" });
    await check(tracking);
    expect(await attempt(attemptId)).toMatchObject({ status: "failed", failure_reason: "provider reported TF103" });
    expect((await request(requestId)).status).toBe("processing");
    const again = await dispatch(A1.token, requestId);
    expect(again.statusCode, again.body).toBe(202);
    expect(again.json().data.attempt_no).toBe(2);
    expect(await attempt(again.json().data.attempt_id)).toMatchObject({ idempotency_key: `nt-${requestId}-2` });
  });

  it("TF105 is unknown: only an admin resolves it (failed with a note), then it may be sent again", async () => {
    const m = await payee();
    const { requestId, attemptId } = await dispatched(m);
    const tracking = await send(attemptId);
    fake.setStatus(tracking, { tx: "TF105" });
    await check(tracking);
    expect((await attempt(attemptId))["status"]).toBe("unknown");
    expect((await dispatch(A1.token, requestId)).statusCode).toBe(409);
    const r = await resolve(A2.token, attemptId, { outcome: "failed", note: "IntaSend support confirmed it never left" });
    expect(r.statusCode, r.body).toBe(200);
    expect(await attempt(attemptId)).toMatchObject({ status: "failed", resolved_by: A2.memberId });
    expect((await dispatch(A1.token, requestId)).statusCode).toBe(202);
  });

  it("an attempt found mid-send (worker died after begin) becomes unknown and is never sent again", async () => {
    const m = await payee();
    const { attemptId } = await dispatched(m);
    const { rows } = await wpool.query("select public.payout_attempt_begin($1::uuid, null) as b", [attemptId]);
    expect(rows[0].b).toMatchObject({ state: "ready" });
    const before = fake.count("/send-money/initiate/");
    expect(await worker().tick()).toMatchObject({ claimed: 1, done: 1 });
    expect(fake.count("/send-money/initiate/")).toBe(before);
    expect(await attempt(attemptId)).toMatchObject({ status: "unknown", failure_reason: expect.stringMatching(/worker stopped during the send/) });
  });

  it("a short wallet defers the send without charging a job attempt", async () => {
    const m = await payee();
    const { attemptId } = await dispatched(m);
    fake.wallet.balance = 499;
    const before = fake.count("/send-money/initiate/");
    expect(await worker().tick()).toMatchObject({ claimed: 1, retried: 1, done: 0 });
    const { rows } = await admin.query("select status, attempts, last_error from public.outbox_job where dedupe_key = $1", [
      `payout-dispatch:${attemptId}`,
    ]);
    expect(rows[0]).toEqual({ status: "pending", attempts: 0, last_error: "IntaSend wallet balance too low for this payout" });
    expect((await attempt(attemptId))["status"]).toBe("queued");
    expect(fake.count("/send-money/initiate/")).toBe(before);

    fake.wallet.balance = 500;
    await makeJobsDue(admin);
    await send(attemptId);
  });

  it("a definite refusal fails the attempt; a 5xx or a missing tracking id leaves it unknown", async () => {
    for (const [mode, status] of [
      ["refuse", "failed"],
      ["error500", "unknown"],
      ["noTracking", "unknown"],
    ] as const) {
      await isolateOutbox(admin);
      const m = await payee();
      const { attemptId } = await dispatched(m);
      fake.initiateMode = mode;
      expect(await worker().tick(), mode).toMatchObject({ claimed: 1, done: 1 });
      const a = await attempt(attemptId);
      expect(a["status"], mode).toBe(status);
      expect(a["failure_reason"], mode).toMatch(status === "failed" ? /^not sent: IntaSend HTTP 400 invalid_request_data/ : /IntaSend/);
    }
  });

  it("gates closed after dispatch fail the attempt without a send (pause; mismatched account name)", async () => {
    const before = fake.count("/send-money/initiate/");
    const m = await payee();
    const { attemptId } = await dispatched(m);
    const { rows } = await admin.query("select value from public.rule_config where key = 'payout_controls' and is_active");
    const controls = rows[0].value as Record<string, unknown>;
    await settleRule("payout_controls", { ...controls, paused: true });
    try {
      expect(await worker().tick()).toMatchObject({ claimed: 1, done: 1 });
    } finally {
      await settleRule("payout_controls", controls);
    }
    expect(await attempt(attemptId)).toMatchObject({ status: "failed", failure_reason: expect.stringMatching(/^not sent: .*paused/i) });

    const m2 = await payee();
    const second = await dispatched(m2);
    fake.validatedName = "JOHN DOE";
    expect(await worker().tick()).toMatchObject({ claimed: 1, done: 1 });
    expect(await attempt(second.attemptId)).toMatchObject({ status: "failed", name_check: "mismatch" });
    expect(fake.count("/send-money/initiate/")).toBe(before);
  });

  it("BF105 (wallet short at IntaSend) cancels the batch; the next query fails the attempt", async () => {
    const m = await payee();
    const { attemptId } = await dispatched(m);
    const tracking = await send(attemptId);
    const fileId = (await attempt(attemptId))["file_id"] as string;
    fake.setStatus(tracking, { batch: "BF105" });
    await check(tracking);
    expect(fake.cancelled).toContain(fileId);
    expect((await attempt(attemptId))["status"]).toBe("sent");
    await check(tracking);
    expect(await attempt(attemptId)).toMatchObject({ status: "failed", failure_reason: "provider reported BE111" });
  });

  it("pollPayouts queues checks only for sent attempts not checked recently", async () => {
    const m = await payee();
    const { attemptId } = await dispatched(m);
    await send(attemptId);
    expect(await worker().tick()).toMatchObject({ claimed: 1, done: 1 }); // the queued check
    const pendingCheck = async () =>
      (
        await admin.query("select 1 from public.outbox_job where dedupe_key = $1 and status = 'pending'", [
          `payout-check:${attemptId}`,
        ])
      ).rowCount;
    await worker().pollPayouts(60); // counts are global (other files' attempts): assert on this attempt only
    expect(await pendingCheck()).toBe(0);
    await admin.query("update public.payout_attempt set last_checked_at = now() - interval '2 minutes' where id = $1", [attemptId]);
    expect(await worker().pollPayouts(60)).toBeGreaterThanOrEqual(1);
    expect(await pendingCheck()).toBe(1);
  });
});

describe("POST /v1/payout-attempts/:id/resolution", () => {
  it("validates the body and the state", async () => {
    const m = await payee();
    const { attemptId } = await dispatched(m);
    for (const body of [
      { outcome: "failed", note: "short" },
      { outcome: "failed", note: "long enough note", payment_reference: "QX123456" },
      { outcome: "maybe", note: "long enough note" },
      { outcome: "failed", note: "long enough note", extra: 1 },
    ]) {
      expect((await resolve(A2.token, attemptId, body)).statusCode, JSON.stringify(body)).toBe(400);
    }
    // A queued attempt cannot be recorded as paid.
    expect((await resolve(A2.token, attemptId, { outcome: "paid", payment_reference: "QX123456", note: "long enough note" })).statusCode).toBe(409);
    expect((await resolve(A2.token, randomUUID(), { outcome: "failed", note: "long enough note" })).statusCode).toBe(404);
    expect((await resolve(m.token, attemptId, { outcome: "failed", note: "long enough note" })).statusCode).toBe(404);
    expect((await resolve(A2.token, attemptId, { outcome: "failed", note: "long enough note" })).statusCode).toBe(200);
    expect((await resolve(A2.token, attemptId, { outcome: "failed", note: "long enough note" })).statusCode).toBe(409);
  });

  it("paid on an unknown attempt needs a well-formed, unused reference", async () => {
    const m = await payee();
    const { attemptId } = await dispatched(m);
    fake.initiateMode = "error500";
    expect(await worker().tick()).toMatchObject({ done: 1 });
    expect((await attempt(attemptId))["status"]).toBe("unknown");
    const noRef = await resolve(A2.token, attemptId, { outcome: "paid", note: "dashboard shows it completed" });
    expect(noRef.statusCode).toBe(422);
    expect(noRef.json().error.message).toMatch(/Enter the payment reference/);
    expect((await resolve(A2.token, attemptId, { outcome: "paid", payment_reference: "a b", note: "dashboard shows it completed" })).statusCode).toBe(422);
    const code = `QX${randomUUID().replace(/-/g, "").slice(0, 10).toUpperCase()}`;
    expect((await resolve(A2.token, attemptId, { outcome: "paid", payment_reference: code, note: "dashboard shows it completed" })).statusCode).toBe(200);
    const { rows } = await admin.query("select count(*)::int as n from public.payout_tax_record where payment_reference = $1", [code]);
    expect(rows[0].n).toBe(1);
  });
});

describe("POST /v1/webhooks/intasend", () => {
  it("challenge, body and topic rules; never reveals whether a tracking id exists beyond queued/ignored", async () => {
    expect((await call(off, "POST", "/v1/webhooks/intasend", undefined, { challenge: CHALLENGE, tracking_id: "x" })).statusCode).toBe(503);
    const wrong = await nudge(randomUUID(), `${CHALLENGE}x`);
    expect(wrong.statusCode).toBe(401);
    expect(wrong.json().error.code).toBe("invalid_challenge");
    expect((await call(t, "POST", "/v1/webhooks/intasend", undefined, { tracking_id: "x" })).statusCode).toBe(401);
    expect((await call(t, "POST", "/v1/webhooks/intasend", undefined, { challenge: CHALLENGE, tracking_id: "" })).statusCode).toBe(400);
    const plain = await t.app.inject({
      method: "POST",
      url: "/v1/webhooks/intasend",
      headers: { "content-type": "text/plain" },
      payload: "hello",
    });
    expect(plain.statusCode).toBe(415);
    const bad = await t.app.inject({
      method: "POST",
      url: "/v1/webhooks/intasend",
      headers: { "content-type": "application/json" },
      payload: "{not json",
    });
    expect(bad.statusCode).toBe(400);
    expect((await nudge(randomUUID())).json()).toEqual({ data: { status: "ignored" } });

    const m = await payee();
    const { attemptId } = await dispatched(m);
    const tracking = await send(attemptId);
    expect((await nudge(tracking, CHALLENGE, "collection_event")).json()).toEqual({ data: { status: "ignored" } });
    expect((await nudge(tracking)).json()).toEqual({ data: { status: "queued" } });
  });
});

describe("GET /v1/admin/payout-banks", () => {
  it("lists IntaSend's banks (malformed rows dropped) for admins only", async () => {
    const res = await call(t, "GET", "/v1/admin/payout-banks", A1.token);
    expect(res.statusCode, res.body).toBe(200);
    expect(res.json().data.dispatch_enabled).toBe(true);
    expect(res.json().data.banks).toEqual([
      { bank_name: "Equity Bank", bank_code: "68" },
      { bank_name: "KCB", bank_code: "1" },
    ]);
    const m = await fresh();
    expect((await call(t, "GET", "/v1/admin/payout-banks", m.token)).statusCode).toBe(404);
  });
});
