import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type pg from "pg";
import { adminPool, createTestMember, loginTestMember, makeApp, tokenFor, type TestApp } from "./helpers.js";

/**
 * Group chat (20261206000000): posting rules, own edits and deletes, reports,
 * moderation, the admin report queue, paging and the 12-month purge. Groups,
 * messages, reports and log rows are removed in afterAll.
 */
const SEED_ADMIN1_MEMBER = "b1111111-1111-4111-b111-111111111111";
const TAG = randomUUID().slice(0, 8);

let t: TestApp;
let admin: pg.Pool;
type Who = { memberId: string; authId: string; email: string; token: string };
let ADMIN: Who;
let lead: Who;
let partner: string;
const groupIds: string[] = [];
let unknownRoute: { statusCode: number; body: Record<string, unknown> };

async function member(): Promise<Who> {
  const created = await createTestMember(admin);
  return { ...created, token: await loginTestMember(admin, created) };
}

async function group(name: string, rules: { posting_policy?: string; conduct_text?: string } = {}): Promise<string> {
  const { rows } = await admin.query<{ id: string }>(
    `insert into public."group" (name, posting_policy, conduct_text, conduct_version) values ($1, $2, $3, $4) returning id`,
    [`zz-test ${name} ${TAG}`, rules.posting_policy ?? "members", rules.conduct_text ?? null, rules.conduct_text ? 1 : 0],
  );
  groupIds.push(rows[0]!.id);
  return rows[0]!.id;
}

async function seat(groupId: string, who: Who, role: "member" | "lead" = "member", conduct: number | null = null) {
  await admin.query(
    `insert into public.group_membership (group_id, member_id, status, role, decided_at, conduct_version_accepted)
     values ($1, $2, 'active', $3, now(), $4)`,
    [groupId, who.memberId, role, conduct],
  );
}

const call = (method: "GET" | "POST" | "PUT" | "DELETE", url: string, token?: string, payload?: unknown) =>
  t.app.inject({
    method,
    url,
    headers: token ? { authorization: `Bearer ${token}` } : {},
    ...(payload === undefined ? {} : { payload: payload as Record<string, unknown> }),
  });

type Msg = Record<string, unknown> & { id: string; body: string | null; hidden: boolean; deleted: boolean };
async function page(who: Who | string, groupId: string, query = "") {
  const res = await call("GET", `/v1/groups/${groupId}/messages${query}`, typeof who === "string" ? who : who.token);
  expect(res.statusCode, res.body).toBe(200);
  return res.json().data as { can_moderate: boolean; can_post: boolean; messages: Msg[]; pinned: Msg[] };
}

async function post(who: Who, groupId: string, body: string): Promise<Msg> {
  const res = await call("POST", `/v1/groups/${groupId}/messages`, who.token, { body });
  expect(res.statusCode, res.body).toBe(201);
  return res.json().data as Msg;
}

beforeAll(async () => {
  const permissive = { hit: async () => ({ allowed: true, limit: 1000, remaining: 1000, resetSec: 60 }) };
  t = await makeApp({ limiter: permissive });
  admin = adminPool();
  ADMIN = await member();
  await admin.query("insert into public.member_role (member_id, role, granted_by) values ($1, 'admin', $2)", [
    ADMIN.memberId,
    SEED_ADMIN1_MEMBER,
  ]);
  lead = await member();
  partner = await tokenFor("partner");
  const res = await call("GET", `/v1/no-such-route/${randomUUID()}`, partner);
  const { request_id: _ignored, ...rest } = res.json().error as Record<string, unknown>;
  unknownRoute = { statusCode: res.statusCode, body: rest };
});

afterAll(async () => {
  await admin.query("delete from public.group_moderation_log where group_id = any($1::uuid[])", [groupIds]);
  await admin.query("delete from public.group_message where group_id = any($1::uuid[])", [groupIds]);
  await admin.query("delete from public.group_membership where group_id = any($1::uuid[])", [groupIds]);
  await admin.query('delete from public."group" where id = any($1::uuid[])', [groupIds]);
  await admin.query("update public.member_role set revoked_at = now(), revoked_by = $2 where member_id = $1 and revoked_at is null", [
    ADMIN.memberId,
    SEED_ADMIN1_MEMBER,
  ]);
  await admin.end();
  await t.close();
});

