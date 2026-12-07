import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type pg from "pg";
import {
  ANON_KEY,
  adminPool,
  createTestMember,
  eventually,
  loginTestMember,
  makeApp,
  postgrest,
  readyForPayout,
  testEnv,
  type TestApp,
} from "./helpers.js";
import { canonicalJson, requestHash } from "../src/plugins/idempotency.js";

/**
 * Phase 4 + payouts stage 1 (20261118000000): redemption routes. Balances are
 * funded only on fresh members (one confirmed event + one payable L1 share per
 * `fund` call), and the two deciding admins are fresh members with a
 * member_role row that is revoked again in afterAll — seed balances and the
 * seed admin set never change. Every member made by `member()` has a verified
 * payout profile and an M-Pesa destination past the freeze (`readyForPayout`):
 * these tests cover the balance gate, idempotency and the decision lifecycle;
 * the payout gates themselves (KYC, freeze, caps, pause, tax) are in
 * payouts.test.ts.
 *
 * Most tests use a permissive limiter (the redemption bucket is 3/min); the
 * bucket itself is tested on a second app with the real Redis limiter.
 */
const SEED_ADMIN1_MEMBER = "b1111111-1111-4111-b111-111111111111";
const MPESA = { method: "mpesa", phone: "+254700000001" } as const;
const ref = () => `QX${randomUUID().replace(/-/g, "").slice(0, 12).toUpperCase()}`;

let t: TestApp;
let limited: TestApp;
let admin: pg.Pool;
type Who = { memberId: string; authId: string; email: string; token: string };
let E1: Who; // admin, also requests payouts (self-decision tests)
let E2: Who; // admin, the checker
const freshAdmins: string[] = [];

async function member(opts: { status?: string } = {}): Promise<Who> {
  const created = await createTestMember(admin, opts);
  await readyForPayout(admin, created.memberId);
  return { ...created, token: await loginTestMember(admin, created) };
}

