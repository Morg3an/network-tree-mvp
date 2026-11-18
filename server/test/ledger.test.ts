import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type pg from "pg";
import {
  adminPool,
  createTestMember,
  eventually,
  loginTestMember,
  makeApp,
  postgrest,
  tokenFor,
  type TestApp,
} from "./helpers.js";

/**
 * Phase 4 slice 1: ledger reads, dual sign-off, rules. Every value is checked
 * against PostgREST with the same token (parity oracle) or against the RPC's
 * own error semantics. Shares are minted only to fresh members
 * (C ← B ← A backing chain) so seed balances never change.
 */
let t: TestApp;
let admin: pg.Pool;
const m: Record<"A" | "B" | "C" | "D", { memberId: string; authId: string; email: string; token: string }> = {} as never;

async function pendingEvent(actorId: string, amount = 1000, status = "pending_confirmation"): Promise<string> {
  const { rows } = await admin.query<{ id: string }>(
    `insert into public.value_event (actor_id, amount, currency, status, metadata)
     values ($1, $2, 'KES', $3, jsonb_build_object('erpnext_deal_id', $4::text, 'description', 'ledger test'))
     returning id`,
    [actorId, amount, status, `LEDGER-TEST-${randomUUID()}`],
  );
  return rows[0]!.id;
}

const call = (method: "GET" | "POST" | "PUT", url: string, token?: string, payload?: unknown) =>
  t.app.inject({
    method,
    url,
    headers: token ? { authorization: `Bearer ${token}` } : {},
    ...(payload === undefined ? {} : { payload: payload as Record<string, unknown> }),
  });

beforeAll(async () => {
  t = await makeApp();
  admin = adminPool();
  for (const k of ["C", "B", "A", "D"] as const) {
    const created = await createTestMember(admin);
    m[k] = { ...created, token: await loginTestMember(admin, created) };
  }
  await admin.query("insert into public.backing (backer_id, backed_id) values ($1, $2), ($2, $3)", [
    m.C.memberId,
    m.B.memberId,
    m.A.memberId,
  ]);
});
afterAll(async () => {
  await admin.end();
  await t.close();
});

describe("POST /v1/value-events/:id/approvals (maker-checker)", () => {
  let ev: string;
  beforeAll(async () => {
    ev = await pendingEvent(m.A.memberId);
  });

  it("the actor and undesignated members are refused (403), nothing is signed", async () => {
    for (const token of [m.A.token, m.B.token]) {
      const res = await call("POST", `/v1/value-events/${ev}/approvals`, token);
      expect(res.statusCode).toBe(403);
      expect(res.json().error.code).toBe("forbidden");
    }
    const { rows } = await admin.query("select 1 from public.value_event_approval where value_event_id = $1", [ev]);
    expect(rows).toHaveLength(0);
  });

  it("first admin signature takes slot 1 and mints nothing; repeating it is idempotent", async () => {
    const admin1 = await tokenFor("admin1");
    const first = await call("POST", `/v1/value-events/${ev}/approvals`, admin1);
    expect(first.statusCode).toBe(200);
    expect(first.json().data).toMatchObject({
      success: true,
      event_id: ev,
      approved_as: "approver_1_id",
      approved_by: "b1111111-1111-4111-b111-111111111111",
      fully_confirmed: false,
      reward_shares_created: 0,
    });
    const again = await call("POST", `/v1/value-events/${ev}/approvals`, admin1);
    expect(again.statusCode).toBe(200);
    expect(again.json().data).toMatchObject({ already_approved: true, fully_confirmed: false, reward_shares_created: 0 });
    const { rows } = await admin.query("select status from public.value_event where id = $1", [ev]);
    expect(rows[0].status).toBe("pending_confirmation");
  });

  it("the second admin confirms and mints L1 70% / L2 30% exactly once", async () => {
    const res = await call("POST", `/v1/value-events/${ev}/approvals`, await tokenFor("admin2"));
    expect(res.statusCode).toBe(200);
    expect(res.json().data).toMatchObject({ approved_as: "approver_2_id", fully_confirmed: true, reward_shares_created: 2 });
    const done = await call("POST", `/v1/value-events/${ev}/approvals`, await tokenFor("admin2"));
    expect(done.json().data).toMatchObject({ fully_confirmed: true, reward_shares_created: 0 });
    const { rows } = await admin.query<{ level: number; recipient_id: string; amount: string; status: string }>(
      "select level, recipient_id, amount::text, status from public.reward_share where value_event_id = $1 order by level",
      [ev],
    );
    expect(rows).toEqual([
      { level: 1, recipient_id: m.B.memberId, amount: "700.0000", status: "accrued" },
      { level: 2, recipient_id: m.C.memberId, amount: "300.0000", status: "accrued" },
    ]);
  });

  it("an audit row records the sign-off route", async () => {
    const row = await eventually(async () => {
      const { rows } = await admin.query(
        `select status_code from public.gateway_audit_log
          where route = '/v1/value-events/:id/approvals' and auth_id = $1 order by occurred_at desc limit 1`,
        ["a2222222-2222-4222-a222-222222222222"],
      );
      return rows[0];
    });
    expect(row.status_code).toBe(200);
  });

  it("two admins signing concurrently confirm once and mint once", async () => {
    const ev2 = await pendingEvent(m.A.memberId, 50);
    const [r1, r2] = await Promise.all([
      call("POST", `/v1/value-events/${ev2}/approvals`, await tokenFor("admin1")),
      call("POST", `/v1/value-events/${ev2}/approvals`, await tokenFor("admin2")),
    ]);
    for (const r of [r1, r2]) {
      // Either both sign, or one loses the slot race (40001 → 409 retryable).
      if (r.statusCode !== 200) {
        expect(r.statusCode).toBe(409);
        expect(r.json().error.retryable).toBe(true);
      }
    }
    const { rows } = await admin.query<{ n: number }>(
      "select count(*)::int as n from public.reward_share where value_event_id = $1",
      [ev2],
    );
    const minted = [r1, r2].reduce((s, r) => s + (r.statusCode === 200 ? (r.json().data.reward_shares_created as number) : 0), 0);
    const both = r1.statusCode === 200 && r2.statusCode === 200;
    expect(rows[0]!.n).toBe(both ? 2 : 0);
    expect(minted).toBe(rows[0]!.n);
  });

  it("rejected events → 409; unknown events → 403 (no existence oracle); malformed ids → 400", async () => {
    const admin1 = await tokenFor("admin1");
    const rejected = await pendingEvent(m.A.memberId, 10, "rejected");
    expect((await call("POST", `/v1/value-events/${rejected}/approvals`, admin1)).statusCode).toBe(409);
    expect((await call("POST", `/v1/value-events/${randomUUID()}/approvals`, admin1)).statusCode).toBe(403);
    const bad = await call("POST", "/v1/value-events/not-a-uuid/approvals", admin1);
    expect(bad.statusCode).toBe(400);
    expect(bad.json().error.issues[0].path).toBe("params.id");
  });

  it("suspended members are refused before the RPC runs; anonymous callers get 401", async () => {
    const suspended = await createTestMember(admin, { status: "suspended" });
    const token = await loginTestMember(admin, suspended);
    const ev3 = await pendingEvent(m.A.memberId, 10);
    expect((await call("POST", `/v1/value-events/${ev3}/approvals`, token)).statusCode).toBe(403);
    expect((await call("POST", `/v1/value-events/${ev3}/approvals`)).statusCode).toBe(401);
  });
});