describe("posting rules", () => {
  it("members post and read; outsiders refused; admins read and moderate without membership", async () => {
    const g = await group("chat-basic");
    const [a, outsider] = [await member(), await member()];
    await seat(g, a);

    const m = await post(a, g, "  Hello practice group  \n");
    expect(m).toMatchObject({ body: "Hello practice group", is_own: true, deleted: false, hidden: false, pinned: false, edited_at: null });
    expect("open_reports" in m).toBe(false);
    expect((await call("POST", `/v1/groups/${g}/messages`, a.token, { body: " \n " })).json().error.message).toBe(
      "A message must be 1 to 2000 characters.",
    );
    expect((await call("POST", `/v1/groups/${g}/messages`, a.token, { body: "x".repeat(2001) })).statusCode).toBe(422);
    expect((await call("POST", `/v1/groups/${g}/messages`, a.token, { body: "" })).statusCode).toBe(400);
    expect((await call("POST", `/v1/groups/${g}/messages`, a.token, { body: "hi", pinned: true })).statusCode).toBe(400);

    expect((await call("POST", `/v1/groups/${g}/messages`, outsider.token, { body: "let me in" })).statusCode).toBe(403);
    expect((await call("GET", `/v1/groups/${g}/messages`, outsider.token)).statusCode).toBe(403);
    expect((await call("GET", `/v1/groups/${randomUUID()}/messages`, a.token)).statusCode).toBe(404);
    expect((await call("GET", `/v1/groups/${g}/messages`)).statusCode).toBe(401);

    const asA = await page(a, g);
    expect(asA).toMatchObject({ can_moderate: false, can_post: true });
    expect(asA.messages.map((x) => x.id)).toEqual([m.id]);
    const asAdmin = await page(ADMIN, g);
    expect(asAdmin).toMatchObject({ can_moderate: true, can_post: false });
    expect(asAdmin.messages[0]?.["open_reports"]).toBe(0);
  });

  it("leads-only posting, archived groups and the code of conduct", async () => {
    const g = await group("chat-leads", { posting_policy: "leads" });
    const a = await member();
    await seat(g, lead, "lead");
    await seat(g, a);
    const refused = await call("POST", `/v1/groups/${g}/messages`, a.token, { body: "Can I post?" });
    expect(refused.statusCode).toBe(422);
    expect(refused.json().error.message).toBe("Only this group's leads can post here.");
    expect((await page(a, g)).can_post).toBe(false);
    await post(lead, g, "Announcement: meeting on Friday");

    await admin.query('update public."group" set archived_at = now() where id = $1', [g]);
    const archived = await call("POST", `/v1/groups/${g}/messages`, lead.token, { body: "still here?" });
    expect(archived.json().error.message).toBe("This group is archived; its discussion is read-only.");
    expect((await page(a, g)).messages).toHaveLength(1);

    const c = await group("chat-conduct", { conduct_text: "No selling." });
    const [ok, stale] = [await member(), await member()];
    await seat(c, ok, "member", 1);
    await seat(c, stale);
    await post(ok, c, "Agreed to the rules");
    const notAccepted = await call("POST", `/v1/groups/${c}/messages`, stale.token, { body: "me too" });
    expect(notAccepted.json().error.message).toBe("Please accept this group's current code of conduct first.");
    expect((await page(stale, c)).can_post).toBe(false);
  });
});

