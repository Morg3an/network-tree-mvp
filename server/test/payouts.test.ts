import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type pg from "pg";
import {
  adminPool,
  createTestMember,
  isolateOutbox,
  loginTestMember,
  ANON_KEY,
  makeApp,
  randomKraPin,
  readyForPayout,
  testEnv,
  workerPool,
  type TestApp,
} from "./helpers.js";
import type { EmailMessage, EmailTransport } from "../src/email/transport.js";
import { createCircuitBreaker, createErpnextClient } from "../src/integrations/erpnext/client.js";
import { createLogger } from "../src/jobs/log.js";
import { createWorker } from "../src/jobs/runner.js";

/**
 * Payouts stage 1 (migration 20261118000000): payout profile (legal name +
 * KRA PIN, verified by another admin), the one saved destination with its
 * freeze and change notice, the payout_controls gates (pause, per-payout,
 * per-member-day and global-day caps), withholding tax, the paid reference and
 * the immutable payout_tax_record behind the monthly report.
 *
 * Rules are changed only inside `withRule`, which restores the previous active
 * value (files run sequentially, vitest.config.ts). Deciding admins are fresh
 * members whose member_role rows are revoked in afterAll.
 */
const SEED_ADMIN1_MEMBER = "b1111111-1111-4111-b111-111111111111";
const ref = () => `QX${randomUUID().replace(/-/g, "").slice(0, 12).toUpperCase()}`;

let t: TestApp;
let admin: pg.Pool;
let wpool: pg.Pool;
type Who = { memberId: string; authId: string; email: string; token: string };
let A1: Who;
let A2: Who;
const freshAdmins: string[] = [];

async function fresh(opts: { status?: string } = {}): Promise<Who> {
  const created = await createTestMember(admin, opts);
  return { ...created, token: await loginTestMember(admin, created) };
}

/** A member who can request at once (verified profile, destination past the freeze). */
async function payee(opts: Parameters<typeof readyForPayout>[2] = {}): Promise<Who & { phone: string }> {
  const m = await fresh();
  const { phone } = await readyForPayout(admin, m.memberId, opts);
  return { ...m, phone };
}