/** Gives `memberId` `amount` payable points through a fresh backed actor. */
async function fund(memberId: string, amount: number): Promise<void> {
  const actor = await createTestMember(admin);
  await admin.query("insert into public.backing (backer_id, backed_id) values ($1, $2)", [memberId, actor.memberId]);
  const { rows } = await admin.query<{ id: string }>(
    `insert into public.value_event (actor_id, amount, currency, status, approver_1_id, approver_2_id, metadata)
     values ($1, $2, 'KES', 'confirmed', 'b1111111-1111-4111-b111-111111111111', 'b2222222-2222-4222-b222-222222222222',
             jsonb_build_object('erpnext_deal_id', $3::text, 'description', 'redemption test'))
     returning id`,
    [actor.memberId, amount, `REDEEM-TEST-${randomUUID()}`],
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

function request(app: TestApp, token: string | undefined, body: unknown, key: string | null = randomUUID()) {
  return app.app.inject({
    method: "POST",
    url: "/v1/redemptions",
    headers: {
      ...(token ? { authorization: `Bearer ${token}` } : {}),
      ...(key === null ? {} : { "idempotency-key": key }),
    },
    payload: body as Record<string, unknown>,
  });
}
const redeem = (token: string | undefined, body: unknown, key: string | null = randomUUID()) => request(t, token, body, key);

const call = (method: "GET" | "POST", url: string, token?: string, payload?: unknown) =>
  t.app.inject({
    method,
    url,
    headers: token ? { authorization: `Bearer ${token}` } : {},
    ...(payload === undefined ? {} : { payload: payload as Record<string, unknown> }),
  });

/** `paid` gets a fresh payment reference unless one is given. */
const decide = (token: string, id: string, status: string, reason?: string, paymentReference?: string) =>
  call("POST", `/v1/redemptions/${id}/decision`, token, {
    status,
    ...(reason ? { reason } : {}),
    ...(status === "paid" ? { payment_reference: paymentReference ?? ref() } : {}),
  });

async function liquid(token: string): Promise<number> {
  const res = await call("GET", "/v1/rewards?limit=1", token);
  expect(res.statusCode).toBe(200);
  return (res.json().data.rewards[0]?.liquid_standing as number | undefined) ?? 0;
}

/** Independent oracle: the §5.4 formula over the raw tables (owner connection). */
async function oracle(memberId: string): Promise<number> {
  const { rows } = await admin.query<{ b: string }>(
    `select ((select coalesce(sum(amount), 0) from public.reward_share where recipient_id = $1
               and (status = 'payable' or (status in ('accrued', 'reinstated') and payable_at <= now())))
           - (select coalesce(sum(points_deducted), 0) from public.redemption_request
               where member_id = $1 and status in ('pending', 'processing', 'paid')))::text as b`,
    [memberId],
  );
  return Number(rows[0]!.b);
}

async function rows(memberId: string): Promise<{ id: string; status: string; points: number }[]> {
  const { rows: r } = await admin.query<{ id: string; status: string; points: string }>(
    "select id, status, points_deducted::text as points from public.redemption_request where member_id = $1 order by created_at, id",
    [memberId],
  );
  return r.map((x) => ({ id: x.id, status: x.status, points: Number(x.points) }));
}

beforeAll(async () => {
  const permissive = { hit: async () => ({ allowed: true, limit: 1000, remaining: 1000, resetSec: 60 }) };
  t = await makeApp({ limiter: permissive });
  limited = await makeApp();
  admin = adminPool();
  E1 = await member();
  E2 = await member();
  await makeAdmin(E1);
  await makeAdmin(E2);
});
afterAll(async () => {
  if (freshAdmins.length > 0) {
    await admin.query(
      "update public.member_role set revoked_at = now(), revoked_by = $2 where member_id = any($1::uuid[]) and revoked_at is null",
      [freshAdmins, SEED_ADMIN1_MEMBER],
    );
  }
  await admin.end();
  await t.close();
  await limited.close();
});

describe("POST /v1/redemptions", () => {
  it("201: pending request with the money snapshot and a masked destination, no payout PII; balance drops", async () => {
    const m = await member();
    await fund(m.memberId, 1000);
    expect(await liquid(m.token)).toBe(1000);

    const res = await redeem(m.token, { request_amount: 600 });
    expect(res.statusCode).toBe(201);
    expect(res.headers["idempotent-replayed"]).toBeUndefined();
    const data = res.json().data;
    expect(data).toMatchObject({
      success: true,
      request_amount: 600,
      points_deducted: 600,
      fiat_value: 600,
      currency: "KES",
      status: "pending",
      gross_amount: 600,
      tax_withheld: 0,
      net_amount: 600,
    });
    expect(data.destination_hint).toMatch(/^2547\*{5}[0-9]{3}$/);

    const { rows: stored } = await admin.query(
      `select metadata, member_id, destination_method, destination_hint, destination_version,
              gross_amount::float8 as gross, tax_rate::float8 as rate, tax_withheld::float8 as tax,
              net_amount::float8 as net, approved_by, payment_reference
         from public.redemption_request where id = $1`,
      [data.request_id],
    );
    expect(stored[0]).toEqual({
      metadata: {},
      member_id: m.memberId,
      destination_method: "mpesa",
      destination_hint: data.destination_hint,
      destination_version: 1,
      gross: 600,
      rate: 0,
      tax: 0,
      net: 600,
      approved_by: null,
      payment_reference: null,
    });
    expect(await liquid(m.token)).toBe(400);
    const view = (await postgrest(m.token, "my_rewards?select=liquid_standing&limit=1")) as { liquid_standing: number }[];
    expect(view[0]!.liquid_standing).toBe(400);
    expect(await oracle(m.memberId)).toBe(400);
  });

  it("inline payout details are no longer accepted (the saved destination is used): 400, nothing written", async () => {
    const m = await member();
    await fund(m.memberId, 700);
    const res = await redeem(m.token, { request_amount: 500, currency_code: "KES", payout_details: MPESA });
    expect(res.statusCode).toBe(400);
    expect((res.json().error.issues as { path: string }[]).map((i) => i.path)).toContain("body");
    expect(await rows(m.memberId)).toHaveLength(0);
  });

  describe("Idempotency-Key", () => {
    it("same key and body replays the stored 201 without a second deduction", async () => {
      const m = await member();
      await fund(m.memberId, 1000);
      const key = randomUUID();
      const first = await redeem(m.token, { request_amount: 500, currency_code: "KES" }, key);
      expect(first.statusCode).toBe(201);
      // Key order in the body does not matter (canonical hash).
      const again = await redeem(m.token, { currency_code: "KES", request_amount: 500 }, key);
      expect(again.statusCode).toBe(201);
      expect(again.headers["idempotent-replayed"]).toBe("true");
      expect(again.json().data).toEqual(first.json().data);
      expect(await rows(m.memberId)).toHaveLength(1);
      expect(await liquid(m.token)).toBe(500);
    });

    it("same key with a different body → 422 idempotency_key_reuse, nothing written", async () => {
      const m = await member();
      await fund(m.memberId, 2000);
      const key = randomUUID();
      expect((await redeem(m.token, { request_amount: 500 }, key)).statusCode).toBe(201);
      const res = await redeem(m.token, { request_amount: 600 }, key);
      expect(res.statusCode).toBe(422);
      expect(res.json().error.code).toBe("idempotency_key_reuse");
      expect(await rows(m.memberId)).toHaveLength(1);
    });

    it("missing or malformed key → 400 idempotency_key_required, nothing written", async () => {
      const m = await member();
      await fund(m.memberId, 1000);
      for (const key of [null, "short", "has space inside", "x".repeat(256), "ключ-идемпотентности"]) {
        const res = await redeem(m.token, { request_amount: 500 }, key);
        expect(res.statusCode, String(key)).toBe(400);
        expect(res.json().error.code).toBe("idempotency_key_required");
      }
      expect(await rows(m.memberId)).toHaveLength(0);
    });

    it("keys are per caller: another member's identical key executes independently", async () => {
      const [a, b] = [await member(), await member()];
      await fund(a.memberId, 600);
      await fund(b.memberId, 600);
      const key = randomUUID();
      const ra = await redeem(a.token, { request_amount: 500 }, key);
      const rb = await redeem(b.token, { request_amount: 500 }, key);
      expect([ra.statusCode, rb.statusCode]).toEqual([201, 201]);
      expect(rb.headers["idempotent-replayed"]).toBeUndefined();
      expect(rb.json().data.request_id).not.toBe(ra.json().data.request_id);
    });

    it("a failed request leaves no key behind: the retry with the same key executes", async () => {
      const m = await member();
      await fund(m.memberId, 500);
      const key = randomUUID();
      const body = { request_amount: 800 };
      const fail = await redeem(m.token, body, key);
      expect(fail.statusCode).toBe(422);
      expect(fail.json().error.message).toMatch(/Insufficient available balance/);
      const { rows: keys } = await admin.query("select 1 from public.gateway_idempotency_key where auth_id = $1", [m.authId]);
      expect(keys).toHaveLength(0);
      await fund(m.memberId, 500);
      const ok = await redeem(m.token, body, key);
      expect(ok.statusCode).toBe(201);
      expect(ok.headers["idempotent-replayed"]).toBeUndefined();
    });

    it("10 parallel requests with one key → one redemption, every response the same request", async () => {
      const m = await member();
      await fund(m.memberId, 5000);
      const key = randomUUID();
      const res = await Promise.all(Array.from({ length: 10 }, () => redeem(m.token, { request_amount: 500 }, key)));
      expect(res.map((r) => r.statusCode)).toEqual(Array(10).fill(201));
      expect(new Set(res.map((r) => r.json().data.request_id)).size).toBe(1);
      expect(res.filter((r) => r.headers["idempotent-replayed"] === "true")).toHaveLength(9);
      expect(await rows(m.memberId)).toHaveLength(1);
      expect(await oracle(m.memberId)).toBe(4500);
    });
  });

  it("concurrency: 6 parallel requests of 500 against 1000 → exactly 2 succeed, balance never negative", async () => {
    const m = await member();
    await fund(m.memberId, 1000);
    const res = await Promise.all(Array.from({ length: 6 }, () => redeem(m.token, { request_amount: 500 })));
    const codes = res.map((r) => r.statusCode).sort();
    expect(codes).toEqual([201, 201, 422, 422, 422, 422]);
    for (const r of res.filter((x) => x.statusCode === 422)) {
      expect(r.json().error.message).toMatch(/Insufficient available balance/);
    }
    expect(await rows(m.memberId)).toHaveLength(2);
    expect(await oracle(m.memberId)).toBe(0);
    expect(await liquid(m.token)).toBe(0);
  });

  it("RPC rules pass through as 422 with the RPC's message (minimum, currency, whole units)", async () => {
    const m = await member();
    await fund(m.memberId, 1000);
    const min = await redeem(m.token, { request_amount: 100 });
    expect(min.statusCode).toBe(422);
    expect(min.json().error.message).toMatch(/minimum/i);
    const cur = await redeem(m.token, { request_amount: 500, currency_code: "USD" });
    expect(cur.statusCode).toBe(422);
    expect(cur.json().error.message).toMatch(/currency/i);
    const frac = await redeem(m.token, { request_amount: 500.5 });
    expect(frac.statusCode).toBe(422);
    expect(frac.json().error.message).toMatch(/whole KES/);
    expect(await rows(m.memberId)).toHaveLength(0);
  });

  it("400 with issue paths for invalid bodies; nothing written", async () => {
    const m = await member();
    await fund(m.memberId, 1000);
    const cases: [unknown, string][] = [
      [{}, "body.request_amount"],
      [{ request_amount: -5 }, "body.request_amount"],
      [{ request_amount: 500.00001 }, "body.request_amount"],
      [{ request_amount: "500" }, "body.request_amount"],
      [{ request_amount: 500, currency_code: "K" }, "body.currency_code"],
      [{ request_amount: 500, payout_details: MPESA }, "body"],
      [{ request_amount: 500, member_id: E1.memberId }, "body"],
    ];
    for (const [body, path] of cases) {
      const res = await redeem(m.token, body);
      expect(res.statusCode, JSON.stringify(body)).toBe(400);
      const paths = (res.json().error.issues as { path: string }[]).map((i) => i.path);
      expect(paths, JSON.stringify(body)).toContain(path);
    }
    expect(await rows(m.memberId)).toHaveLength(0);
  });

  it("suspended → 403, anonymous → 401", async () => {
    const s = await member({ status: "suspended" });
    await fund(s.memberId, 1000);
    expect((await redeem(s.token, { request_amount: 500 })).statusCode).toBe(403);
    expect((await redeem(undefined, { request_amount: 500 })).statusCode).toBe(401);
    expect(await rows(s.memberId)).toHaveLength(0);
  });

  it("is audited (route pattern + 201)", async () => {
    const m = await member();
    await fund(m.memberId, 600);
    const res = await redeem(m.token, { request_amount: 500 });
    expect(res.statusCode).toBe(201);
    const row = await eventually(async () => {
      const { rows: r } = await admin.query<{ route: string; status: number }>(
        "select route, status_code as status from public.gateway_audit_log where request_id = $1",
        [res.headers["x-request-id"]],
      );
      return r[0];
    });
    expect(row).toEqual({ route: "/v1/redemptions", status: 201 });
  });

  it("redemption bucket: 3/min per caller, then 429 (real limiter)", async () => {
    const m = await member();
    const codes: number[] = [];
    for (let i = 0; i < 4; i++) codes.push((await request(limited, m.token, { request_amount: 1 }, null)).statusCode);
    expect(codes).toEqual([400, 400, 400, 429]);
    const last = await request(limited, m.token, { request_amount: 1 }, null);
    expect(last.headers["retry-after"]).toBeDefined();
  });
});

describe("GET /v1/redemptions (own) and GET /v1/admin/redemptions (queue)", () => {
  let m: Who;
  beforeAll(async () => {
    m = await member();
    await fund(m.memberId, 2000);
    for (const amount of [500, 600]) {
      expect((await redeem(m.token, { request_amount: amount })).statusCode).toBe(201);
    }
  });

  it("own list equals PostgREST with an explicit own filter", async () => {
    const res = await call("GET", "/v1/redemptions", m.token);
    expect(res.statusCode).toBe(200);
    const pg = await postgrest(m.token, "redemption_request?select=*&order=created_at.desc,id.asc");
    expect(res.json().data).toEqual({ redemptions: pg, limit: 50, offset: 0 });
    expect(res.json().data.redemptions).toHaveLength(2);
  });

  it("an admin's own list is own-only, although the admin policy would return everyone's rows", async () => {
    const res = await call("GET", "/v1/redemptions", E2.token);
    expect(res.statusCode).toBe(200);
    expect(res.json().data.redemptions).toEqual([]);
    const everyone = (await postgrest(E2.token, "redemption_request?select=id&limit=5")) as unknown[];
    expect(everyone.length).toBeGreaterThan(0);
  });

  it("admin queue: the request rows equal PostgREST's, total and status filter", async () => {
    const res = await call("GET", "/v1/admin/redemptions?status=pending&limit=5", E2.token);
    expect(res.statusCode).toBe(200);
    const pg = (await postgrest(
      E2.token,
      "redemption_request?select=*&status=eq.pending&order=created_at.desc,id.asc&limit=5",
    )) as Record<string, unknown>[];
    const { rows: n } = await admin.query<{ n: number }>(
      "select count(*)::int as n from public.redemption_request where status = 'pending'",
    );
    const data = res.json().data as { redemptions: Record<string, unknown>[]; total: number; limit: number; offset: number };
    expect({ total: data.total, limit: data.limit, offset: data.offset }).toEqual({ total: n[0]!.n, limit: 5, offset: 0 });
    expect(data.redemptions.map((r) => r["id"])).toEqual(pg.map((r) => r["id"]));
    data.redemptions.forEach((r, i) => expect(r).toMatchObject(pg[i]!));
    expect((await call("GET", "/v1/admin/redemptions?status=bogus", E2.token)).statusCode).toBe(400);
  });

  it("admin queue rows carry the payee's legal name, KRA PIN, KYC status and the full current destination", async () => {
    const res = await call("GET", "/v1/admin/redemptions?status=pending&limit=200", E2.token);
    const mine = (res.json().data.redemptions as Record<string, unknown>[]).filter((r) => r["member_id"] === m.memberId);
    expect(mine).toHaveLength(2);
    expect(mine[0]).toMatchObject({
      legal_name: "Test Payee",
      kyc_status: "verified",
      destination_current: true,
      destination: expect.objectContaining({ method: "mpesa", version: 1, phone: expect.stringMatching(/^2547[0-9]{8}$/) }),
    });
    expect(mine[0]!["kra_pin"]).toMatch(/^A[0-9]{9}[A-Z]$/);
  });

  it("non-admins get the unknown-route 404, field for field", async () => {
    const unknown = await call("GET", "/v1/no-such-route", m.token);
    for (const [method, url, body] of [
      ["GET", "/v1/admin/redemptions", undefined],
      ["POST", `/v1/redemptions/${randomUUID()}/decision`, { status: "processing" }],
    ] as const) {
      const res = await call(method, url, m.token, body);
      expect(res.statusCode, url).toBe(404);
      const { request_id: _a, ...a } = res.json().error;
      const { request_id: _b, ...b } = unknown.json().error;
      expect(a).toEqual(b);
      expect(Object.keys(res.json())).toEqual(Object.keys(unknown.json()));
    }
  });
});

describe("POST /v1/redemptions/:id/decision (maker-checker)", () => {
  let m: Who;
  beforeAll(async () => {
    m = await member();
    await fund(m.memberId, 5000);
  });
  const newRequest = async (who: Who, amount = 500): Promise<string> => {
    const res = await redeem(who.token, { request_amount: amount });
    expect(res.statusCode).toBe(201);
    return res.json().data.request_id as string;
  };

  it("pending → processing (the approval) → paid with a reference; a repeat or late rejection is 409", async () => {
    const id = await newRequest(m);
    const p = await decide(E2.token, id, "processing");
    expect(p.statusCode).toBe(200);
    expect(p.json().data).toEqual({ success: true, request_id: id, status: "processing", decided_by: E2.memberId });
    expect((await decide(E2.token, id, "processing")).statusCode).toBe(409);
    const reference = ref();
    const paid = await decide(E2.token, id, "paid", "Sent by M-Pesa", reference.toLowerCase());
    expect(paid.statusCode).toBe(200);
    expect(paid.json().data).toMatchObject({ status: "paid", payment_reference: reference });
    const { rows: r } = await admin.query(
      "select status, decided_by, decided_reason, approved_by, payment_reference from public.redemption_request where id = $1",
      [id],
    );
    expect(r[0]).toEqual({
      status: "paid",
      decided_by: E2.memberId,
      decided_reason: "Sent by M-Pesa",
      approved_by: E2.memberId,
      payment_reference: reference,
    });
    for (const s of ["paid", "rejected", "processing"]) {
      const res = await decide(E2.token, id, s);
      expect(res.statusCode, s).toBe(409);
      expect(res.json().error.code).toBe("conflict");
    }
  });

  it("pending → paid in one step is refused (409): the approval comes first", async () => {
    const id = await newRequest(m);
    const res = await decide(E2.token, id, "paid");
    expect(res.statusCode).toBe(409);
    const { rows: r } = await admin.query("select status, approved_by from public.redemption_request where id = $1", [id]);
    expect(r[0]).toEqual({ status: "pending", approved_by: null });
  });

  it("rejection refunds: the points return to the balance (§5.4)", async () => {
    const before = await liquid(m.token);
    const id = await newRequest(m, 700);
    expect(await liquid(m.token)).toBe(before - 700);
    expect((await decide(E2.token, id, "rejected", "Phone number not registered")).statusCode).toBe(200);
    expect(await liquid(m.token)).toBe(before);
    expect(await oracle(m.memberId)).toBe(before);
  });

  it("an admin cannot decide their own request (409 maker_checker); the other admin can", async () => {
    await fund(E1.memberId, 600);
    const id = await newRequest(E1);
    for (const s of ["processing", "paid", "rejected"]) {
      const res = await decide(E1.token, id, s);
      expect(res.statusCode, s).toBe(409);
      expect(res.json().error.code).toBe("maker_checker");
    }
    const { rows: r } = await admin.query("select status, decided_by from public.redemption_request where id = $1", [id]);
    expect(r[0]).toEqual({ status: "pending", decided_by: null });
    // PostgREST cannot reach the RPC at all (gateway-only guard, 42501).
    const direct = await fetch(`${testEnv().SUPABASE_URL}/rest/v1/rpc/process_redemption_request`, {
      method: "POST",
      headers: { apikey: ANON_KEY, authorization: `Bearer ${E1.token}`, "content-type": "application/json" },
      body: JSON.stringify({ p_request_id: id, p_status: "processing" }),
    });
    expect(direct.status).toBe(403);
    expect(((await direct.json()) as { code: string }).code).toBe("42501");
    expect((await decide(E2.token, id, "processing")).statusCode).toBe(200);
    expect((await decide(E2.token, id, "paid")).statusCode).toBe(200);
  });

  it("two concurrent decisions on one request → exactly one 200, the other 409", async () => {
    const id = await newRequest(m);
    expect((await decide(E2.token, id, "processing")).statusCode).toBe(200);
    const res = await Promise.all([decide(E2.token, id, "paid"), decide(E1.token, id, "rejected")]);
    expect(res.map((r) => r.statusCode).sort()).toEqual([200, 409]);
    const { rows: r } = await admin.query("select status from public.redemption_request where id = $1", [id]);
    expect(["paid", "rejected"]).toContain(r[0]!.status);
  });

  it("unknown id 404; malformed id, bad status, unknown key, missing or misplaced reference 400", async () => {
    expect((await decide(E2.token, randomUUID(), "processing")).statusCode).toBe(404);
    const bad = await call("POST", "/v1/redemptions/not-a-uuid/decision", E2.token, { status: "processing" });
    expect(bad.statusCode).toBe(400);
    expect(bad.json().error.issues[0].path).toBe("params.id");
    const id = await newRequest(m);
    const url = `/v1/redemptions/${id}/decision`;
    expect((await decide(E2.token, id, "pending")).statusCode).toBe(400);
    expect((await call("POST", url, E2.token, { status: "processing", decided_by: E1.memberId })).statusCode).toBe(400);
    expect((await call("POST", url, E2.token, { status: "rejected", reason: "x".repeat(1001) })).statusCode).toBe(400);
    const noRef = await call("POST", url, E2.token, { status: "paid" });
    expect(noRef.statusCode).toBe(400);
    expect(noRef.json().error.issues[0].path).toBe("body.payment_reference");
    const refOnProcessing = await call("POST", url, E2.token, { status: "processing", payment_reference: ref() });
    expect(refOnProcessing.statusCode).toBe(400);
    expect(refOnProcessing.json().error.issues[0].path).toBe("body.payment_reference");
    const { rows: r } = await admin.query("select status from public.redemption_request where id = $1", [id]);
    expect(r[0]!.status).toBe("pending");
  });
});

describe("property: the gate and the display agree after random request/decision sequences", () => {
  // mulberry32 — deterministic, so a failure reproduces with the printed seed.
  const rng = (seed: number) => () => {
    seed = (seed + 0x6d2b79f5) | 0;
    let x = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    x = (x + Math.imul(x ^ (x >>> 7), 61 | x)) ^ x;
    return ((x ^ (x >>> 14)) >>> 0) / 4294967296;
  };

  for (const seed of [7, 1337, 20261109]) {
    it(`seed ${seed}`, async () => {
      const rand = rng(seed);
      const m = await member();
      await fund(m.memberId, 3000);
      for (let step = 0; step < 14; step++) {
        const roll = rand();
        const open = (await rows(m.memberId)).filter((r) => r.status === "pending" || r.status === "processing");
        if (roll < 0.15) {
          await fund(m.memberId, 200 + Math.floor(rand() * 800));
        } else if (roll < 0.6 || open.length === 0) {
          const res = await redeem(m.token, { request_amount: Math.round(450 + rand() * 1000) });
          expect([201, 422], `seed ${seed} step ${step}`).toContain(res.statusCode);
        } else {
          const target = open[Math.floor(rand() * open.length)]!;
          const next =
            target.status === "pending" ? (rand() < 0.6 ? "processing" : "rejected") : rand() < 0.6 ? "paid" : "rejected";
          expect((await decide(E2.token, target.id, next)).statusCode, `seed ${seed} step ${step}`).toBe(200);
        }
        const display = await liquid(m.token);
        expect(display, `seed ${seed} step ${step}`).toBe(await oracle(m.memberId));
        expect(display).toBeGreaterThanOrEqual(0);
      }
      // The gate refuses one unit more than the display shows, and accepts exactly it.
      const display = await liquid(m.token);
      const over = await redeem(m.token, { request_amount: display + 1 });
      expect(over.statusCode).toBe(422);
      if (display >= 500) {
        const exact = await redeem(m.token, { request_amount: display });
        expect(exact.statusCode).toBe(201);
        expect(await liquid(m.token)).toBe(0);
      }
    });
  }
});

describe("request hash", () => {
  it("is independent of key order at every level and drops undefined values", () => {
    const a = { b: 1, a: { d: [{ y: 1, x: 2 }], c: "é" }, u: undefined };
    const b = { a: { c: "é", d: [{ x: 2, y: 1 }] }, b: 1 };
    expect(canonicalJson(a)).toBe('{"a":{"c":"é","d":[{"x":2,"y":1}]},"b":1}');
    expect(requestHash(a)).toBe(requestHash(b));
    expect(requestHash({ request_amount: 500 })).not.toBe(requestHash({ request_amount: 500.5 }));
    expect(requestHash([1, 2])).not.toBe(requestHash([2, 1]));
    expect(requestHash(undefined)).toBe(requestHash(null));
  });
});

describe("database surface", () => {
  it("idempotency functions refuse PostgREST callers (no gateway marker) and the table is not readable", async () => {
    const m = await member();
    const rpc = await fetch(`${testEnv().SUPABASE_URL}/rest/v1/rpc/gateway_idempotency_begin`, {
      method: "POST",
      headers: { apikey: ANON_KEY, authorization: `Bearer ${m.token}`, "content-type": "application/json" },
      body: JSON.stringify({ p_scope: "POST /v1/redemptions", p_key: randomUUID(), p_request_hash: "a".repeat(64) }),
    });
    expect(rpc.status).toBe(403);
    expect(((await rpc.json()) as { code: string }).code).toBe("42501");
    const table = await fetch(`${testEnv().SUPABASE_URL}/rest/v1/gateway_idempotency_key?select=*`, {
      headers: { apikey: ANON_KEY, authorization: `Bearer ${E2.token}` },
    });
    expect([401, 403, 404]).toContain(table.status);
  });

  it("OpenAPI documents access levels, buckets and the required Idempotency-Key", async () => {
    const doc = (await call("GET", "/v1/openapi.json")).json() as {
      paths: Record<
        string,
        Record<
          string,
          {
            "x-access": string;
            "x-rate-limit-buckets": string[];
            "x-idempotency-key"?: string;
            parameters: { name: string; in: string; required: boolean }[];
          }
        >
      >;
    };
    const post = doc.paths["/v1/redemptions"]!["post"]!;
    expect(post["x-access"]).toBe("active");
    expect(post["x-rate-limit-buckets"]).toEqual(["user", "redemption"]);
    expect(post["x-idempotency-key"]).toBe("required");
    expect(post.parameters).toContainEqual(expect.objectContaining({ name: "Idempotency-Key", in: "header", required: true }));
    expect(doc.paths["/v1/redemptions"]!["get"]!["x-access"]).toBe("user");
    expect(doc.paths["/v1/admin/redemptions"]!["get"]!["x-access"]).toBe("admin");
    expect(doc.paths["/v1/redemptions/{id}/decision"]!["post"]!["x-access"]).toBe("admin");
  });
});