describe("own edits and deletes", () => {
  it("authors edit and delete their own messages only; deletion erases the text", async () => {
    const g = await group("chat-own");
    const [a, b] = [await member(), await member()];
    await seat(g, a);
    await seat(g, b);
    const m = await post(a, g, "First draft");

    expect((await call("PUT", `/v1/group-messages/${m.id}`, b.token, { body: "hijack" })).statusCode).toBe(403);
    const edited = await call("PUT", `/v1/group-messages/${m.id}`, a.token, { body: "Second draft" });
    expect(edited.json().data).toMatchObject({ body: "Second draft" });
    expect(edited.json().data.edited_at).not.toBeNull();

    expect((await call("DELETE", `/v1/group-messages/${m.id}`, b.token)).statusCode).toBe(403);
    expect((await call("DELETE", `/v1/group-messages/${m.id}`, a.token)).json().data).toEqual({
      success: true,
      message_id: m.id,
      already_deleted: false,
    });
    expect((await call("DELETE", `/v1/group-messages/${m.id}`, a.token)).json().data.already_deleted).toBe(true);
    expect((await call("PUT", `/v1/group-messages/${m.id}`, a.token, { body: "back" })).statusCode).toBe(409);
    const { rows } = await admin.query("select body, deleted_at is not null as deleted from public.group_message where id = $1", [m.id]);
    expect(rows[0]).toEqual({ body: null, deleted: true });
    expect((await page(b, g)).messages[0]).toMatchObject({ id: m.id, body: null, deleted: true });
    expect((await call("DELETE", `/v1/group-messages/${randomUUID()}`, a.token)).statusCode).toBe(404);
  });
});

describe("reports and moderation", () => {
  it("members report; leads hide with a reason; hidden text only for moderators; admin queue", async () => {
    const g = await group("chat-mod");
    const [a, b] = [await member(), await member()];
    await seat(g, lead, "lead");
    await seat(g, a);
    await seat(g, b);
    const m = await post(a, g, "Buy my course, link in bio");

    expect((await call("POST", `/v1/group-messages/${m.id}/reports`, b.token, { reason: "Selling" })).json().data.status).toBe("reported");
    expect((await call("POST", `/v1/group-messages/${m.id}/reports`, b.token, { reason: "Selling again" })).json().data.status).toBe(
      "already_reported",
    );
    expect((await call("POST", `/v1/group-messages/${m.id}/reports`, a.token, { reason: "Oops" })).statusCode).toBe(422);
    expect((await page(lead, g)).messages[0]?.["open_reports"]).toBe(1);
    expect("open_reports" in (await page(b, g)).messages[0]!).toBe(false);

    const queue = (await call("GET", "/v1/admin/group-message-reports", ADMIN.token)).json().data as {
      messages: (Msg & { group_name: string; reports: { reason: string }[] })[];
    };
    const queued = queue.messages.find((x) => x.id === m.id);
    expect(queued).toMatchObject({ group_name: `zz-test chat-mod ${TAG}`, body: "Buy my course, link in bio" });
    expect(queued?.reports.map((r) => r.reason)).toEqual(["Selling"]);
    const masked = await call("GET", "/v1/admin/group-message-reports", lead.token);
    expect(masked.statusCode).toBe(unknownRoute.statusCode);

    expect((await call("POST", `/v1/group-messages/${m.id}/moderation`, b.token, { action: "hide", reason: "spam" })).statusCode).toBe(403);
    expect((await call("POST", `/v1/group-messages/${m.id}/moderation`, lead.token, { action: "hide" })).statusCode).toBe(422);
    const hidden = await call("POST", `/v1/group-messages/${m.id}/moderation`, lead.token, { action: "hide", reason: "No selling here" });
    expect(hidden.json().data).toEqual({ success: true, message_id: m.id, action: "hide", reports_resolved: 1 });

    expect((await page(b, g)).messages[0]).toMatchObject({ body: null, hidden: true, hidden_reason: null });
    expect((await page(a, g)).messages[0]).toMatchObject({ body: null, hidden: true, hidden_reason: "No selling here" });
    expect((await page(lead, g)).messages[0]).toMatchObject({ body: "Buy my course, link in bio", open_reports: 0 });
    expect((await call("PUT", `/v1/group-messages/${m.id}`, a.token, { body: "edited away" })).statusCode).toBe(422);
    const after = (await call("GET", "/v1/admin/group-message-reports", ADMIN.token)).json().data as { messages: Msg[] };
    expect(after.messages.some((x) => x.id === m.id)).toBe(false);

    expect((await call("POST", `/v1/group-messages/${m.id}/moderation`, ADMIN.token, { action: "unhide" })).statusCode).toBe(200);
    expect((await page(b, g)).messages[0]?.body).toBe("Buy my course, link in bio");
    const { rows } = await admin.query<{ action: string; actor_id: string }>(
      "select action, actor_id from public.group_moderation_log where message_id = $1 order by id",
      [m.id],
    );
    expect(rows).toEqual([
      { action: "hide", actor_id: lead.memberId },
      { action: "unhide", actor_id: ADMIN.memberId },
    ]);
  });

  it("pins: at most three; dismissing reports keeps the message", async () => {
    const g = await group("chat-pins");
    const a = await member();
    await seat(g, lead, "lead");
    await seat(g, a);
    const msgs: Msg[] = [];
    for (const n of [1, 2, 3, 4]) msgs.push(await post(a, g, `Message ${n}`));
    for (const m of msgs.slice(0, 3)) {
      expect((await call("POST", `/v1/group-messages/${m.id}/moderation`, lead.token, { action: "pin" })).statusCode).toBe(200);
    }
    const fourth = await call("POST", `/v1/group-messages/${msgs[3]!.id}/moderation`, lead.token, { action: "pin" });
    expect(fourth.json().error.message).toBe("A group can pin at most 3 messages. Unpin one first.");
    expect((await page(a, g)).pinned).toHaveLength(3);
    await call("POST", `/v1/group-messages/${msgs[0]!.id}/moderation`, lead.token, { action: "unpin" });
    expect((await call("POST", `/v1/group-messages/${msgs[3]!.id}/moderation`, lead.token, { action: "pin" })).statusCode).toBe(200);

    const b = await member();
    await seat(g, b);
    await call("POST", `/v1/group-messages/${msgs[1]!.id}/reports`, b.token, { reason: "Off topic" });
    const dismissed = await call("POST", `/v1/group-messages/${msgs[1]!.id}/moderation`, lead.token, { action: "dismiss_reports" });
    expect(dismissed.json().data.reports_resolved).toBe(1);
    expect((await page(b, g)).messages.find((x) => x.id === msgs[1]!.id)).toMatchObject({ hidden: false, body: "Message 2" });
    expect((await call("POST", `/v1/group-messages/${msgs[1]!.id}/moderation`, lead.token, { action: "ban" })).statusCode).toBe(400);
  });
});