/** `amount` payable points through a fresh backed actor (owner fixture, as in redemptions.test.ts). */
async function fund(memberId: string, amount: number): Promise<void> {
  const actor = await createTestMember(admin);
  await admin.query("insert into public.backing (backer_id, backed_id) values ($1, $2)", [memberId, actor.memberId]);
  const { rows } = await admin.query<{ id: string }>(
    `insert into public.value_event (actor_id, amount, currency, status, approver_1_id, approver_2_id, metadata)
     values ($1, $2, 'KES', 'confirmed', 'b1111111-1111-4111-b111-111111111111', 'b2222222-2222-4222-b222-222222222222',
             jsonb_build_object('erpnext_deal_id', $3::text, 'description', 'payout test'))
     returning id`,
    [actor.memberId, amount, `PAYOUT-TEST-${randomUUID()}`],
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

const call = (method: "GET" | "POST" | "PUT", url: string, token?: string, payload?: unknown) =>
  t.app.inject({
    method,
    url,
    headers: token ? { authorization: `Bearer ${token}` } : {},
    ...(payload === undefined ? {} : { payload: payload as Record<string, unknown> }),
  });

const redeem = (token: string, amount: number) =>
  t.app.inject({
    method: "POST",
    url: "/v1/redemptions",
    headers: { authorization: `Bearer ${token}`, "idempotency-key": randomUUID() },
    payload: { request_amount: amount },
  });

async function requested(token: string, amount: number): Promise<string> {
  const res = await redeem(token, amount);
  expect(res.statusCode, res.body).toBe(201);
  return res.json().data.request_id as string;
}

const decide = (token: string, id: string, status: string, paymentReference?: string) =>
  call("POST", `/v1/redemptions/${id}/decision`, token, {
    status,
    ...(status === "paid" ? { payment_reference: paymentReference ?? ref() } : {}),
  });

/** Direct PostgREST call with a member token; status and body, never throws on 4xx. */
async function rest(token: string, path: string, init: RequestInit = {}): Promise<{ status: number; body: any }> {
  const res = await fetch(`${testEnv().SUPABASE_URL}/rest/v1/${path}`, {
    ...init,
    headers: { apikey: ANON_KEY, authorization: `Bearer ${token}`, "content-type": "application/json" },
  });
  return { status: res.status, body: await res.json() };
}

async function activeRule(key: string): Promise<unknown> {
  const { rows } = await admin.query<{ value: unknown }>(
    "select value from public.rule_config where key = $1 and is_active",
    [key],
  );
  return rows[0]?.value;
}

/** Owner-side versioned swap (the same shape update_rule_config writes). */
async function swapRule(key: string, value: unknown): Promise<void> {
  await admin.query("update public.rule_config set is_active = false where key = $1 and is_active", [key]);
  await admin.query("insert into public.rule_config (key, value, is_active) values ($1, $2::jsonb, true)", [
    key,
    JSON.stringify(value),
  ]);
}

async function withRule(key: string, patch: Record<string, unknown>, fn: () => Promise<void>): Promise<void> {
  const before = (await activeRule(key)) as Record<string, unknown>;
  expect(before, `rule ${key} must exist`).toBeTruthy();
  await swapRule(key, { ...before, ...patch });
  try {
    await fn();
  } finally {
    await swapRule(key, before);
  }
}

async function expectSqlState(p: Promise<unknown>, code: string): Promise<void> {
  await expect(p).rejects.toMatchObject({ code });
}

beforeAll(async () => {
  const permissive = { hit: async () => ({ allowed: true, limit: 1000, remaining: 1000, resetSec: 60 }) };
  t = await makeApp({ limiter: permissive });
  admin = adminPool();
  wpool = workerPool();
  A1 = await payee();
  A2 = await payee();
  await makeAdmin(A1);
  await makeAdmin(A2);
});
afterAll(async () => {
  if (freshAdmins.length > 0) {
    await admin.query(
      "update public.member_role set revoked_at = now(), revoked_by = $2 where member_id = any($1::uuid[]) and revoked_at is null",
      [freshAdmins, SEED_ADMIN1_MEMBER],
    );
  }
  await isolateOutbox(admin); // no destination notices left for a local worker
  await wpool.end();
  await admin.end();
  await t.close();
});

describe("PUT /v1/payout-profile", () => {
  it("normalises name and PIN, reports saved/unchanged; a change sends a verified profile back to pending", async () => {
    const m = await fresh();
    const pin = randomKraPin();
    const first = await call("PUT", "/v1/payout-profile", m.token, {
      legal_name: "  Wanjiru   Achieng  Otieno ",
      kra_pin: ` ${pin.toLowerCase().slice(0, 5)} ${pin.toLowerCase().slice(5)} `,
    });
    expect(first.statusCode, first.body).toBe(200);
    expect(first.json().data).toMatchObject({ status: "saved", kyc_status: "pending" });
    const { rows } = await admin.query("select legal_name, kra_pin, kyc_status from public.member_payout_profile where member_id = $1", [
      m.memberId,
    ]);
    expect(rows[0]).toEqual({ legal_name: "Wanjiru Achieng Otieno", kra_pin: pin, kyc_status: "pending" });

    const again = await call("PUT", "/v1/payout-profile", m.token, { legal_name: "Wanjiru Achieng Otieno", kra_pin: pin });
    expect(again.json().data).toMatchObject({ status: "unchanged", kyc_status: "pending" });

    expect((await call("POST", `/v1/payout-profiles/${m.memberId}/verification`, A1.token, { decision: "verified" })).statusCode).toBe(200);
    const same = await call("PUT", "/v1/payout-profile", m.token, { legal_name: "Wanjiru Achieng Otieno", kra_pin: pin });
    expect(same.json().data).toMatchObject({ status: "unchanged", kyc_status: "verified" });

    const changed = await call("PUT", "/v1/payout-profile", m.token, { legal_name: "Wanjiru A. Otieno", kra_pin: pin });
    expect(changed.json().data).toMatchObject({ status: "saved", kyc_status: "pending" });
    const { rows: after } = await admin.query(
      "select kyc_status, kyc_decided_by, kyc_decided_at, kyc_note from public.member_payout_profile where member_id = $1",
      [m.memberId],
    );
    expect(after[0]).toEqual({ kyc_status: "pending", kyc_decided_by: null, kyc_decided_at: null, kyc_note: null });
  });

  it("an owner UPDATE of the PIN also resets verification (trigger, whoever writes)", async () => {
    const m = await payee();
    await admin.query("update public.member_payout_profile set kra_pin = $2 where member_id = $1", [m.memberId, randomKraPin()]);
    const { rows } = await admin.query("select kyc_status, kyc_decided_by from public.member_payout_profile where member_id = $1", [
      m.memberId,
    ]);
    expect(rows[0]).toEqual({ kyc_status: "pending", kyc_decided_by: null });
    await expectSqlState(
      admin.query("update public.member_payout_profile set member_id = $2 where member_id = $1", [m.memberId, A1.memberId]),
      "23001",
    );
  });

  it("422 with the RPC's message for a bad PIN or name; 400 for shapes; suspended 403, anonymous 401", async () => {
    const m = await fresh();
    const badPin = await call("PUT", "/v1/payout-profile", m.token, { legal_name: "Test Payee", kra_pin: "B123456789Z" });
    expect(badPin.statusCode).toBe(422);
    expect(badPin.json().error.message).toMatch(/KRA PIN such as A012345678Z/);
    const badName = await call("PUT", "/v1/payout-profile", m.token, { legal_name: "Test\u0007Payee", kra_pin: randomKraPin() });
    expect(badName.statusCode).toBe(422);
    expect(badName.json().error.message).toMatch(/full legal name/);

    const shape = await call("PUT", "/v1/payout-profile", m.token, { legal_name: "x", kra_pin: randomKraPin(), extra: 1 });
    expect(shape.statusCode).toBe(400);
    const paths = (shape.json().error.issues as Array<{ path: string }>).map((i) => i.path);
    expect(paths).toEqual(expect.arrayContaining(["body.legal_name"]));

    const { rows } = await admin.query("select 1 from public.member_payout_profile where member_id = $1", [m.memberId]);
    expect(rows).toHaveLength(0);

    const suspended = await fresh({ status: "suspended" });
    expect((await call("PUT", "/v1/payout-profile", suspended.token, { legal_name: "Test Payee", kra_pin: randomKraPin() })).statusCode).toBe(403);
    expect((await call("PUT", "/v1/payout-profile", undefined, { legal_name: "Test Payee", kra_pin: randomKraPin() })).statusCode).toBe(401);
  });
});

describe("PUT /v1/payout-destination", () => {
  async function notices(memberId: string) {
    const { rows } = await admin.query<{ dedupe_key: string; status: string; payload: Record<string, unknown> }>(
      "select dedupe_key, status, payload from public.outbox_job where kind = 'email.payout_destination_changed' and payload->>'member_id' = $1 order by id",
      [memberId],
    );
    return rows;
  }

  it("normalises every Kenyan phone form; same number again is unchanged with no notice", async () => {
    const m = await fresh();
    const first = await call("PUT", "/v1/payout-destination", m.token, { method: "mpesa", phone: "0712 345-678" });
    expect(first.statusCode, first.body).toBe(200);
    const d = first.json().data;
    expect(d).toMatchObject({ status: "saved", method: "mpesa", destination_hint: "2547*****678", version: 1, open_requests_affected: 0 });
    expect(new Date(d.payouts_available_at).getTime() - new Date(d.changed_at).getTime()).toBe(72 * 3_600_000);

    for (const phone of ["+254 712 345 678", "254712345678", "712345678", "(0712) 345678"]) {
      const res = await call("PUT", "/v1/payout-destination", m.token, { method: "mpesa", phone });
      expect(res.json().data, phone).toMatchObject({ status: "unchanged", version: 1 });
    }
    expect(await notices(m.memberId)).toEqual([
      { dedupe_key: `payout-destination:${m.memberId}:1`, status: "pending", payload: { member_id: m.memberId, version: 1 } },
    ]);

    const { rows } = await admin.query("select phone from public.payout_destination where member_id = $1", [m.memberId]);
    expect(rows[0]).toEqual({ phone: "254712345678" });

    const landline = await call("PUT", "/v1/payout-destination", m.token, { method: "mpesa", phone: "020 123 4567" });
    expect(landline.statusCode).toBe(422);
    expect(landline.json().error.message).toMatch(/Kenyan mobile number/);
  });

  it("switching to bank bumps the version, restarts the freeze, queues a second notice and flags open requests", async () => {
    const m = await payee();
    await fund(m.memberId, 1000);
    const id = await requested(m.token, 500);

    const res = await call("PUT", "/v1/payout-destination", m.token, {
      method: "bank",
      bank_name: " Equity Bank ",
      account_number: "0123-4567 8901",
      account_name: "Test Payee",
    });
    expect(res.statusCode, res.body).toBe(200);
    expect(res.json().data).toMatchObject({
      status: "saved",
      method: "bank",
      destination_hint: "Equity Bank ****8901",
      version: 2,
      open_requests_affected: 1,
    });
    const { rows } = await admin.query(
      "select method, phone, bank_name, account_number, account_name from public.payout_destination where member_id = $1",
      [m.memberId],
    );
    expect(rows[0]).toEqual({ method: "bank", phone: null, bank_name: "Equity Bank", account_number: "012345678901", account_name: "Test Payee" });
    expect((await notices(m.memberId)).map((n) => n.dedupe_key)).toEqual([`payout-destination:${m.memberId}:2`]);

    // The open request was made against version 1: it can only be rejected now.
    const approve = await decide(A1.token, id, "processing");
    expect(approve.statusCode).toBe(422);
    expect(approve.json().error.message).toMatch(/changed their payout destination after this request/);
    expect((await decide(A1.token, id, "rejected")).statusCode).toBe(200);

    // New requests wait for the freeze.
    const frozen = await redeem(m.token, 500);
    expect(frozen.statusCode).toBe(422);
    expect(frozen.json().error.message).toMatch(/Payouts resume at \d{4}-\d{2}-\d{2} \d{2}:\d{2} \(East Africa Time\)/);
  });

  it("an admin's KYC verification ends the waiting period; a later change restarts it in full", async () => {
    const m = await fresh();
    await fund(m.memberId, 2000);
    expect((await call("PUT", "/v1/payout-profile", m.token, { legal_name: "Test Payee", kra_pin: randomKraPin() })).statusCode).toBe(200);
    const saved = (await call("PUT", "/v1/payout-destination", m.token, { method: "mpesa", phone: "0712 000 111" })).json().data;
    expect(new Date(saved.payouts_available_at).getTime() - new Date(saved.changed_at).getTime()).toBe(72 * 3_600_000);

    const ok = await call("POST", `/v1/payout-profiles/${m.memberId}/verification`, A1.token, { decision: "verified" });
    expect(ok.statusCode, ok.body).toBe(200);
    const after = (await call("GET", "/v1/payout-profile", m.token)).json().data;
    expect(new Date(after.destination.payouts_available_at).getTime()).toBe(new Date(after.profile.kyc_decided_at).getTime());
    const id = await requested(m.token, 500);
    expect((await decide(A1.token, id, "processing")).statusCode).toBe(200);

    // A destination change after the verification keeps the full freeze (takeover protection).
    const changed = (await call("PUT", "/v1/payout-destination", m.token, { method: "mpesa", phone: "0712 000 222" })).json().data;
    expect(new Date(changed.payouts_available_at).getTime() - new Date(changed.changed_at).getTime()).toBe(72 * 3_600_000);
    const frozen = await redeem(m.token, 500);
    expect(frozen.statusCode).toBe(422);
    expect(frozen.json().error.message).toMatch(/or as soon as an administrator verifies your payout details\.$/);
    // The change e-mail context reports the same time.
    const { rows } = await admin.query<{ c: { payouts_available_at: string; changed_at: string } }>(
      "select public.payout_destination_email_context($1) as c", [m.memberId]);
    expect(new Date(rows[0]!.c.payouts_available_at).getTime()).toBe(new Date(changed.payouts_available_at).getTime());
  });

  it("400 for unknown keys or a mixed body; no row, no job", async () => {
    const m = await fresh();
    for (const body of [
      { method: "mpesa", phone: "0712345678", bank_name: "Equity" },
      { method: "bank", bank_name: "Equity", account_number: "12345" },
      { method: "paypal", phone: "0712345678" },
    ]) {
      expect((await call("PUT", "/v1/payout-destination", m.token, body)).statusCode, JSON.stringify(body)).toBe(400);
    }
    const { rows } = await admin.query("select 1 from public.payout_destination where member_id = $1", [m.memberId]);
    expect(rows).toHaveLength(0);
    expect(await notices(m.memberId)).toHaveLength(0);
  });

  it("GET /v1/payout-profile returns the caller's own profile, full destination and controls", async () => {
    const m = await payee();
    const res = await call("GET", "/v1/payout-profile", m.token);
    expect(res.statusCode).toBe(200);
    const d = res.json().data;
    expect(d.profile).toMatchObject({ legal_name: "Test Payee", kyc_status: "verified" });
    expect(d.destination).toMatchObject({ method: "mpesa", phone: m.phone, version: 1 });
    expect(d.destination.destination_hint).toBe(`${m.phone.slice(0, 4)}*****${m.phone.slice(-3)}`);
    expect(d.controls).toMatchObject({ paused: false, destination_freeze_hours: 72 });
    expect(d.tax).toMatchObject({ withholding_rate: expect.any(Number), threshold: expect.any(Number) });

    const empty = await fresh();
    expect((await call("GET", "/v1/payout-profile", empty.token)).json().data).toMatchObject({ profile: null, destination: null });
    // Admins get only their own, although the admin policies would show every row.
    expect((await call("GET", "/v1/payout-profile", A1.token)).json().data.profile.kra_pin).not.toBe(
      (await admin.query("select kra_pin from public.member_payout_profile where member_id = $1", [m.memberId])).rows[0].kra_pin,
    );
  });
});

describe("KYC verification (maker-checker)", () => {
  it("lists pending profiles with the shared-PIN signal; verify, repeat 409, revoke by rejection", async () => {
    const m = await fresh();
    const pin = randomKraPin();
    await call("PUT", "/v1/payout-profile", m.token, { legal_name: "Test Payee", kra_pin: pin });
    const twin = await fresh();
    await call("PUT", "/v1/payout-profile", twin.token, { legal_name: "Other Payee", kra_pin: pin });

    const list = await call("GET", "/v1/admin/payout-profiles?status=pending&limit=200", A1.token);
    expect(list.statusCode).toBe(200);
    const row = (list.json().data.profiles as Array<Record<string, unknown>>).find((p) => p["member_id"] === m.memberId);
    expect(row).toMatchObject({ legal_name: "Test Payee", kra_pin: pin, kyc_status: "pending", pin_shared_with: 1, member_email: m.email });

    const ok = await call("POST", `/v1/payout-profiles/${m.memberId}/verification`, A1.token, { decision: "verified", note: "Checked on iTax" });
    expect(ok.statusCode, ok.body).toBe(200);
    expect(ok.json().data).toEqual({ success: true, member_id: m.memberId, kyc_status: "verified", decided_by: A1.memberId });

    const again = await call("POST", `/v1/payout-profiles/${m.memberId}/verification`, A2.token, { decision: "verified" });
    expect(again.statusCode).toBe(409);
    expect(again.json().error.code).toBe("conflict");

    const revoke = await call("POST", `/v1/payout-profiles/${m.memberId}/verification`, A2.token, { decision: "rejected", note: "PIN belongs to another person" });
    expect(revoke.statusCode).toBe(200);
    expect(revoke.json().data).toMatchObject({ kyc_status: "rejected", decided_by: A2.memberId });
    const verifiedAfterReject = await call("POST", `/v1/payout-profiles/${m.memberId}/verification`, A1.token, { decision: "verified" });
    expect(verifiedAfterReject.statusCode).toBe(409);
  });

  it("own profile → 409 maker_checker; unknown → 404; PostgREST is refused; non-admins get the unknown-route 404", async () => {
    const own = await call("POST", `/v1/payout-profiles/${A1.memberId}/verification`, A1.token, { decision: "verified" });
    expect(own.statusCode).toBe(409);
    expect(own.json().error.code).toBe("maker_checker");
    expect(
      (await admin.query("select kyc_status from public.member_payout_profile where member_id = $1", [A1.memberId])).rows[0],
    ).toEqual({ kyc_status: "verified" });

    expect((await call("POST", `/v1/payout-profiles/${randomUUID()}/verification`, A1.token, { decision: "verified" })).statusCode).toBe(404);
    expect((await call("POST", `/v1/payout-profiles/not-a-uuid/verification`, A1.token, { decision: "verified" })).statusCode).toBe(400);
    expect((await call("POST", `/v1/payout-profiles/${A2.memberId}/verification`, A1.token, { decision: "maybe" })).statusCode).toBe(400);

    const viaRest = await rest(A1.token, "rpc/verify_payout_profile", {
      method: "POST",
      body: JSON.stringify({ p_member_id: A2.memberId, p_decision: "rejected", p_note: null }),
    });
    expect(viaRest.status).toBe(403);
    expect(viaRest.body.code).toBe("42501");

    const m = await payee();
    const unknownRoute = await call("GET", "/v1/no-such-route", m.token);
    for (const [method, url, body] of [
      ["GET", "/v1/admin/payout-profiles", undefined],
      ["POST", `/v1/payout-profiles/${A1.memberId}/verification`, { decision: "rejected" }],
      ["GET", "/v1/admin/payouts/tax-report?month=2026-11", undefined],
    ] as const) {
      const res = await call(method, url, m.token, body);
      expect(res.statusCode, url).toBe(404);
      expect(res.json().error.code).toBe(unknownRoute.json().error.code);
      expect(res.json().error.message).toBe(unknownRoute.json().error.message);
    }
  });

  it("requests are allowed while KYC is pending, but nobody can approve them until verified", async () => {
    const m = await payee({ kyc: "pending" });
    await fund(m.memberId, 1000);
    const id = await requested(m.token, 500);
    const blocked = await decide(A1.token, id, "processing");
    expect(blocked.statusCode).toBe(422);
    expect(blocked.json().error.message).toBe("The member's legal name and KRA PIN are not verified yet");
    expect((await call("POST", `/v1/payout-profiles/${m.memberId}/verification`, A2.token, { decision: "verified" })).statusCode).toBe(200);
    expect((await decide(A1.token, id, "processing")).statusCode).toBe(200);
  });
});

describe("request and approval gates", () => {
  it("no profile or no destination → 422 before any balance check", async () => {
    const bare = await fresh();
    await fund(bare.memberId, 1000);
    const noProfile = await redeem(bare.token, 500);
    expect(noProfile.statusCode).toBe(422);
    expect(noProfile.json().error.message).toBe("Add your legal name and KRA PIN before requesting a payout");
    await call("PUT", "/v1/payout-profile", bare.token, { legal_name: "Test Payee", kra_pin: randomKraPin() });
    const noDest = await redeem(bare.token, 500);
    expect(noDest.json().error.message).toBe("Add a payout destination before requesting a payout");
    const { rows } = await admin.query("select 1 from public.redemption_request where member_id = $1", [bare.memberId]);
    expect(rows).toHaveLength(0);
  });

  it("an approval inside the freeze window is refused", async () => {
    const m = await payee();
    await fund(m.memberId, 1000);
    const id = await requested(m.token, 500);
    // Same version, but changed_at moved into the window (an owner data fix).
    await admin.query("update public.payout_destination set changed_at = now() where member_id = $1", [m.memberId]);
    const res = await decide(A1.token, id, "processing");
    expect(res.statusCode).toBe(422);
    expect(res.json().error.message).toBe("The member's payout destination is still in its waiting period");
  });

  it("pause: new requests and approvals stop, rejections still work", async () => {
    const m = await payee();
    await fund(m.memberId, 2000);
    const open = await requested(m.token, 500);
    const second = await requested(m.token, 500);
    await withRule("payout_controls", { paused: true }, async () => {
      const req = await redeem(m.token, 500);
      expect(req.statusCode).toBe(422);
      expect(req.json().error.message).toBe("Payouts are paused at the moment. Your balance is safe; please try again later.");
      const approve = await decide(A1.token, open, "processing");
      expect(approve.statusCode).toBe(422);
      expect(approve.json().error.message).toMatch(/Unpause payout_controls/);
      expect((await decide(A1.token, second, "rejected")).statusCode).toBe(200);
    });
    expect((await decide(A1.token, open, "processing")).statusCode).toBe(200);
  });

  it("per-payout and per-member-day caps; rejected requests free the day's allowance", async () => {
    const m = await payee();
    await fund(m.memberId, 10_000);
    await withRule("payout_controls", { max_per_payout: 1000, max_per_member_day: 1500 }, async () => {
      const big = await redeem(m.token, 1001);
      expect(big.statusCode).toBe(422);
      expect(big.json().error.message).toBe("A single payout is limited to 1000 KES");

      const first = await requested(m.token, 1000);
      const over = await redeem(m.token, 1000);
      expect(over.statusCode).toBe(422);
      expect(over.json().error.message).toBe("Payout requests are limited to 1500 KES per day; 500 KES remain today.");
      await requested(m.token, 500);
      expect((await redeem(m.token, 500)).json().error.message).toMatch(/0 KES remain today/);

      expect((await decide(A1.token, first, "rejected")).statusCode).toBe(200);
      await requested(m.token, 1000);
    });
  });

  it("global daily cap over approvals (East Africa day)", async () => {
    const { rows } = await admin.query<{ s: string }>(
      `select coalesce(sum(gross_amount), 0)::text as s from public.redemption_request
        where status in ('processing', 'paid')
          and approved_at >= date_trunc('day', now() at time zone 'Africa/Nairobi') at time zone 'Africa/Nairobi'`,
    );
    const today = Number(rows[0]!.s);
    const p = await payee();
    const q = await payee();
    await fund(p.memberId, 1000);
    await fund(q.memberId, 1000);
    await withRule("payout_controls", { max_per_payout: 1000, max_per_member_day: 1000, max_global_day: today + 1500 }, async () => {
      const a = await requested(p.token, 1000);
      const b = await requested(q.token, 1000);
      expect((await decide(A1.token, a, "processing")).statusCode).toBe(200);
      const capped = await decide(A1.token, b, "processing");
      expect(capped.statusCode).toBe(422);
      expect(capped.json().error.message).toMatch(new RegExp(`^Today's payout limit of ${today + 1500} KES is reached; 500 KES remain\\.`));
    });
  });

  it("legacy requests (no payout snapshot) can only be rejected", async () => {
    const m = await payee();
    await fund(m.memberId, 1000);
    const { rows } = await admin.query<{ id: string }>(
      "insert into public.redemption_request (member_id, points_deducted, fiat_value, currency) values ($1, 500, 500, 'KES') returning id",
      [m.memberId],
    );
    const id = rows[0]!.id;
    const approve = await decide(A1.token, id, "processing");
    expect(approve.statusCode).toBe(422);
    expect(approve.json().error.message).toMatch(/predates payout profiles/);
    expect((await decide(A1.token, id, "rejected")).statusCode).toBe(200);
  });

  it("PUT /v1/rules validates payout_controls and payout_tax (422 with the RPC's message, nothing swapped)", async () => {
    const before = await activeRule("payout_controls");
    const bad = [
      [{ ...(before as object), max_per_payout: 2_000_000 }, /max_per_payout <= max_per_member_day <= max_global_day/],
      [{ ...(before as object), destination_freeze_hours: 12 }, /destination_freeze_hours must be from 24 to 168/],
      [{ ...(before as object), paused: "no" }, /payout_controls must be/],
      [{ ...(before as object), extra: 1 }, /payout_controls must be/],
    ] as const;
    for (const [value, msg] of bad) {
      const res = await call("PUT", "/v1/rules/payout_controls", A1.token, { value });
      expect(res.statusCode, JSON.stringify(value)).toBe(422);
      expect(res.json().error.message).toMatch(msg);
    }
    const tax = await call("PUT", "/v1/rules/payout_tax", A1.token, { value: { withholding_rate: 0.31, threshold: 0 } });
    expect(tax.statusCode).toBe(422);
    expect(tax.json().error.message).toMatch(/withholding_rate must be from 0 to 0.3/);
    expect(await activeRule("payout_controls")).toEqual(before);
  });
});

describe("paying out: reference, tax record, report", () => {
  it("withholding tax: ceil(gross × rate) above the threshold; paid writes the immutable tax record", async () => {
    const m = await payee();
    await fund(m.memberId, 3000);
    let taxed = "";
    let untaxed = "";
    await withRule("payout_tax", { withholding_rate: 0.0333, threshold: 600 }, async () => {
      const a = await redeem(m.token, 1000);
      expect(a.json().data).toMatchObject({ gross_amount: 1000, tax_withheld: 34, net_amount: 966 });
      taxed = a.json().data.request_id;
      const b = await redeem(m.token, 600);
      expect(b.json().data).toMatchObject({ gross_amount: 600, tax_withheld: 0, net_amount: 600 });
      untaxed = b.json().data.request_id;
    });
    // The snapshot is fixed at request time: restoring the rule changes nothing.
    expect((await decide(A1.token, taxed, "processing")).statusCode).toBe(200);
    const reference = ref();
    const paid = await decide(A2.token, taxed, "paid", `  ${reference.toLowerCase()} `);
    expect(paid.statusCode, paid.body).toBe(200);
    expect(paid.json().data).toMatchObject({ status: "paid", payment_reference: reference });

    const { rows } = await admin.query(
      `select member_id, legal_name, currency, gross_amount::float8 as gross, tax_rate::float8 as rate,
              tax_withheld::float8 as tax, net_amount::float8 as net, destination_method, destination_hint,
              payment_reference, approved_by, paid_by
         from public.payout_tax_record where request_id = $1`,
      [taxed],
    );
    expect(rows[0]).toEqual({
      member_id: m.memberId,
      legal_name: "Test Payee",
      currency: "KES",
      gross: 1000,
      rate: 0.0333,
      tax: 34,
      net: 966,
      destination_method: "mpesa",
      destination_hint: `${m.phone.slice(0, 4)}*****${m.phone.slice(-3)}`,
      payment_reference: reference,
      approved_by: A1.memberId,
      paid_by: A2.memberId,
    });

    // Immutable: UPDATE, DELETE and TRUNCATE refused for the owner too; the request row's
    // snapshot and reference are write-once.
    await expectSqlState(admin.query("update public.payout_tax_record set tax_withheld = 0 where request_id = $1", [taxed]), "23001");
    await expectSqlState(admin.query("delete from public.payout_tax_record where request_id = $1", [taxed]), "23001");
    const c = await admin.connect();
    try {
      await c.query("begin");
      await expectSqlState(c.query("truncate public.payout_tax_record"), "23001");
    } finally {
      await c.query("rollback");
      c.release();
    }
    await expectSqlState(admin.query("update public.redemption_request set payment_reference = $2 where id = $1", [taxed, ref()]), "23001");
    await expectSqlState(admin.query("update public.redemption_request set tax_withheld = 0, net_amount = gross_amount where id = $1", [taxed]), "23001");

    // The untaxed request needs its own reference; reusing one is a 409.
    expect((await decide(A1.token, untaxed, "processing")).statusCode).toBe(200);
    const dup = await decide(A2.token, untaxed, "paid", reference);
    expect(dup.statusCode).toBe(409);
    const badRef = await decide(A2.token, untaxed, "paid", "ab#1");
    expect(badRef.statusCode).toBe(422);
    expect(badRef.json().error.message).toMatch(/^Enter the payment reference/);
    expect((await admin.query("select status from public.redemption_request where id = $1", [untaxed])).rows[0]).toEqual({ status: "processing" });
  });

  it("the monthly report lists the month's paid payouts in East Africa Time with per-currency totals", async () => {
    const m = await payee();
    await fund(m.memberId, 1000);
    const id = await requested(m.token, 700);
    await decide(A1.token, id, "processing");
    expect((await decide(A2.token, id, "paid")).statusCode).toBe(200);
    const { rows } = await admin.query<{ month: string }>(
      "select to_char(now() at time zone 'Africa/Nairobi', 'YYYY-MM') as month",
    );
    const month = rows[0]!.month;

    const res = await call("GET", `/v1/admin/payouts/tax-report?month=${month}`, A1.token);
    expect(res.statusCode, res.body).toBe(200);
    const report = res.json().data as {
      month: string;
      records: Array<{ request_id: string; gross_amount: number; tax_withheld: number; net_amount: number; currency: string }>;
      totals: Array<{ currency: string; count: number; gross_amount: number; tax_withheld: number; net_amount: number }>;
    };
    expect(report.month).toBe(month);
    expect(report.records.find((r) => r.request_id === id)).toMatchObject({ gross_amount: 700, net_amount: 700, kra_pin: expect.stringMatching(/^A/) });
    const kes = report.records.filter((r) => r.currency === "KES");
    expect(report.totals.find((x) => x.currency === "KES")).toEqual({
      currency: "KES",
      count: kes.length,
      gross_amount: kes.reduce((s, r) => s + r.gross_amount, 0),
      tax_withheld: kes.reduce((s, r) => s + r.tax_withheld, 0),
      net_amount: kes.reduce((s, r) => s + r.net_amount, 0),
    });

    const empty = await call("GET", "/v1/admin/payouts/tax-report?month=2020-01", A1.token);
    expect(empty.json().data).toMatchObject({ records: [], totals: [] });
    for (const bad of ["2026-13", "2026-1", "26-11", ""]) {
      expect((await call("GET", `/v1/admin/payouts/tax-report?month=${bad}`, A1.token)).statusCode, bad).toBe(400);
    }
  });

  it("members cannot read the tax records, other members' destinations or profiles through PostgREST", async () => {
    const m = await payee();
    const tax = await rest(m.token, "payout_tax_record?select=request_id");
    expect(tax.status).toBe(200);
    expect(tax.body).toEqual([]);
    const dest = await rest(m.token, "payout_destination?select=member_id");
    expect(dest.body).toEqual([{ member_id: m.memberId }]);
    const prof = await rest(m.token, "member_payout_profile?select=member_id");
    expect(prof.body).toEqual([{ member_id: m.memberId }]);
    const write = await rest(m.token, "rpc/set_payout_destination", {
      method: "POST",
      body: JSON.stringify({ p_method: "mpesa", p_phone: "0712345678", p_bank_name: null, p_account_number: null, p_account_name: null }),
    });
    expect(write.status).toBe(403);
    expect(write.body.code).toBe("42501");
  });
});

describe("worker: email.payout_destination_changed", () => {
  beforeEach(async () => {
    await isolateOutbox(admin);
  });

  function worker(sent: EmailMessage[]) {
    const transport: EmailTransport = { name: "mailpit", send: async (m) => (sent.push(m), { id: "stub" }) };
    return createWorker(
      {
        pool: wpool,
        log: createLogger("silent"),
        writebackDisabled: true,
        erp: createErpnextClient(
          { baseUrl: "http://127.0.0.1:9", apiKey: "k", apiSecret: "s", timeoutMs: 500, maxRetries: 0 },
          createCircuitBreaker(5, 60_000),
        ),
        // The seal key is never used by this kind.
        email: { transport, sealKey: null as never, appBaseUrl: "http://localhost:8080/" },
      },
      { batch: 10, leaseSec: 60 },
    );
  }

  it("mails the masked hint and the resume time once; a superseded version completes without sending", async () => {
    const m = await fresh();
    await call("PUT", "/v1/payout-destination", m.token, { method: "mpesa", phone: "0712345678" });
    const sent: EmailMessage[] = [];
    expect(await worker(sent).tick()).toMatchObject({ claimed: 1, done: 1, dead: 0 });
    expect(sent).toHaveLength(1);
    const msg = sent[0]!;
    expect(msg).toMatchObject({
      to: m.email,
      subject: "Your payout destination was changed",
      idempotencyKey: `payout-destination:${m.memberId}:1`,
    });
    expect(msg.text).toContain("2547*****678");
    expect(msg.text).toContain("http://localhost:8080/rewards");
    expect(`${msg.text}${msg.html}`).not.toContain("254712345678");

    // Two quick changes: only the latest version is mailed.
    await call("PUT", "/v1/payout-destination", m.token, { method: "mpesa", phone: "0712345679" });
    await call("PUT", "/v1/payout-destination", m.token, { method: "mpesa", phone: "0712345670" });
    const later: EmailMessage[] = [];
    expect(await worker(later).tick()).toMatchObject({ claimed: 2, done: 2, dead: 0 });
    expect(later.map((x) => x.idempotencyKey)).toEqual([`payout-destination:${m.memberId}:3`]);
  });

  it("is sent to suspended members too (a security notice); a member without e-mail dead-letters", async () => {
    const m = await fresh();
    await call("PUT", "/v1/payout-destination", m.token, { method: "mpesa", phone: "0712345678" });
    await admin.query("update public.member set status = 'suspended' where id = $1", [m.memberId]);
    const sent: EmailMessage[] = [];
    expect(await worker(sent).tick()).toMatchObject({ done: 1 });
    expect(sent).toHaveLength(1);

    const n = await fresh();
    await call("PUT", "/v1/payout-destination", n.token, { method: "mpesa", phone: "0712345678" });
    await admin.query("update auth.users set email = null where id = $1", [n.authId]);
    await admin.query("update public.member set metadata = metadata - 'email' where id = $1", [n.memberId]);
    const none: EmailMessage[] = [];
    expect(await worker(none).tick()).toMatchObject({ dead: 1 });
    expect(none).toHaveLength(0);
    const { rows } = await admin.query("select last_error from public.outbox_job where dedupe_key = $1", [
      `payout-destination:${n.memberId}:1`,
    ]);
    expect(rows[0]).toEqual({ last_error: "member has no e-mail address" });
  });
});

describe("OpenAPI", () => {
  it("documents the payout routes with their access levels", async () => {
    const doc = (await call("GET", "/v1/openapi.json")).json() as {
      paths: Record<string, Record<string, { "x-access"?: string }>>;
    };
    expect(doc.paths["/v1/payout-profile"]?.["get"]?.["x-access"]).toBe("user");
    expect(doc.paths["/v1/payout-profile"]?.["put"]?.["x-access"]).toBe("active");
    expect(doc.paths["/v1/payout-destination"]?.["put"]?.["x-access"]).toBe("active");
    expect(doc.paths["/v1/admin/payout-profiles"]?.["get"]?.["x-access"]).toBe("admin");
    expect(doc.paths["/v1/payout-profiles/{memberId}/verification"]?.["post"]?.["x-access"]).toBe("admin");
    expect(doc.paths["/v1/admin/payouts/tax-report"]?.["get"]?.["x-access"]).toBe("admin");
  });
});
