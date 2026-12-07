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
let E2: Who;
let partner: string;
const freshAdmins: string[] = [];
const groups: Record<"open" | "adminOnly" | "minStanding", string> = { open: "", adminOnly: "", minStanding: "" };
/** Groups created through POST /v1/groups, removed in afterAll. */
const createdGroups: string[] = [];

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

const call = (method: "GET" | "POST" | "PUT", url: string, token?: string, payload?: unknown) =>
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
  E2 = await member();
  await admin.query("insert into public.member_role (member_id, role, granted_by) values ($1, 'admin', $2)", [
    E2.memberId,
    SEED_ADMIN1_MEMBER,
  ]);
  freshAdmins.push(E2.memberId);
  partner = await tokenFor("partner");
  groups.open = await makeGroup("open");
  groups.adminOnly = await makeGroup("admin-only", { adminOnly: true });
  groups.minStanding = await makeGroup("min-standing", { minStanding: 50 });
  const res = await call("GET", `/v1/no-such-route/${randomUUID()}`, partner);
  const { request_id: _ignored, ...rest } = res.json().error as Record<string, unknown>;
  unknownRoute = { statusCode: res.statusCode, body: rest };
});

afterAll(async () => {
  const ids = [...Object.values(groups).filter(Boolean), ...createdGroups];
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
    const data = res.json().data as {
      groups: { id: string; member_count: number }[];
      memberships: { member_id: string; group_id: string }[];
    };
    const own = new Set(data.memberships.map((x) => x.group_id));
    const oracle = ((await postgrest(m.token, "group?select=*&order=created_at.asc,id.asc")) as {
      id: string;
      archived_at: string | null;
      visibility: string;
    }[]).filter((g) => (g.archived_at === null && g.visibility === "listed") || own.has(g.id));
    expect(data.groups.map(({ member_count: _c, ...g }) => g)).toEqual(oracle);
    const { rows: counts } = await admin.query<{ id: string; n: number }>(
      "select g.id, count(gm.id) filter (where gm.status = 'active')::int as n from public.\"group\" g left join public.group_membership gm on gm.group_id = g.id group by g.id",
    );
    const byId = new Map(counts.map((r) => [r.id, r.n]));
    for (const g of data.groups) expect(g.member_count, g.id).toBe(byId.get(g.id));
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

  it("approve twice → 409; unknown 404; body 400s; neither admin nor lead → 403; own → 409; nothing changes", async () => {
    const m = await member();
    await call("POST", `/v1/groups/${groups.open}/join-requests`, m.token);
    const row = (await membership(groups.open, m.memberId))!;

    const stranger = await call("POST", `/v1/group-memberships/${row.id}/decision`, partner, { action: "approve" });
    expect(stranger.statusCode).toBe(403);
    const own = await call("POST", `/v1/group-memberships/${row.id}/decision`, m.token, { action: "approve" });
    expect(own.statusCode).toBe(409);
    expect(own.json().error.code).toBe("maker_checker");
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

describe("catalogue management (admin)", () => {
  const body = (name: string, extra: Record<string, unknown> = {}) => ({
    name: `zz-test ${name} ${TAG}`,
    description: "managed by the gateway test",
    admin_only: false,
    min_standing_score: null,
    archived: false,
    join_policy: "request",
    capacity: null,
    visibility: "listed",
    posting_policy: "members",
    conduct_text: null,
    ...extra,
  });

  it("create → 201; duplicate name 409; bad bodies 400; non-admin masked", async () => {
    const res = await call("POST", "/v1/groups", E1.token, { name: `  zz-test   created ${TAG} `, description: "x" });
    expect(res.statusCode).toBe(201);
    const id = res.json().data.group_id as string;
    createdGroups.push(id);
    const { rows } = await admin.query('select name, admin_only, min_standing_score, archived_at from public."group" where id = $1', [id]);
    expect(rows[0]).toEqual({ name: `zz-test created ${TAG}`, admin_only: false, min_standing_score: null, archived_at: null });

    expect((await call("POST", "/v1/groups", E1.token, { name: `zz-test created ${TAG}` })).statusCode).toBe(409);
    const short = await call("POST", "/v1/groups", E1.token, { name: " x " });
    expect(short.statusCode).toBe(400);
    expect(short.json().error.issues[0].path).toBe("body.name");
    expect((await call("POST", "/v1/groups", E1.token, { name: "zz-test ok", archived: true })).statusCode).toBe(400);
    expect((await call("POST", "/v1/groups", E1.token, { name: "zz-test ok", min_standing_score: -1 })).statusCode).toBe(400);

    const m = await member();
    await expectMasked(await call("POST", "/v1/groups", m.token, { name: `zz-test sneaky ${TAG}` }));
    await expectMasked(await call("PUT", `/v1/groups/${id}`, partner, body("hijack")));
    expect((await admin.query('select 1 from public."group" where name like $1', [`zz-test sneaky ${TAG}`])).rowCount).toBe(0);
  });

  it("update is a whole value; archive hides the group from non-members and stops joins and approvals", async () => {
    const id = ((await call("POST", "/v1/groups", E1.token, { name: `zz-test archive ${TAG}` })).json().data as {
      group_id: string;
    }).group_id;
    createdGroups.push(id);
    const insider = await member();
    const waiting = await member();
    const outsider = await member();
    await call("POST", `/v1/groups/${id}/join-requests`, insider.token);
    const insiderRow = (await membership(id, insider.memberId))!;
    await call("POST", `/v1/group-memberships/${insiderRow.id}/decision`, E1.token, { action: "approve" });
    await call("POST", `/v1/groups/${id}/join-requests`, waiting.token);
    const waitingRow = (await membership(id, waiting.memberId))!;

    const partial = await call("PUT", `/v1/groups/${id}`, E1.token, { name: `zz-test archive ${TAG}` });
    expect(partial.statusCode).toBe(400);
    expect((await call("PUT", `/v1/groups/${randomUUID()}`, E1.token, body("ghost"))).statusCode).toBe(404);

    const archived = await call("PUT", `/v1/groups/${id}`, E1.token, body("archive", { archived: true, min_standing_score: 999 }));
    expect(archived.statusCode).toBe(200);
    expect(archived.json().data).toEqual({ success: true, group_id: id, archived: true, conduct_version: 0 });
    const stamp = (await admin.query<{ a: Date }>('select archived_at as a from public."group" where id = $1', [id])).rows[0]!.a;
    expect(stamp).toBeInstanceOf(Date);
    // Archiving again keeps the first timestamp.
    await call("PUT", `/v1/groups/${id}`, E1.token, body("archive", { archived: true }));
    expect((await admin.query<{ a: Date }>('select archived_at as a from public."group" where id = $1', [id])).rows[0]!.a).toEqual(stamp);

    const seen = async (who: Who) =>
      ((await call("GET", "/v1/groups", who.token)).json().data as { groups: { id: string }[] }).groups.some((g) => g.id === id);
    expect(await seen(outsider)).toBe(false);
    expect(await seen(insider)).toBe(true);
    expect(await seen(waiting)).toBe(true);
    expect(await seen(E2)).toBe(true);

    const join = await call("POST", `/v1/groups/${id}/join-requests`, outsider.token);
    expect(join.statusCode).toBe(422);
    expect(join.json().error.message).toBe("This group is archived and takes no new members.");
    const approve = await call("POST", `/v1/group-memberships/${waitingRow.id}/decision`, E1.token, { action: "approve" });
    expect(approve.statusCode).toBe(422);
    // A tightened requirement and archiving never eject an existing member.
    expect((await membership(id, insider.memberId))!.status).toBe("active");

    expect((await call("PUT", `/v1/groups/${id}`, E1.token, body("archive"))).statusCode).toBe(200);
    expect((await admin.query('select archived_at from public."group" where id = $1', [id])).rows[0]).toEqual({ archived_at: null });
    expect((await call("POST", `/v1/groups/${id}/join-requests`, outsider.token)).statusCode).toBe(200);
  });
});

describe("admins in groups (maker-checker)", () => {
  it("an admin may request an admin-only group; another admin decides it; own decision → 409 maker_checker", async () => {
    const req = await call("POST", `/v1/groups/${groups.adminOnly}/join-requests`, E1.token);
    expect(req.statusCode).toBe(200);
    const row = (await membership(groups.adminOnly, E1.memberId))!;

    const own = await call("POST", `/v1/group-memberships/${row.id}/decision`, E1.token, { action: "approve" });
    expect(own.statusCode).toBe(409);
    expect(own.json().error.code).toBe("maker_checker");
    expect((await membership(groups.adminOnly, E1.memberId))!.status).toBe("pending");

    const other = await call("POST", `/v1/group-memberships/${row.id}/decision`, E2.token, { action: "approve" });
    expect(other.statusCode).toBe(200);
    expect(await membership(groups.adminOnly, E1.memberId)).toMatchObject({ status: "active", decided_by: E2.memberId });
    const ownRemove = await call("POST", `/v1/group-memberships/${row.id}/decision`, E1.token, { action: "remove" });
    expect(ownRemove.json().error.code).toBe("maker_checker");
  });
});

describe("leaving, removal and the roster", () => {
  it("withdraw a request, leave, re-join; nothing open → 404", async () => {
    const m = await member();
    await call("POST", `/v1/groups/${groups.open}/join-requests`, m.token);
    const withdraw = await call("POST", `/v1/groups/${groups.open}/leave`, m.token);
    expect(withdraw.statusCode).toBe(200);
    expect(withdraw.json().data).toEqual({ success: true, group_id: groups.open, status: "left", previous_status: "pending" });
    expect(await membership(groups.open, m.memberId)).toMatchObject({ status: "left", decided_by: m.memberId });
    expect((await call("POST", `/v1/groups/${groups.open}/leave`, m.token)).statusCode).toBe(404);

    const again = await call("POST", `/v1/groups/${groups.open}/join-requests`, m.token);
    expect(again.json().data).toEqual({ success: true, status: "pending", reopened: true });
    const row = (await membership(groups.open, m.memberId))!;
    await call("POST", `/v1/group-memberships/${row.id}/decision`, E1.token, { action: "approve" });
    const leave = await call("POST", `/v1/groups/${groups.open}/leave`, m.token);
    expect(leave.json().data.previous_status).toBe("active");

    expect((await call("POST", `/v1/groups/${randomUUID()}/leave`, m.token)).statusCode).toBe(404);
    expect((await call("POST", `/v1/groups/${groups.open}/leave`)).statusCode).toBe(401);
  });

  it("roster: members and admins only, names without contact details; admin removes an active member only", async () => {
    const a = await member();
    const b = await member();
    const outsider = await member();
    for (const who of [a, b]) {
      await call("POST", `/v1/groups/${groups.open}/join-requests`, who.token);
      const r = (await membership(groups.open, who.memberId))!;
      if (r.status === "pending") await call("POST", `/v1/group-memberships/${r.id}/decision`, E1.token, { action: "approve" });
    }

    const asA = await call("GET", `/v1/groups/${groups.open}/members`, a.token);
    expect(asA.statusCode).toBe(200);
    const roster = asA.json().data as {
      group_id: string;
      can_manage: boolean;
      pending: unknown[];
      members: Record<string, unknown>[];
    };
    expect(roster).toMatchObject({ can_manage: false, is_lead: false, pending: [], invited: [] });
    const { rows } = await admin.query<{ member_id: string }>(
      `select gm.member_id from public.group_membership gm join public.member m on m.id = gm.member_id
        where gm.group_id = $1 and gm.status = 'active' and m.status = 'active'`,
      [groups.open],
    );
    expect(roster.members.map((x) => x["member_id"]).sort()).toEqual(rows.map((r) => r.member_id).sort());
    for (const x of roster.members) {
      expect(Object.keys(x).sort()).toEqual(["full_name", "is_self", "joined_at", "member_id", "role"]);
      expect(x["is_self"]).toBe(x["member_id"] === a.memberId);
    }

    const asAdmin = (await call("GET", `/v1/groups/${groups.open}/members`, E1.token)).json().data as {
      members: { member_id: string; membership_id?: string }[];
    };
    const bRow = asAdmin.members.find((x) => x.member_id === b.memberId)!;
    expect(bRow.membership_id).toBe((await membership(groups.open, b.memberId))!.id);

    expect((await call("GET", `/v1/groups/${groups.open}/members`, outsider.token)).statusCode).toBe(403);
    expect((await call("GET", `/v1/groups/${randomUUID()}/members`, a.token)).statusCode).toBe(404);
    expect((await call("GET", `/v1/groups/${groups.open}/members`)).statusCode).toBe(401);

    const removed = await call("POST", `/v1/group-memberships/${bRow.membership_id}/decision`, E1.token, {
      action: "remove",
      reason: "Left the practice",
    });
    expect(removed.statusCode).toBe(200);
    expect(removed.json().data.status).toBe("removed");
    expect(await membership(groups.open, b.memberId)).toMatchObject({ status: "removed", decided_reason: "Left the practice" });
    expect((await call("GET", `/v1/groups/${groups.open}/members`, b.token)).statusCode).toBe(403);
    const twice = await call("POST", `/v1/group-memberships/${bRow.membership_id}/decision`, E1.token, { action: "remove" });
    expect(twice.statusCode).toBe(409);

    await call("POST", `/v1/groups/${groups.open}/join-requests`, outsider.token);
    const pendingRow = (await membership(groups.open, outsider.memberId))!;
    expect(
      (await call("POST", `/v1/group-memberships/${pendingRow.id}/decision`, E1.token, { action: "remove" })).statusCode,
    ).toBe(409);
  });
});

/** A test group with rules, created as owner and removed in afterAll. */
async function ruleGroup(name: string, rules: Record<string, unknown> = {}): Promise<string> {
  const cols = { join_policy: "request", capacity: null, visibility: "listed", posting_policy: "members",
    conduct_text: null, conduct_version: rules["conduct_text"] ? 1 : 0, ...rules };
  const { rows } = await admin.query<{ id: string }>(
    `insert into public."group" (name, join_policy, capacity, visibility, posting_policy, conduct_text, conduct_version)
     values ($1, $2, $3, $4, $5, $6, $7) returning id`,
    [`zz-test ${name} ${TAG}`, cols.join_policy, cols.capacity, cols.visibility, cols.posting_policy,
     cols.conduct_text, cols.conduct_version],
  );
  createdGroups.push(rows[0]!.id);
  return rows[0]!.id;
}

/** Puts `who` straight into a group as an active member or lead (owner fixture). */
async function seat(groupId: string, who: Who, role: "member" | "lead" = "member"): Promise<string> {
  const { rows } = await admin.query<{ id: string }>(
    `insert into public.group_membership (group_id, member_id, status, role, decided_at)
     values ($1, $2, 'active', $3, now()) returning id`,
    [groupId, who.memberId, role],
  );
  return rows[0]!.id;
}

describe("group rules: join policy, capacity, code of conduct, visibility", () => {
  it("open groups admit at once until full; then requests wait; approval refuses a full group", async () => {
    const id = await ruleGroup("open-cap", { join_policy: "open", capacity: 2 });
    const [a, b, c] = [await member(), await member(), await member()];
    expect((await call("POST", `/v1/groups/${id}/join-requests`, a.token)).json().data).toEqual({ success: true, status: "active" });
    expect((await call("POST", `/v1/groups/${id}/join-requests`, b.token)).json().data.status).toBe("active");
    expect((await call("POST", `/v1/groups/${id}/join-requests`, c.token)).json().data.status).toBe("pending");
    const cRow = (await membership(id, c.memberId))!;
    const full = await call("POST", `/v1/group-memberships/${cRow.id}/decision`, E1.token, { action: "approve" });
    expect(full.statusCode).toBe(422);
    expect(full.json().error.message).toMatch(/^This group is full/);

    // A removed member of an open group goes back through review.
    const aRow = (await membership(id, a.memberId))!;
    await call("POST", `/v1/group-memberships/${aRow.id}/decision`, E1.token, { action: "remove" });
    expect((await call("POST", `/v1/group-memberships/${cRow.id}/decision`, E1.token, { action: "approve" })).statusCode).toBe(200);
    expect((await call("POST", `/v1/groups/${id}/join-requests`, a.token)).json().data).toEqual({
      success: true,
      status: "pending",
      reopened: true,
    });
  });

  it("invite-only: requests refused; leads and admins invite by e-mail; accept, decline, re-invite rules", async () => {
    const id = await ruleGroup("invite", { join_policy: "invite", visibility: "unlisted" });
    const lead = await member();
    await seat(id, lead, "lead");
    const [x, y, plain] = [await member(), await member(), await member()];
    await seat(id, plain);

    const asked = await call("POST", `/v1/groups/${id}/join-requests`, x.token);
    expect(asked.statusCode).toBe(422);
    expect(asked.json().error.message).toMatch(/invite-only/);

    expect((await call("POST", `/v1/groups/${id}/invitations`, plain.token, { email: x.email })).statusCode).toBe(403);
    const bad = await call("POST", `/v1/groups/${id}/invitations`, lead.token, { email: `nobody-${TAG}@test.internal` });
    expect(bad.statusCode).toBe(422);
    expect(bad.json().error.message).toBe("No active member uses that e-mail address.");
    expect((await call("POST", `/v1/groups/${id}/invitations`, lead.token, { email: lead.email })).statusCode).toBe(422);
    expect((await call("POST", `/v1/groups/${id}/invitations`, lead.token, { email: "not-an-email" })).statusCode).toBe(400);

    const inv = await call("POST", `/v1/groups/${id}/invitations`, lead.token, { email: x.email.toUpperCase() });
    expect(inv.statusCode).toBe(201);
    expect(inv.json().data).toMatchObject({ success: true, status: "invited" });
    expect((await call("POST", `/v1/groups/${id}/invitations`, lead.token, { email: x.email })).json().data).toMatchObject({
      status: "invited",
      already_invited: true,
    });
    // The unlisted group shows up for the invitee only.
    const listed = async (who: Who) =>
      ((await call("GET", "/v1/groups", who.token)).json().data as { groups: { id: string }[] }).groups.some((g) => g.id === id);
    expect(await listed(x)).toBe(true);
    expect(await listed(y)).toBe(false);
    const roster = (await call("GET", `/v1/groups/${id}/members`, lead.token)).json().data as { invited: { member_id: string }[] };
    expect(roster.invited.map((r) => r.member_id)).toEqual([x.memberId]);

    const accepted = await call("POST", `/v1/groups/${id}/join-requests`, x.token);
    expect(accepted.json().data).toEqual({ success: true, status: "active", accepted_invitation: true });
    expect(await membership(id, x.memberId)).toMatchObject({ status: "active", decided_by: lead.memberId });

    await call("POST", `/v1/groups/${id}/invitations`, E1.token, { email: y.email });
    const declined = await call("POST", `/v1/groups/${id}/leave`, y.token);
    expect(declined.json().data.previous_status).toBe("invited");

    // A removed member: leads may not invite them back, admins may.
    const xRow = (await membership(id, x.memberId))!;
    await call("POST", `/v1/group-memberships/${xRow.id}/decision`, E1.token, { action: "remove" });
    const back = await call("POST", `/v1/groups/${id}/invitations`, lead.token, { email: x.email });
    expect(back.statusCode).toBe(422);
    expect((await call("POST", `/v1/groups/${id}/invitations`, E1.token, { email: x.email })).json().data.status).toBe("invited");
  });

  it("code of conduct: the current version is needed to join; a change bumps it and members re-accept", async () => {
    const created = await call("POST", "/v1/groups", E1.token, {
      name: `zz-test conduct ${TAG}`,
      conduct_text: "Be kind. No selling.",
    });
    expect(created.statusCode).toBe(201);
    const id = created.json().data.group_id as string;
    createdGroups.push(id);
    const m = await member();

    const missing = await call("POST", `/v1/groups/${id}/join-requests`, m.token);
    expect(missing.statusCode).toBe(422);
    expect(missing.json().error.message).toBe("Please read and accept this group's current code of conduct.");
    expect((await call("POST", `/v1/groups/${id}/join-requests`, m.token, { conduct_version: 2 })).statusCode).toBe(422);
    expect((await call("POST", `/v1/groups/${id}/join-requests`, m.token, { conduct_version: 1 })).json().data.status).toBe("pending");
    expect((await admin.query("select conduct_version_accepted as v from public.group_membership where group_id = $1 and member_id = $2", [id, m.memberId])).rows[0]).toEqual({ v: 1 });

    const value = {
      name: `zz-test conduct ${TAG}`, description: null, admin_only: false, min_standing_score: null, archived: false,
      join_policy: "request", capacity: null, visibility: "listed", posting_policy: "members",
    };
    expect((await call("PUT", `/v1/groups/${id}`, E1.token, { ...value, conduct_text: "Be kind. No selling. No spam." })).json().data.conduct_version).toBe(2);
    expect((await call("PUT", `/v1/groups/${id}`, E1.token, { ...value, conduct_text: "Be kind. No selling. No spam." })).json().data.conduct_version).toBe(2);
    const reaccept = await call("POST", `/v1/groups/${id}/join-requests`, m.token, { conduct_version: 2 });
    expect(reaccept.json().data).toMatchObject({ status: "pending", already_requested: true, conduct_version_accepted: 2 });
    const detail = (await call("GET", `/v1/groups/${id}`, m.token)).json().data as {
      group: { conduct_version: number };
      membership: { conduct_version_accepted: number };
    };
    expect([detail.group.conduct_version, detail.membership.conduct_version_accepted]).toEqual([2, 2]);
    expect((await call("POST", "/v1/groups", E1.token, { name: `zz-test bad ${TAG}`, join_policy: "secret" })).statusCode).toBe(400);
  });

  it("GET /v1/groups/:id opens unlisted groups by link; archived only for members and admins", async () => {
    const id = await ruleGroup("unlisted", { visibility: "unlisted" });
    const outsider = await member();
    const res = await call("GET", `/v1/groups/${id}`, outsider.token);
    expect(res.statusCode).toBe(200);
    expect(res.json().data).toMatchObject({ group: { id, visibility: "unlisted", member_count: 0 }, membership: null });
    await admin.query('update public."group" set archived_at = now() where id = $1', [id]);
    expect((await call("GET", `/v1/groups/${id}`, outsider.token)).statusCode).toBe(404);
    expect((await call("GET", `/v1/groups/${id}`, E1.token)).statusCode).toBe(200);
    expect((await call("GET", `/v1/groups/${randomUUID()}`, outsider.token)).statusCode).toBe(404);
    expect((await call("GET", `/v1/groups/${id}`)).statusCode).toBe(401);
  });
});

describe("group leads", () => {
  it("admins appoint leads; a lead approves and rejects but never removes; roles reset on leaving", async () => {
    const id = await ruleGroup("leads");
    const other = await ruleGroup("leads-other");
    const lead = await member();
    const leadRow = await seat(id, lead);
    const outsideLead = await member();
    await seat(other, outsideLead, "lead");

    await expectMasked(await call("POST", `/v1/group-memberships/${leadRow}/role`, partner, { role: "lead" }));
    const appointed = await call("POST", `/v1/group-memberships/${leadRow}/role`, E1.token, { role: "lead" });
    expect(appointed.json().data).toMatchObject({ success: true, membership_id: leadRow, role: "lead", unchanged: false });

    const [a, b, c] = [await member(), await member(), await member()];
    for (const w of [a, b, c]) await call("POST", `/v1/groups/${id}/join-requests`, w.token);
    const roster = (await call("GET", `/v1/groups/${id}/members`, lead.token)).json().data as {
      is_lead: boolean;
      can_manage: boolean;
      members: { member_id: string; role: string }[];
      pending: { membership_id: string; member_id: string }[];
    };
    expect([roster.is_lead, roster.can_manage]).toEqual([true, true]);
    expect(roster.members.find((r) => r.member_id === lead.memberId)?.role).toBe("lead");
    expect(roster.pending.map((p) => p.member_id)).toEqual([a.memberId, b.memberId, c.memberId]);

    const [pa, pb, pc] = roster.pending.map((p) => p.membership_id);
    expect((await call("POST", `/v1/group-memberships/${pa}/decision`, outsideLead.token, { action: "approve" })).statusCode).toBe(403);
    expect((await call("POST", `/v1/group-memberships/${pa}/decision`, lead.token, { action: "approve" })).statusCode).toBe(200);
    expect(await membership(id, a.memberId)).toMatchObject({ status: "active", decided_by: lead.memberId });
    expect((await call("POST", `/v1/group-memberships/${pb}/decision`, lead.token, { action: "reject" })).statusCode).toBe(200);
    expect((await call("POST", `/v1/group-memberships/${pa}/decision`, lead.token, { action: "remove" })).statusCode).toBe(403);
    expect((await membership(id, a.memberId))!.status).toBe("active");

    // Admin maker-checker on roles; only active rows can lead.
    const e1Row = await seat(id, E1);
    const ownRole = await call("POST", `/v1/group-memberships/${e1Row}/role`, E1.token, { role: "lead" });
    expect(ownRole.statusCode).toBe(409);
    expect(ownRole.json().error.code).toBe("maker_checker");
    expect((await call("POST", `/v1/group-memberships/${pc}/role`, E1.token, { role: "lead" })).statusCode).toBe(409);
    expect((await call("POST", `/v1/group-memberships/${randomUUID()}/role`, E1.token, { role: "lead" })).statusCode).toBe(404);

    await call("POST", `/v1/groups/${id}/leave`, lead.token);
    expect((await admin.query("select role from public.group_membership where id = $1", [leadRow])).rows[0]).toEqual({ role: "member" });
    expect((await call("POST", `/v1/group-memberships/${pc}/decision`, lead.token, { action: "approve" })).statusCode).toBe(403);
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
      ["/v1/group-memberships/{id}/decision", "post", "active"],
      ["/v1/group-memberships/{id}/role", "post", "admin"],
      ["/v1/groups/{id}", "get", "user"],
      ["/v1/groups/{id}/invitations", "post", "active"],
      ["/v1/groups/{id}/events", "get", "user"],
      ["/v1/groups/{id}/events", "post", "active"],
      ["/v1/group-events/{id}", "put", "active"],
      ["/v1/group-events/{id}/rsvp", "post", "active"],
      ["/v1/group-events/{id}/attendance/{memberId}", "put", "active"],
      ["/v1/groups/{id}/messages", "get", "user"],
      ["/v1/groups/{id}/messages", "post", "active"],
      ["/v1/group-messages/{id}", "delete", "user"],
      ["/v1/group-messages/{id}/moderation", "post", "active"],
      ["/v1/admin/group-message-reports", "get", "admin"],
      ["/v1/groups", "post", "admin"],
      ["/v1/groups/{id}", "put", "admin"],
      ["/v1/groups/{id}/leave", "post", "user"],
      ["/v1/groups/{id}/members", "get", "user"],
    ];
    for (const [path, method, access] of expected) {
      expect(spec.paths[path]?.[method]?.["x-access"], `${method} ${path}`).toBe(access);
    }
  });
});
