import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type pg from "pg";
import { adminPool, createTestMember, loginTestMember, makeApp, postgrest, tokenFor, type TestApp } from "./helpers.js";

/**
 * Phase 4: member lifecycle, sanctions, admin roles and skill vouches. Every
 * target is a fresh member; the deciding admins E1/E2 are fresh members with
 * a member_role row revoked in afterAll, so the seed admin set never changes.
 * Oracles: the RPC semantics (owner-connection reads of member, sanction,
 * member_role) and PostgREST for the vouch read.
 */
const SEED_ADMIN1_MEMBER = "b1111111-1111-4111-b111-111111111111";

let t: TestApp;
let admin: pg.Pool;
type Who = { memberId: string; authId: string; email: string; token: string };
let E1: Who;
let E2: Who;
let partner: string;
const freshAdmins: string[] = [];

async function member(opts: { status?: string } = {}): Promise<Who> {
  const created = await createTestMember(admin, opts);
  return { ...created, token: await loginTestMember(admin, created) };
}
const bare = async (opts: { status?: string } = {}) => createTestMember(admin, opts);

async function makeAdmin(who: { memberId: string }): Promise<void> {
  await admin.query("insert into public.member_role (member_id, role, granted_by) values ($1, 'admin', $2)", [
    who.memberId,
    SEED_ADMIN1_MEMBER,
  ]);
  freshAdmins.push(who.memberId);
}

const call = (method: "GET" | "POST", url: string, token?: string, payload?: unknown) =>
  t.app.inject({
    method,
    url,
    headers: token ? { authorization: `Bearer ${token}` } : {},
    ...(payload === undefined ? {} : { payload: payload as Record<string, unknown> }),
  });

async function status(memberId: string): Promise<string> {
  const { rows } = await admin.query<{ status: string }>("select status from public.member where id = $1", [memberId]);
  return rows[0]!.status;
}
async function sanction(id: string): Promise<{ state: string; decided_by: string | null }> {
  const { rows } = await admin.query<{ state: string; decided_by: string | null }>(
    "select state, decided_by from public.sanction where id = $1",
    [id],
  );
  return rows[0]!;
}
async function liveAdmin(memberId: string): Promise<boolean> {
  const { rows } = await admin.query<{ n: number }>(
    "select count(*)::int as n from public.member_role where member_id = $1 and role = 'admin' and revoked_at is null",
    [memberId],
  );
  return rows[0]!.n > 0;
}

const REASON = "Repeated policy breaches documented";
let unknownRoute: { statusCode: number; body: Record<string, unknown> };

beforeAll(async () => {
  const permissive = { hit: async () => ({ allowed: true, limit: 1000, remaining: 1000, resetSec: 60 }) };
  t = await makeApp({ limiter: permissive });
  admin = adminPool();
  E1 = await member();
  E2 = await member();
  await makeAdmin(E1);
  await makeAdmin(E2);
  partner = await tokenFor("partner");
  const res = await call("POST", `/v1/no-such-route/${randomUUID()}`, partner, {});
  const { request_id: _ignored, ...rest } = res.json().error as Record<string, unknown>;
  unknownRoute = { statusCode: res.statusCode, body: rest };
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
});

/** Non-admins must get exactly the unknown-route 404 (route existence is not revealed). */
async function expectMasked(res: { statusCode: number; json: () => { error: Record<string, unknown> } }) {
  expect(res.statusCode).toBe(unknownRoute.statusCode);
  const { request_id: _ignored, ...rest } = res.json().error;
  expect(rest).toEqual(unknownRoute.body);
}