describe("ledger reads (PostgREST parity)", () => {
  it("GET /v1/rewards equals my_rewards for recipients and actors", async () => {
    for (const k of ["A", "B", "C"] as const) {
      const res = await call("GET", "/v1/rewards?limit=500", m[k].token);
      expect(res.statusCode).toBe(200);
      expect(res.json().data.rewards).toEqual(
        await postgrest(m[k].token, "my_rewards?select=*&order=event_created_at.desc,reward_id.asc&limit=500"),
      );
    }
    const b = (await call("GET", "/v1/rewards", m.B.token)).json().data.rewards as Array<Record<string, unknown>>;
    expect(b.length).toBeGreaterThan(0);
    expect(b.every((r) => r["incoming"] === true && r["level"] === 1)).toBe(true);
    const a = (await call("GET", "/v1/rewards", m.A.token)).json().data.rewards as Array<Record<string, unknown>>;
    expect(a.every((r) => r["incoming"] === false && r["liquid_standing"] === 0)).toBe(true);
  });

  it("GET /v1/value-events: admins see every event, members only their own; status filter and total", async () => {
    const admin1 = await tokenFor("admin1");
    const all = (await call("GET", "/v1/value-events?limit=200", admin1)).json().data;
    expect(all.value_events).toEqual(await postgrest(admin1, "value_event?select=*&order=created_at.desc,id.asc&limit=200"));
    const { rows } = await admin.query<{ n: number }>("select count(*)::int as n from public.value_event");
    expect(all.total).toBe(rows[0]!.n);

    const mine = (await call("GET", "/v1/value-events?limit=200", m.A.token)).json().data;
    expect(mine.value_events).toEqual(await postgrest(m.A.token, "value_event?select=*&order=created_at.desc,id.asc&limit=200"));
    expect(mine.value_events.every((e: { actor_id: string }) => e.actor_id === m.A.memberId)).toBe(true);
    expect((await call("GET", "/v1/value-events", m.D.token)).json().data).toMatchObject({ value_events: [], total: 0 });

    const confirmed = (await call("GET", "/v1/value-events?status=confirmed&limit=200", m.A.token)).json().data;
    expect(confirmed.value_events.length).toBeGreaterThan(0);
    expect(confirmed.value_events.every((e: { status: string }) => e.status === "confirmed")).toBe(true);
    expect((await call("GET", "/v1/value-events?status=bogus", m.A.token)).statusCode).toBe(400);
  });

  it("GET /v1/value-events/:id: parity for the actor; 403 for strangers; 404 for unknown ids", async () => {
    const [ev] = (await postgrest(m.A.token, "value_event?select=id&status=eq.confirmed&limit=1")) as Array<{ id: string }>;
    const res = await call("GET", `/v1/value-events/${ev!.id}`, m.A.token);
    expect(res.statusCode).toBe(200);
    expect(res.json().data).toEqual(
      await postgrest(m.A.token, "rpc/get_value_event_detail", { method: "POST", body: JSON.stringify({ p_event_id: ev!.id }) }),
    );
    expect(res.json().data.approvals).toHaveLength(2);
    expect((await call("GET", `/v1/value-events/${ev!.id}`, m.D.token)).statusCode).toBe(403);
    expect((await call("GET", `/v1/value-events/${randomUUID()}`, m.A.token)).statusCode).toBe(404);
  });

  it("GET /v1/network, /v1/dashboard and /v1/rules equal their RPCs", async () => {
    for (const token of [m.B.token, await tokenFor("partner"), await tokenFor("admin1")]) {
      const rpc = (fn: string) => postgrest(token, `rpc/${fn}`, { method: "POST", body: "{}" });
      expect((await call("GET", "/v1/network", token)).json().data.nodes).toEqual(await rpc("get_network"));
      expect((await call("GET", "/v1/dashboard", token)).json().data).toEqual(await rpc("get_dashboard_summary"));
      expect((await call("GET", "/v1/rules", token)).json().data.rules).toEqual(await rpc("get_active_rules"));
    }
    const nodes = (await call("GET", "/v1/network", m.B.token)).json().data.nodes as Array<{ member_id: string; depth: number }>;
    expect(nodes).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ member_id: m.B.memberId, depth: 0 }),
        expect.objectContaining({ member_id: m.A.memberId, depth: 1 }),
      ]),
    );
  });
});