describe("paging and retention", () => {
  it("before pages back; the purge drops messages, reports and log rows older than 12 months", async () => {
    const g = await group("chat-retention");
    const a = await member();
    await seat(g, a);
    const recent = await post(a, g, "recent");
    const { rows } = await admin.query<{ id: string }>(
      `insert into public.group_message (group_id, author_id, body, created_at)
       values ($1, $2, 'ancient', now() - interval '13 months') returning id`,
      [g, a.memberId],
    );
    const old = rows[0]!.id;
    const b = await member();
    await seat(g, b);
    await call("POST", `/v1/group-messages/${old}/reports`, b.token, { reason: "Very old" });

    const first = await page(a, g, "?limit=1");
    expect(first.messages.map((x) => x.id)).toEqual([recent.id]);
    const before = encodeURIComponent(String(first.messages[0]!["created_at"]));
    expect((await page(a, g, `?limit=1&before=${before}`)).messages.map((x) => x.id)).toEqual([old]);
    expect((await call("GET", `/v1/groups/${g}/messages?limit=0`, a.token)).statusCode).toBe(400);

    await admin.query("select public.group_message_purge()");
    const left = await admin.query<{ id: string }>("select id from public.group_message where group_id = $1", [g]);
    expect(left.rows.map((r) => r.id)).toEqual([recent.id]);
    expect((await admin.query("select 1 from public.group_message_report where message_id = $1", [old])).rowCount).toBe(0);
  });
});