describe("POST /v1/members/:id/activate", () => {
  it("activates a pending member once; repeat 422 with the RPC message", async () => {
    const p = await bare({ status: "pending" });
    const res = await call("POST", `/v1/members/${p.memberId}/activate`, E1.token);
    expect(res.statusCode).toBe(200);
    expect(res.json().data).toMatchObject({ success: true, member_id: p.memberId, status: "active", activated_by: E1.memberId });
    expect(await status(p.memberId)).toBe("active");

    const again = await call("POST", `/v1/members/${p.memberId}/activate`, E1.token);
    expect(again.statusCode).toBe(422);
    expect(again.json().error.message).toContain("not pending activation");
  });

  it("non-admin → unknown-route 404 and nothing changes; unknown → 404; malformed id → 400", async () => {
    const p = await bare({ status: "pending" });
    await expectMasked(await call("POST", `/v1/members/${p.memberId}/activate`, partner));
    expect(await status(p.memberId)).toBe("pending");
    expect((await call("POST", `/v1/members/${randomUUID()}/activate`, E1.token)).statusCode).toBe(404);
    const bad = await call("POST", "/v1/members/not-a-uuid/activate", E1.token);
    expect(bad.statusCode).toBe(400);
    expect(bad.json().error.issues[0].path).toBe("params.id");
    expect((await call("POST", `/v1/members/${p.memberId}/activate`)).statusCode).toBe(401);
  });
});

describe("flag → suspend → reactivate (maker-checker)", () => {
  it("raiser cannot suspend on their own sanction; another admin can; the suspender cannot reactivate", async () => {
    const target = await bare();
    const flag = await call("POST", `/v1/members/${target.memberId}/flag`, E1.token, { reason: REASON });
    expect(flag.statusCode).toBe(201);
    const sanctionId = flag.json().data.sanction_id as string;
    expect(flag.json().data).toMatchObject({ state: "raised", raised_by: E1.memberId, member_id: target.memberId });

    const selfSuspend = await call("POST", `/v1/members/${target.memberId}/suspend`, E1.token, { reason: REASON });
    expect(selfSuspend.statusCode).toBe(409);
    expect(selfSuspend.json().error.code).toBe("maker_checker");
    expect(await status(target.memberId)).toBe("active");

    const suspend = await call("POST", `/v1/members/${target.memberId}/suspend`, E2.token, { reason: REASON });
    expect(suspend.statusCode).toBe(200);
    expect(suspend.json().data).toMatchObject({
      status: "suspended",
      decided_by: E2.memberId,
      anchored_sanction_id: sanctionId,
    });
    expect(await status(target.memberId)).toBe("suspended");

    const again = await call("POST", `/v1/members/${target.memberId}/suspend`, E1.token, { reason: REASON });
    expect(again.statusCode).toBe(422);
    expect(again.json().error.message).toContain("Only active members can be suspended");

    const ownReactivate = await call("POST", `/v1/members/${target.memberId}/reactivate`, E2.token, { note: REASON });
    expect(ownReactivate.statusCode).toBe(409);
    expect(ownReactivate.json().error.code).toBe("maker_checker");
    expect(await status(target.memberId)).toBe("suspended");

    const reactivate = await call("POST", `/v1/members/${target.memberId}/reactivate`, E1.token, { note: REASON });
    expect(reactivate.statusCode).toBe(200);
    expect(reactivate.json().data).toMatchObject({ status: "active", decided_by: E1.memberId });
    expect(await status(target.memberId)).toBe("active");
  });

  it("400 for a short reason/note or extra keys; non-admin suspend is masked", async () => {
    const target = await bare();
    const short = await call("POST", `/v1/members/${target.memberId}/suspend`, E1.token, { reason: "too short" });
    expect(short.statusCode).toBe(400);
    expect(short.json().error.issues[0].path).toBe("body.reason");
    const extra = await call("POST", `/v1/members/${target.memberId}/suspend`, E1.token, { reason: REASON, status: "x" });
    expect(extra.statusCode).toBe(400);
    const note = await call("POST", `/v1/members/${target.memberId}/reactivate`, E1.token, { reason: REASON });
    expect(note.statusCode).toBe(400);
    expect(note.json().error.issues[0].path).toBe("body.note");
    await expectMasked(await call("POST", `/v1/members/${target.memberId}/suspend`, partner, { reason: REASON }));
    expect(await status(target.memberId)).toBe("active");
  });
});

