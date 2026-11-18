import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type pg from "pg";
import { adminPool, createTestMember, loginTestMember, makeApp, postgrest, tokenFor, type TestApp } from "./helpers.js";

/**
 * Phase 4: groups. Eligibility lives in request_to_join_group(), decisions in
 * decide_group_membership(); reads ride the table policies. The test creates
 * its own groups (tagged names) and removes them and their memberships in
 * afterAll, so the shared dev catalogue is unchanged afterwards. Deciding
 * admins are fresh members with a member_role row revoked in afterAll.
 */
const SEED_ADMIN1_MEMBER = "b1111111-1111-4111-b111-111111111111";
const TAG = randomUUID().slice(0, 8);

let t: TestApp;
let admin: pg.Pool;
type Who = { memberId: string; authId: string; email: string; token: string };
let E1: Who;
let partner: string;
const freshAdmins: string[] = [];
const groups: Record<"open" | "adminOnly" | "minStanding", string> = { open: "", adminOnly: "", minStanding: "" };

async function member(opts: { status?: string } = {}): Promise<Who> {
  const created = await createTestMember(admin, opts);
  return { ...created, token: await loginTestMember(admin, created) };
}

async function makeGroup(name: string, opts: { adminOnly?: boolean; minStanding?: number } = {}): Promise<string> {
  const { rows } = await admin.query<{ id: string }>(
    `insert into public."group" (name, description, admin_only, min_standing_score)
     values ($1, 'gateway test group', $2, $3) returning id`,
    [`zz-test ${name} ${TAG}`, opts.adminOnly ?? false, opts.minStanding ?? null],
  );
  return rows[0]!.id;
}

const call = (method: "GET" | "POST", url: string, token?: string, payload?: unknown) =>
  t.app.inject({
    method,
    url,
    headers: token ? { authorization: `Bearer ${token}` } : {},
    ...(payload === undefined ? {} : { payload: payload as Record<string, unknown> }),
  });

async function membership(groupId: string, memberId: string) {
  const { rows } = await admin.query<{ id: string; status: string; decided_by: string | null; decided_reason: string | null }>(
    "select id, status, decided_by, decided_reason from public.group_membership where group_id = $1 and member_id = $2",
    [groupId, memberId],
  );
  return rows[0];
}

let unknownRoute: { statusCode: number; body: Record<string, unknown> };

beforeAll(async () => {
  const permissive = { hit: async () => ({ allowed: true, limit: 1000, remaining: 1000, resetSec: 60 }) };
  t = await makeApp({ limiter: permissive });
  admin = adminPool();
  E1 = await member();
  await admin.query("insert into public.member_role (member_id, role, granted_by) values ($1, 'admin', $2)", [
    E1.memberId,
    SEED_ADMIN1_MEMBER,
  ]);
  freshAdmins.push(E1.memberId);
  partner = await tokenFor("partner");
  groups.open = await makeGroup("open");
  groups.adminOnly = await makeGroup("admin-only", { adminOnly: true });
  groups.minStanding = await makeGroup("min-standing", { minStanding: 50 });
  const res = await call("GET", `/v1/no-such-route/${randomUUID()}`, partner);
  const { request_id: _ignored, ...rest } = res.json().error as Record<string, unknown>;
  unknownRoute = { statusCode: res.statusCode, body: rest };
});

afterAll(async () => {
  const ids = Object.values(groups).filter(Boolean);
  await admin.query("delete from public.group_membership where group_id = any($1::uuid[])", [ids]);
  await admin.query('delete from public."group" where id = any($1::uuid[])', [ids]);
  await admin.query(
    "update public.member_role set revoked_at = now(), revoked_by = $2 where member_id = any($1::uuid[]) and revoked_at is null",
    [freshAdmins, SEED_ADMIN1_MEMBER],
  );
  await admin.end();
  await t.close();
});

async function expectMasked(res: { statusCode: number; json: () => { error: Record<string, unknown> } }) {
  expect(res.statusCode).toBe(unknownRoute.statusCode);
  const { request_id: _ignored, ...rest } = res.json().error;
  expect(rest).toEqual(unknownRoute.body);
}