describe("PUT /v1/rules/:key (admin)", () => {
  it("non-admins get the unknown-route 404", async () => {
    const token = await tokenFor("partner");
    const res = await call("PUT", "/v1/rules/currency_default", token, { value: "USD" });
    const missing = await call("PUT", "/v1/definitely-not-a-route", token, { value: "USD" });
    expect(res.statusCode).toBe(404);
    const strip = (b: { error: Record<string, unknown> }) => ({ ...b.error, request_id: undefined });
    expect(strip(res.json())).toEqual(strip(missing.json()));
  });

  it("an admin re-applies the live value (versioned swap); the active rules are unchanged", async () => {
    const admin1 = await tokenFor("admin1");
    const before = (await call("GET", "/v1/rules", admin1)).json().data.rules as Record<string, unknown>;
    expect(before["score_decay"]).toBeDefined();
    const res = await call("PUT", "/v1/rules/score_decay", admin1, { value: before["score_decay"] });
    expect(res.statusCode).toBe(200);
    expect(res.json().data).toMatchObject({ success: true, key: "score_decay", value: before["score_decay"] });
    expect((await call("GET", "/v1/rules", admin1)).json().data.rules).toEqual(before);
  });

  it("the RPC's validation messages pass through as 422; malformed requests are 400", async () => {
    const admin1 = await tokenFor("admin1");
    const before = (await call("GET", "/v1/rules", admin1)).json().data.rules;

    const lower = await call("PUT", "/v1/rules/currency_default", admin1, { value: "kes" });
    expect(lower.statusCode).toBe(422);
    expect(lower.json().error.message).toMatch(/currency_default must be a 3-10 letter\/digit code/);

    const unknown = await call("PUT", "/v1/rules/no_such_rule", admin1, { value: 1 });
    expect(unknown.statusCode).toBe(422);
    expect(unknown.json().error.message).toMatch(/Unknown rule key/);

    // Non-numeric percentage → 22P02 in the RPC's cast → generic 422 (no DB text).
    const cast = await call("PUT", "/v1/rules/reward_percentages", admin1, { value: { level_1: "SENTINEL", level_2: 0 } });
    expect(cast.statusCode).toBe(422);
    expect(cast.body).not.toContain("SENTINEL");

    const badKey = await call("PUT", "/v1/rules/Bad-Key", admin1, { value: 1 });
    expect(badKey.statusCode).toBe(400);
    expect(badKey.json().error.issues[0].path).toBe("params.key");
    const noValue = await call("PUT", "/v1/rules/currency_default", admin1, {});
    expect(noValue.statusCode).toBe(400);
    expect(noValue.json().error.issues[0].path).toBe("body.value");

    expect((await call("GET", "/v1/rules", admin1)).json().data.rules).toEqual(before);
  });
});

describe("OpenAPI", () => {
  it("documents the ledger routes with their access levels", async () => {
    const doc = (await call("GET", "/v1/openapi.json")).json() as { paths: Record<string, Record<string, { "x-access": string }>> };
    expect(doc.paths["/v1/value-events/{id}/approvals"]?.["post"]?.["x-access"]).toBe("active");
    expect(doc.paths["/v1/rules/{key}"]?.["put"]?.["x-access"]).toBe("admin");
    for (const p of ["/v1/rewards", "/v1/value-events", "/v1/value-events/{id}", "/v1/network", "/v1/dashboard", "/v1/rules"]) {
      expect(doc.paths[p]?.["get"]?.["x-access"]).toBe("user");
    }
  });
});