describe("suspension voids and reinstatement (20261112000000)", () => {
  /** A pending event for `actorId`, signed by E1 then E2 through the gateway (real mint). */
  async function confirmedEvent(actorId: string, amount: number): Promise<string> {
    const { rows } = await admin.query<{ id: string }>(
      `insert into public.value_event (actor_id, amount, currency, status, metadata)
       values ($1, $2, 'KES', 'pending_confirmation', jsonb_build_object('erpnext_deal_id', $3::text))
       returning id`,
      [actorId, amount, `MEMBER-ACTIONS-${randomUUID()}`],
    );
    const id = rows[0]!.id;
    expect((await call("POST", `/v1/value-events/${id}/approvals`, E1.token)).statusCode).toBe(200);
    const second = await call("POST", `/v1/value-events/${id}/approvals`, E2.token);
    expect(second.statusCode).toBe(200);
    expect(second.json().data).toMatchObject({ fully_confirmed: true, reward_shares_created: 1 });
    return id;
  }
  async function shareOf(eventId: string, recipientId: string): Promise<{ status: string; payable_at: string }> {
    const { rows } = await admin.query<{ status: string; payable_at: string }>(
      "select status, payable_at::text from public.reward_share where value_event_id = $1 and recipient_id = $2",
      [eventId, recipientId],
    );
    return rows[0]!;
  }

  it("voids unmatured shares on suspension, mints voided while suspended, reinstates only the latest suspension's voids", async () => {
    const m = await member();
    const x = await bare();
    await admin.query("insert into public.backing (backer_id, backed_id) values ($1, $2)", [m.memberId, x.memberId]);

    const ev1 = await confirmedEvent(x.memberId, 100);
    const first = await shareOf(ev1, m.memberId);
    expect(first.status).toBe("accrued");
    expect(Date.parse(first.payable_at)).toBeGreaterThan(Date.now() + 5 * 86_400_000); // ≥ 1 business week ahead

    const s1 = await call("POST", `/v1/members/${m.memberId}/suspend`, E1.token, { reason: REASON });
    expect(s1.statusCode).toBe(200);
    expect(s1.json().data).toMatchObject({ status: "suspended", voided_shares: 1, voided_amount: 70 });
    expect((await shareOf(ev1, m.memberId)).status).toBe("voided");

    const r1 = await call("POST", `/v1/members/${m.memberId}/reactivate`, E2.token, { note: REASON });
    expect(r1.statusCode).toBe(200);
    expect(r1.json().data).toMatchObject({ status: "active", reinstated_shares: 0 });
    expect((await shareOf(ev1, m.memberId)).status).toBe("voided");

    const ev2 = await confirmedEvent(x.memberId, 100);
    const s2 = await call("POST", `/v1/members/${m.memberId}/suspend`, E1.token, { reason: REASON });
    expect(s2.json().data).toMatchObject({ voided_shares: 1, voided_amount: 70 });
    const ev3 = await confirmedEvent(x.memberId, 50); // confirmed while m is suspended
    expect((await shareOf(ev3, m.memberId)).status).toBe("voided");

    const r2 = await call("POST", `/v1/members/${m.memberId}/reactivate`, E2.token, { note: REASON, reinstate_shares: true });
    expect(r2.statusCode).toBe(200);
    expect(r2.json().data).toMatchObject({ status: "active", reinstated_shares: 2, reinstated_amount: 105 });
    expect((await shareOf(ev1, m.memberId)).status).toBe("voided"); // decided by the first reactivation
    expect((await shareOf(ev2, m.memberId)).status).toBe("reinstated");
    expect((await shareOf(ev3, m.memberId)).status).toBe("reinstated");

    const rewards = await call("GET", "/v1/rewards", m.token);
    expect(rewards.statusCode).toBe(200);
    const rows = rewards.json().data.rewards as Record<string, unknown>[];
    expect(rows).toHaveLength(3);
    expect(rows.every((r) => r["liquid_standing"] === 0 && r["maturing_balance"] === 105 && r["share_available"] === false)).toBe(true);
    expect(rows.every((r) => typeof r["share_payable_at"] === "string")).toBe(true);
    const view = (await postgrest(m.token, "my_rewards?select=maturing_balance,liquid_standing&limit=1")) as Record<string, unknown>[];
    expect(view[0]).toEqual({ maturing_balance: 105, liquid_standing: 0 });
  });

  it("reinstate_shares must be a boolean (400 body.reinstate_shares)", async () => {
    const target = await bare({ status: "suspended" });
    const res = await call("POST", `/v1/members/${target.memberId}/reactivate`, E1.token, { note: REASON, reinstate_shares: "yes" });
    expect(res.statusCode).toBe(400);
    expect(res.json().error.issues[0].path).toBe("body.reinstate_shares");
    expect(await status(target.memberId)).toBe("suspended");
  });
});