describe("GET /v1/groups", () => {
  it("catalogue equals PostgREST; memberships are the caller's own only (admins too)", async () => {
    const m = await member();
    expect((await call("POST", `/v1/groups/${groups.open}/join-requests`, m.token)).statusCode).toBe(200);
    expect((await call("POST", `/v1/groups/${groups.open}/join-requests`, E1.token)).statusCode).toBe(200);

    const res = await call("GET", "/v1/groups", m.token);
    expect(res.statusCode).toBe(200);
    const data = res.json().data as { groups: unknown[]; memberships: { member_id: string; group_id: string }[] };
    expect(data.groups).toEqual(await postgrest(m.token, "group?select=*&order=created_at.asc,id.asc"));
    expect(data.memberships).toEqual(
      await postgrest(m.token, `group_membership?select=*&member_id=eq.${m.memberId}&order=created_at.asc,id.asc`),
    );
    expect(data.memberships.map((x) => [x.member_id, x.group_id])).toEqual([[m.memberId, groups.open]]);

    // The admin policy would return m's row as well; the route filters to the caller.
    const asAdmin = (await call("GET", "/v1/groups", E1.token)).json().data as { memberships: { member_id: string }[] };
    expect(asAdmin.memberships.length).toBeGreaterThan(0);
    expect(asAdmin.memberships.every((x) => x.member_id === E1.memberId)).toBe(true);

    expect((await call("GET", "/v1/groups")).statusCode).toBe(401);
  });
});

describe("POST /v1/groups/:id/join-requests", () => {
  it("pending → already_requested; rejected → reopened; approved → already_member", async () => {
    const m = await member();
    const first = await call("POST", `/v1/groups/${groups.open}/join-requests`, m.token);
    expect(first.statusCode).toBe(200);
    expect(first.json().data).toEqual({ success: true, status: "pending" });

    const again = await call("POST", `/v1/groups/${groups.open}/join-requests`, m.token);
    expect(again.json().data).toEqual({ success: true, status: "pending", already_requested: true });

    const row = (await membership(groups.open, m.memberId))!;
    const reject = await call("POST", `/v1/group-memberships/${row.id}/decision`, E1.token, {
      action: "reject",
      reason: "Not a fit yet",
    });
    expect(reject.statusCode).toBe(200);
    expect(reject.json().data).toEqual({ success: true, membership_id: row.id, status: "rejected" });
    expect(await membership(groups.open, m.memberId)).toMatchObject({
      status: "rejected",
      decided_by: E1.memberId,
      decided_reason: "Not a fit yet",
    });

    const reopened = await call("POST", `/v1/groups/${groups.open}/join-requests`, m.token);
    expect(reopened.json().data).toEqual({ success: true, status: "pending", reopened: true });
    expect(await membership(groups.open, m.memberId)).toMatchObject({ status: "pending", decided_by: null });

    const approve = await call("POST", `/v1/group-memberships/${row.id}/decision`, E1.token, { action: "approve" });
    expect(approve.statusCode).toBe(200);
    expect(approve.json().data.status).toBe("active");

    const member_ = await call("POST", `/v1/groups/${groups.open}/join-requests`, m.token);
    expect(member_.json().data).toEqual({ success: true, status: "active", already_member: true });
  });

  it("ineligible → 403 without a row; unknown group 404; malformed id 400; anonymous 401", async () => {
    const m = await member();
    expect((await call("POST", `/v1/groups/${groups.adminOnly}/join-requests`, m.token)).statusCode).toBe(403);
    expect(await membership(groups.adminOnly, m.memberId)).toBeUndefined();
    expect((await call("POST", `/v1/groups/${groups.minStanding}/join-requests`, m.token)).statusCode).toBe(403);
    expect(await membership(groups.minStanding, m.memberId)).toBeUndefined();

    const suspended = await member({ status: "suspended" });
    expect((await call("POST", `/v1/groups/${groups.open}/join-requests`, suspended.token)).statusCode).toBe(403);
    expect(await membership(groups.open, suspended.memberId)).toBeUndefined();

    expect((await call("POST", `/v1/groups/${randomUUID()}/join-requests`, m.token)).statusCode).toBe(404);
    const bad = await call("POST", "/v1/groups/nope/join-requests", m.token);
    expect(bad.statusCode).toBe(400);
    expect(bad.json().error.issues[0].path).toBe("params.id");
    expect((await call("POST", `/v1/groups/${groups.open}/join-requests`)).statusCode).toBe(401);
  });
});

describe("admin review queue and decisions", () => {
  it("queue = PostgREST page + names, total = row count, status filter; non-admin masked", async () => {
    const a = await member();
    const b = await member();
    await call("POST", `/v1/groups/${groups.open}/join-requests`, a.token);
    await call("POST", `/v1/groups/${groups.open}/join-requests`, b.token);

    const res = await call("GET", "/v1/admin/group-memberships?limit=200", E1.token);
    expect(res.statusCode).toBe(200);
    const data = res.json().data as {
      memberships: Record<string, unknown>[];
      total: number;
      limit: number;
      offset: number;
    };
    const oracle = (await postgrest(
      E1.token,
      "group_membership?select=*&status=eq.pending&order=created_at.asc,id.asc&limit=200",
    )) as Record<string, unknown>[];
    expect(data.memberships.map(({ group_name: _g, member_full_name: _n, member_email: _e, ...rest }) => rest)).toEqual(
      oracle,
    );
    const { rows } = await admin.query<{ n: number }>(
      "select count(*)::int as n from public.group_membership where status = 'pending'",
    );
    expect(data.total).toBe(rows[0]!.n);
    expect(data).toMatchObject({ limit: 200, offset: 0 });
    const mine = data.memberships.find((x) => x["member_id"] === a.memberId);
    expect(mine).toMatchObject({ group_name: `zz-test open ${TAG}`, member_email: a.email });
    expect(typeof mine?.["member_full_name"]).toBe("string");

    const active = (await call("GET", "/v1/admin/group-memberships?status=active", E1.token)).json().data as {
      memberships: { status: string }[];
    };
    expect(active.memberships.every((x) => x.status === "active")).toBe(true);
    expect((await call("GET", "/v1/admin/group-memberships?status=bogus", E1.token)).statusCode).toBe(400);

    await expectMasked(await call("GET", "/v1/admin/group-memberships", partner));
    await expectMasked(await call("GET", "/v1/admin/group-memberships", a.token));
  });

  it("approve twice → 409; unknown 404; body 400s; non-admin masked and nothing changes", async () => {
    const m = await member();
    await call("POST", `/v1/groups/${groups.open}/join-requests`, m.token);
    const row = (await membership(groups.open, m.memberId))!;

    await expectMasked(await call("POST", `/v1/group-memberships/${row.id}/decision`, partner, { action: "approve" }));
    await expectMasked(await call("POST", `/v1/group-memberships/${row.id}/decision`, m.token, { action: "approve" }));
    expect((await membership(groups.open, m.memberId))!.status).toBe("pending");

    const missing = await call("POST", `/v1/group-memberships/${row.id}/decision`, E1.token, {});
    expect(missing.statusCode).toBe(400);
    expect(missing.json().error.issues[0].path).toBe("body.action");
    expect(
      (await call("POST", `/v1/group-memberships/${row.id}/decision`, E1.token, { action: "maybe" })).statusCode,
    ).toBe(400);
    expect(
      (await call("POST", `/v1/group-memberships/${row.id}/decision`, E1.token, { action: "approve", extra: 1 })).statusCode,
    ).toBe(400);

    expect((await call("POST", `/v1/group-memberships/${row.id}/decision`, E1.token, { action: "approve" })).statusCode).toBe(
      200,
    );
    const twice = await call("POST", `/v1/group-memberships/${row.id}/decision`, E1.token, { action: "reject" });
    expect(twice.statusCode).toBe(409);
    expect((await membership(groups.open, m.memberId))!.status).toBe("active");

    expect(
      (await call("POST", `/v1/group-memberships/${randomUUID()}/decision`, E1.token, { action: "approve" })).statusCode,
    ).toBe(404);
  });
});

describe("OpenAPI", () => {
  it("documents the group routes with their access levels", async () => {
    const spec = (await call("GET", "/v1/openapi.json")).json() as {
      paths: Record<string, Record<string, { "x-access": string }>>;
    };
    const expected: [string, string, string][] = [
      ["/v1/groups", "get", "user"],
      ["/v1/groups/{id}/join-requests", "post", "active"],
      ["/v1/admin/group-memberships", "get", "admin"],
      ["/v1/group-memberships/{id}/decision", "post", "admin"],
    ];
    for (const [path, method, access] of expected) {
      expect(spec.paths[path]?.[method]?.["x-access"], `${method} ${path}`).toBe(access);
    }
  });
});