describe("POST /v1/members/:id/flag", () => {
  it("any active member may flag once; duplicate open sanction 409; self 409; suspended caller 403", async () => {
    const flagger = await member();
    const target = await bare();
    const first = await call("POST", `/v1/members/${target.memberId}/flag`, flagger.token, { reason: REASON });
    expect(first.statusCode).toBe(201);
    expect(first.json().data.raised_by).toBe(flagger.memberId);

    const dup = await call("POST", `/v1/members/${target.memberId}/flag`, flagger.token, { reason: REASON });
    expect(dup.statusCode).toBe(409);
    expect(dup.json().error.code).toBe("conflict");

    const self = await call("POST", `/v1/members/${flagger.memberId}/flag`, flagger.token, { reason: REASON });
    expect(self.statusCode).toBe(409);

    const suspended = await member({ status: "suspended" });
    const other = await bare();
    expect((await call("POST", `/v1/members/${other.memberId}/flag`, suspended.token, { reason: REASON })).statusCode).toBe(403);
    expect((await call("POST", `/v1/members/${randomUUID()}/flag`, flagger.token, { reason: REASON })).statusCode).toBe(404);

    const pendingTarget = await bare({ status: "pending" });
    const inactive = await call("POST", `/v1/members/${pendingTarget.memberId}/flag`, flagger.token, { reason: REASON });
    expect(inactive.statusCode).toBe(422);
    expect(inactive.json().error.message).toContain("only be raised against active members");
  });
});

describe("POST /v1/sanctions/:id/decision", () => {
  it("another admin decides; the raiser gets 409 maker_checker; decided → 422", async () => {
    const target = await bare();
    const flag = await call("POST", `/v1/members/${target.memberId}/flag`, E1.token, { reason: REASON });
    const id = flag.json().data.sanction_id as string;

    const own = await call("POST", `/v1/sanctions/${id}/decision`, E1.token, { uphold: true });
    expect(own.statusCode).toBe(409);
    expect(own.json().error.code).toBe("maker_checker");
    expect((await sanction(id)).state).toBe("raised");

    await expectMasked(await call("POST", `/v1/sanctions/${id}/decision`, partner, { uphold: true }));

    const ok = await call("POST", `/v1/sanctions/${id}/decision`, E2.token, { uphold: false });
    expect(ok.statusCode).toBe(200);
    expect(ok.json().data).toEqual({ success: true, sanction_id: id, state: "dismissed", decided_by: E2.memberId });
    expect(await sanction(id)).toEqual({ state: "dismissed", decided_by: E2.memberId });

    const again = await call("POST", `/v1/sanctions/${id}/decision`, E2.token, { uphold: true });
    expect(again.statusCode).toBe(422);
    expect(again.json().error.message).toContain("already been decided");
  });

  it("member-raised sanction upheld by an admin; unknown 404; body validation 400", async () => {
    const flagger = await member();
    const target = await bare();
    const id = (await call("POST", `/v1/members/${target.memberId}/flag`, flagger.token, { reason: REASON })).json().data
      .sanction_id as string;
    const res = await call("POST", `/v1/sanctions/${id}/decision`, E1.token, { uphold: true });
    expect(res.statusCode).toBe(200);
    expect(res.json().data.state).toBe("upheld");

    expect((await call("POST", `/v1/sanctions/${randomUUID()}/decision`, E1.token, { uphold: true })).statusCode).toBe(404);
    const missing = await call("POST", `/v1/sanctions/${id}/decision`, E1.token, {});
    expect(missing.statusCode).toBe(400);
    expect(missing.json().error.issues[0].path).toBe("body.uphold");
    expect((await call("POST", `/v1/sanctions/${id}/decision`, E1.token, { uphold: "yes" })).statusCode).toBe(400);
  });
});

describe("POST /v1/members/:id/revoke", () => {
  it("revokes once; self and live admins 409; pending 422", async () => {
    const target = await bare();
    const res = await call("POST", `/v1/members/${target.memberId}/revoke`, E1.token, { reason: REASON });
    expect(res.statusCode).toBe(200);
    expect(res.json().data).toMatchObject({ status: "revoked", decided_by: E1.memberId });
    expect(await status(target.memberId)).toBe("revoked");
    expect((await call("POST", `/v1/members/${target.memberId}/revoke`, E1.token, { reason: REASON })).statusCode).toBe(422);

    const self = await call("POST", `/v1/members/${E1.memberId}/revoke`, E1.token, { reason: REASON });
    expect(self.statusCode).toBe(409);
    expect(await status(E1.memberId)).toBe("active");

    const liveAdminTarget = await bare();
    await makeAdmin(liveAdminTarget);
    expect((await call("POST", `/v1/members/${liveAdminTarget.memberId}/revoke`, E1.token, { reason: REASON })).statusCode).toBe(
      409,
    );
    expect(await status(liveAdminTarget.memberId)).toBe("active");

    const pending = await bare({ status: "pending" });
    expect((await call("POST", `/v1/members/${pending.memberId}/revoke`, E1.token, { reason: REASON })).statusCode).toBe(422);
  });
});

describe("admin role grant / revoke", () => {
  it("grant (idempotent) makes the member an admin at the gateway; revoke takes it away", async () => {
    const g = await member();
    freshAdmins.push(g.memberId); // cleanup even if an assertion fails midway
    await expectMasked(await call("GET", "/v1/members?limit=1", g.token));

    const grant = await call("POST", `/v1/members/${g.memberId}/admin-role`, E1.token);
    expect(grant.statusCode).toBe(200);
    expect(grant.json().data).toMatchObject({ success: true, member_id: g.memberId, role: "admin", granted_by: E1.memberId });
    expect(await liveAdmin(g.memberId)).toBe(true);
    expect((await call("GET", "/v1/members?limit=1", g.token)).statusCode).toBe(200);
    expect((await call("POST", `/v1/members/${g.memberId}/admin-role`, E1.token)).statusCode).toBe(200);

    const revoke = await call("POST", `/v1/members/${g.memberId}/admin-role/revoke`, E2.token);
    expect(revoke.statusCode).toBe(200);
    expect(revoke.json().data).toMatchObject({ member_id: g.memberId, revoked_by: E2.memberId });
    expect(revoke.json().data.remaining_admins).toBeGreaterThanOrEqual(2);
    expect(await liveAdmin(g.memberId)).toBe(false);
    await expectMasked(await call("GET", "/v1/members?limit=1", g.token));

    // Not an admin any more → 404 (P0002).
    expect((await call("POST", `/v1/members/${g.memberId}/admin-role/revoke`, E2.token)).statusCode).toBe(404);
  });

  it("own role 409 both ways; inactive target 422; non-admin masked", async () => {
    expect((await call("POST", `/v1/members/${E1.memberId}/admin-role`, E1.token)).statusCode).toBe(409);
    expect((await call("POST", `/v1/members/${E1.memberId}/admin-role/revoke`, E1.token)).statusCode).toBe(409);
    expect(await liveAdmin(E1.memberId)).toBe(true);

    const pending = await bare({ status: "pending" });
    const res = await call("POST", `/v1/members/${pending.memberId}/admin-role`, E1.token);
    expect(res.statusCode).toBe(422);
    expect(await liveAdmin(pending.memberId)).toBe(false);

    const target = await bare();
    await expectMasked(await call("POST", `/v1/members/${target.memberId}/admin-role`, partner));
    expect(await liveAdmin(target.memberId)).toBe(false);
    await expectMasked(await call("POST", `/v1/members/${E1.memberId}/admin-role/revoke`, partner));
    expect(await liveAdmin(E1.memberId)).toBe(true);
  });
});

describe("skill vouches", () => {
  it("backer vouches for a backed member; GET matches PostgREST get_skill_vouches", async () => {
    const backer = await member();
    const backed = await member();
    await admin.query("insert into public.backing (backer_id, backed_id) values ($1, $2)", [backer.memberId, backed.memberId]);

    const res = await call("POST", `/v1/members/${backed.memberId}/vouches`, backer.token, { skill: "Sales" });
    expect(res.statusCode).toBe(201);
    expect(res.json().data).toEqual({ success: true, member_id: backed.memberId, skill: "Sales" });

    const list = await call("GET", `/v1/members/${backed.memberId}/vouches`, backer.token);
    expect(list.statusCode).toBe(200);
    const vouches = list.json().data.vouches as { skill: string; vouched_by_member_id: string }[];
    expect(vouches).toHaveLength(1);
    expect(vouches[0]).toMatchObject({ skill: "Sales", vouched_by_member_id: backer.memberId });
    const oracle = await postgrest(backer.token, "rpc/get_skill_vouches", {
      method: "POST",
      body: JSON.stringify({ p_member_id: backed.memberId }),
    });
    expect(vouches).toEqual(oracle);

    // The vouched member sees their own vouches too.
    expect((await call("GET", `/v1/members/${backed.memberId}/vouches`, backed.token)).json().data.vouches).toEqual(oracle);
  });

  it("self 409, unsupported skill 422, stranger 403 both ways, suspended voucher 403, 400 shape", async () => {
    const backer = await member();
    const backed = await bare();
    await admin.query("insert into public.backing (backer_id, backed_id) values ($1, $2)", [backer.memberId, backed.memberId]);

    expect((await call("POST", `/v1/members/${backer.memberId}/vouches`, backer.token, { skill: "Sales" })).statusCode).toBe(409);

    const bad = await call("POST", `/v1/members/${backed.memberId}/vouches`, backer.token, { skill: "Juggling" });
    expect(bad.statusCode).toBe(422);
    expect(bad.json().error.message).toBe("Unsupported skill");

    const stranger = await member();
    expect((await call("POST", `/v1/members/${backed.memberId}/vouches`, stranger.token, { skill: "Sales" })).statusCode).toBe(403);
    expect((await call("GET", `/v1/members/${backed.memberId}/vouches`, stranger.token)).statusCode).toBe(403);

    // The RPC does not check the caller's own status; the gateway's `active` gate does.
    // (backing_backed_id_key: one backer per member, so a second backed member.)
    const suspendedBacker = await member({ status: "suspended" });
    const backedBySuspended = await bare();
    await admin.query("insert into public.backing (backer_id, backed_id) values ($1, $2)", [
      suspendedBacker.memberId,
      backedBySuspended.memberId,
    ]);
    expect(
      (await call("POST", `/v1/members/${backedBySuspended.memberId}/vouches`, suspendedBacker.token, { skill: "Sales" }))
        .statusCode,
    ).toBe(403);
    const { rows: none } = await admin.query<{ n: number }>(
      "select count(*)::int as n from public.skill_vouch where member_id = $1",
      [backedBySuspended.memberId],
    );
    expect(none[0]!.n).toBe(0);

    const missing = await call("POST", `/v1/members/${backed.memberId}/vouches`, backer.token, {});
    expect(missing.statusCode).toBe(400);
    expect(missing.json().error.issues[0].path).toBe("body.skill");

    const { rows } = await admin.query<{ n: number }>("select count(*)::int as n from public.skill_vouch where member_id = $1", [
      backed.memberId,
    ]);
    expect(rows[0]!.n).toBe(0);
  });
});

describe("OpenAPI", () => {
  it("documents every new route with its access level", async () => {
    const spec = (await call("GET", "/v1/openapi.json")).json() as {
      paths: Record<string, Record<string, { "x-access": string }>>;
    };
    const expected: [string, string, string][] = [
      ["/v1/members/{id}/activate", "post", "admin"],
      ["/v1/members/{id}/suspend", "post", "admin"],
      ["/v1/members/{id}/reactivate", "post", "admin"],
      ["/v1/members/{id}/revoke", "post", "admin"],
      ["/v1/members/{id}/flag", "post", "active"],
      ["/v1/sanctions/{id}/decision", "post", "admin"],
      ["/v1/members/{id}/admin-role", "post", "admin"],
      ["/v1/members/{id}/admin-role/revoke", "post", "admin"],
      ["/v1/members/{id}/vouches", "get", "user"],
      ["/v1/members/{id}/vouches", "post", "active"],
    ];
    for (const [path, method, access] of expected) {
      expect(spec.paths[path]?.[method]?.["x-access"], `${method} ${path}`).toBe(access);
    }
  });
});
