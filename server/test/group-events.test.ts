import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type pg from "pg";
import {
  adminPool,
  createTestMember,
  isolateOutbox,
  loginTestMember,
  makeApp,
  workerPool,
  type TestApp,
} from "./helpers.js";
import type { EmailMessage, EmailTransport } from "../src/email/transport.js";
import { createCircuitBreaker, createErpnextClient } from "../src/integrations/erpnext/client.js";
import { createLogger } from "../src/jobs/log.js";
import { createWorker } from "../src/jobs/runner.js";

/**
 * Group events (20261205000000): drafts, publishing, RSVP with capacity and
 * waitlist, the meeting-link rule, cancellation, attendance, and the
 * email.group_event notices. Groups, events, RSVPs and their outbox jobs are
 * removed in afterAll; the admin is a fresh member whose role is revoked.
 */
const SEED_ADMIN1_MEMBER = "b1111111-1111-4111-b111-111111111111";
const TAG = randomUUID().slice(0, 8);

let t: TestApp;
let admin: pg.Pool;
let wpool: pg.Pool;
type Who = { memberId: string; authId: string; email: string; token: string };
let ADMIN: Who;
let lead: Who;
const groupIds: string[] = [];

async function member(): Promise<Who> {
  const created = await createTestMember(admin);
  return { ...created, token: await loginTestMember(admin, created) };
}

async function group(name: string, conduct: string | null = null): Promise<string> {
  const { rows } = await admin.query<{ id: string }>(
    `insert into public."group" (name, conduct_text, conduct_version) values ($1, $2, $3) returning id`,
    [`zz-test ${name} ${TAG}`, conduct, conduct ? 1 : 0],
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

const call = (method: "GET" | "POST" | "PUT", url: string, token?: string, payload?: unknown) =>
  t.app.inject({
    method,
    url,
    headers: token ? { authorization: `Bearer ${token}` } : {},
    ...(payload === undefined ? {} : { payload: payload as Record<string, unknown> }),
  });

const inHours = (h: number) => new Date(Date.now() + h * 3_600_000).toISOString();

function eventBody(extra: Record<string, unknown> = {}) {
  return {
    title: `Practice night ${TAG}`,
    description: "Bring a case",
    starts_at: inHours(72),
    ends_at: inHours(74),
    location_kind: "in_person",
    location: "Nairobi Garage, Westlands",
    meeting_url: null,
    capacity: null,
    ...extra,
  };
}

async function createEvent(groupId: string, extra: Record<string, unknown> = {}): Promise<string> {
  const res = await call("POST", `/v1/groups/${groupId}/events`, lead.token, eventBody(extra));
  expect(res.statusCode, res.body).toBe(201);
  return res.json().data.event_id as string;
}

type EventRow = { id: string; status: string; meeting_url: string | null; my_rsvp: string | null; going_count: number; waitlist_count: number };
async function eventAs(who: Who, groupId: string, eventId: string): Promise<EventRow | undefined> {
  const data = (await call("GET", `/v1/groups/${groupId}/events`, who.token)).json().data as { events: EventRow[] };
  return data.events.find((e) => e.id === eventId);
}

beforeAll(async () => {
  const permissive = { hit: async () => ({ allowed: true, limit: 1000, remaining: 1000, resetSec: 60 }) };
  t = await makeApp({ limiter: permissive });
  admin = adminPool();
  wpool = workerPool();
  ADMIN = await member();
  await admin.query("insert into public.member_role (member_id, role, granted_by) values ($1, 'admin', $2)", [
    ADMIN.memberId,
    SEED_ADMIN1_MEMBER,
  ]);
  lead = await member();
});

afterAll(async () => {
  await admin.query(
    "delete from public.outbox_job where kind = 'email.group_event' and payload->>'event_id' in (select id::text from public.group_event where group_id = any($1::uuid[]))",
    [groupIds],
  );
  await admin.query("delete from public.group_event_rsvp where event_id in (select id from public.group_event where group_id = any($1::uuid[]))", [groupIds]);
  await admin.query("delete from public.group_event where group_id = any($1::uuid[])", [groupIds]);
  await admin.query("delete from public.group_membership where group_id = any($1::uuid[])", [groupIds]);
  await admin.query('delete from public."group" where id = any($1::uuid[])', [groupIds]);
  await admin.query("update public.member_role set revoked_at = now(), revoked_by = $2 where member_id = $1 and revoked_at is null", [
    ADMIN.memberId,
    SEED_ADMIN1_MEMBER,
  ]);
  await wpool.end();
  await admin.end();
  await t.close();
});

describe("drafts", () => {
  it("leads and admins create drafts; members cannot; validation; drafts hidden from members", async () => {
    const g = await group("ev-drafts");
    await seat(g, lead, "lead");
    const m = await member();
    await seat(g, m);
    const outsider = await member();

    expect((await call("POST", `/v1/groups/${g}/events`, m.token, eventBody())).statusCode).toBe(403);
    const noLink = await call("POST", `/v1/groups/${g}/events`, lead.token, eventBody({ location_kind: "online", location: null }));
    expect(noLink.statusCode).toBe(422);
    expect(noLink.json().error.message).toBe("An online event needs a meeting link.");
    const backwards = await call("POST", `/v1/groups/${g}/events`, lead.token, eventBody({ ends_at: inHours(70) }));
    expect(backwards.json().error.message).toBe("An event must end after it starts.");
    const past = await call("POST", `/v1/groups/${g}/events`, lead.token, eventBody({ starts_at: inHours(-2), ends_at: inHours(-1) }));
    expect(past.json().error.message).toBe("An event must start in the future.");
    const http = await call("POST", `/v1/groups/${g}/events`, lead.token, eventBody({ location_kind: "online", meeting_url: "http://x.example/meet" }));
    expect(http.statusCode).toBe(422);
    expect((await call("POST", `/v1/groups/${g}/events`, lead.token, eventBody({ starts_at: "tomorrow" }))).statusCode).toBe(400);

    const id = await createEvent(g);
    const byAdmin = await call("POST", `/v1/groups/${g}/events`, ADMIN.token, eventBody());
    expect(byAdmin.statusCode).toBe(201);

    expect(await eventAs(m, g, id)).toBeUndefined();
    const asLead = (await call("GET", `/v1/groups/${g}/events`, lead.token)).json().data as { can_manage: boolean; events: EventRow[] };
    expect(asLead.can_manage).toBe(true);
    expect(asLead.events.find((e) => e.id === id)?.status).toBe("draft");
    expect((await call("GET", `/v1/groups/${g}/events`, outsider.token)).statusCode).toBe(403);
    expect((await call("GET", `/v1/groups/${randomUUID()}/events`, m.token)).statusCode).toBe(404);
    expect((await call("POST", `/v1/group-events/${id}/rsvp`, m.token, { response: "going" })).statusCode).toBe(422);
  });
});

describe("publishing and RSVP", () => {
  it("publish queues one notice per other member; capacity → waitlist; a freed place promotes; link for going/maybe only", async () => {
    await isolateOutbox(admin);
    const g = await group("ev-rsvp");
    await seat(g, lead, "lead");
    const [a, b, c, outsider] = [await member(), await member(), await member(), await member()];
    for (const w of [a, b, c]) await seat(g, w);
    const id = await createEvent(g, {
      location_kind: "online",
      location: null,
      meeting_url: "https://meet.example.org/nt-practice",
      capacity: 1,
    });

    const pub = await call("POST", `/v1/group-events/${id}/publish`, lead.token);
    expect(pub.json().data).toMatchObject({ success: true, status: "published", notices_queued: 3 });
    const { rows: jobs } = await admin.query<{ dedupe_key: string }>(
      "select dedupe_key from public.outbox_job where kind = 'email.group_event' and payload->>'event_id' = $1 order by dedupe_key",
      [id],
    );
    expect(jobs.map((j) => j.dedupe_key).sort()).toEqual(
      [a, b, c].map((w) => `group-event:${id}:published:${w.memberId}`).sort(),
    );
    expect((await call("POST", `/v1/group-events/${id}/publish`, lead.token)).statusCode).toBe(409);

    expect((await call("POST", `/v1/group-events/${id}/rsvp`, a.token, { response: "going" })).json().data.status).toBe("going");
    expect((await call("POST", `/v1/group-events/${id}/rsvp`, b.token, { response: "going" })).json().data.status).toBe("waitlisted");
    expect((await call("POST", `/v1/group-events/${id}/rsvp`, c.token, { response: "maybe" })).json().data.status).toBe("maybe");
    expect((await call("POST", `/v1/group-events/${id}/rsvp`, outsider.token, { response: "going" })).statusCode).toBe(403);
    expect((await call("POST", `/v1/group-events/${id}/rsvp`, a.token, { response: "yes" })).statusCode).toBe(400);

    expect((await eventAs(a, g, id))?.meeting_url).toBe("https://meet.example.org/nt-practice");
    expect((await eventAs(c, g, id))?.meeting_url).toBe("https://meet.example.org/nt-practice");
    expect((await eventAs(b, g, id))).toMatchObject({ meeting_url: null, my_rsvp: "waitlisted", going_count: 1, waitlist_count: 1 });

    // a steps back: b gets the place.
    await call("POST", `/v1/group-events/${id}/rsvp`, a.token, { response: "declined" });
    expect((await eventAs(b, g, id))).toMatchObject({ my_rsvp: "going", going_count: 1, waitlist_count: 0 });
    // a wants back in: waitlisted; raising the capacity promotes them.
    expect((await call("POST", `/v1/group-events/${id}/rsvp`, a.token, { response: "going" })).json().data.status).toBe("waitlisted");
    const raised = await call("PUT", `/v1/group-events/${id}`, lead.token, eventBody({
      location_kind: "online", location: null, meeting_url: "https://meet.example.org/nt-practice", capacity: 5,
    }));
    expect(raised.json().data).toMatchObject({ status: "published", promoted_from_waitlist: 1 });
    expect((await eventAs(a, g, id))?.my_rsvp).toBe("going");

    const rsvps = (await call("GET", `/v1/group-events/${id}/rsvps`, c.token)).json().data as {
      rsvps: Record<string, unknown>[];
    };
    expect(rsvps.rsvps.map((r) => r["status"])).toEqual(["going", "going", "maybe"]);
    expect(rsvps.rsvps.every((r) => !("attended" in r))).toBe(true);
    expect((await call("GET", `/v1/group-events/${id}/rsvps`, outsider.token)).statusCode).toBe(403);
  });

  it("a group with a code of conduct needs the current version accepted before RSVP", async () => {
    const g = await group("ev-conduct", "Be on time.");
    await seat(g, lead, "lead", 1);
    const [ok, stale] = [await member(), await member()];
    await seat(g, ok, "member", 1);
    await seat(g, stale, "member", null);
    const id = await createEvent(g);
    await call("POST", `/v1/group-events/${id}/publish`, lead.token);
    expect((await call("POST", `/v1/group-events/${id}/rsvp`, ok.token, { response: "going" })).statusCode).toBe(200);
    const refused = await call("POST", `/v1/group-events/${id}/rsvp`, stale.token, { response: "going" });
    expect(refused.statusCode).toBe(422);
    expect(refused.json().error.message).toBe("Please accept this group's current code of conduct first.");
  });
});

describe("cancellation, started events and attendance", () => {
  it("cancel e-mails everyone who answered and locks the event; attendance once started, leads only", async () => {
    await isolateOutbox(admin);
    const g = await group("ev-cancel");
    await seat(g, lead, "lead");
    const [a, b, c] = [await member(), await member(), await member()];
    for (const w of [a, b, c]) await seat(g, w);

    const id = await createEvent(g);
    await call("POST", `/v1/group-events/${id}/publish`, lead.token);
    await call("POST", `/v1/group-events/${id}/rsvp`, a.token, { response: "going" });
    await call("POST", `/v1/group-events/${id}/rsvp`, b.token, { response: "declined" });
    expect((await call("POST", `/v1/group-events/${id}/cancel`, a.token, { reason: "Venue closed" })).statusCode).toBe(403);
    expect((await call("POST", `/v1/group-events/${id}/cancel`, lead.token, { reason: "x" })).statusCode).toBe(400);
    const cancelled = await call("POST", `/v1/group-events/${id}/cancel`, lead.token, { reason: "Venue closed" });
    expect(cancelled.json().data).toMatchObject({ status: "cancelled", notices_queued: 1 });
    expect((await call("POST", `/v1/group-events/${id}/cancel`, lead.token, { reason: "Again" })).statusCode).toBe(409);
    expect((await call("PUT", `/v1/group-events/${id}`, lead.token, eventBody())).statusCode).toBe(409);
    expect((await call("POST", `/v1/group-events/${id}/rsvp`, c.token, { response: "going" })).statusCode).toBe(422);
    expect((await eventAs(c, g, id))).toMatchObject({ status: "cancelled", cancel_reason: "Venue closed" });

    const live = await createEvent(g);
    await call("POST", `/v1/group-events/${live}/publish`, lead.token);
    await call("POST", `/v1/group-events/${live}/rsvp`, a.token, { response: "going" });
    expect((await call("PUT", `/v1/group-events/${live}/attendance/${a.memberId}`, lead.token, { attended: true })).statusCode).toBe(422);
    await admin.query("update public.group_event set starts_at = now() - interval '1 hour', ends_at = now() + interval '1 hour' where id = $1", [live]);
    expect((await call("PUT", `/v1/group-events/${live}`, lead.token, eventBody())).statusCode).toBe(409);
    expect((await call("POST", `/v1/group-events/${live}/rsvp`, b.token, { response: "going" })).statusCode).toBe(422);
    expect((await call("PUT", `/v1/group-events/${live}/attendance/${a.memberId}`, b.token, { attended: true })).statusCode).toBe(403);
    expect((await call("PUT", `/v1/group-events/${live}/attendance/${c.memberId}`, lead.token, { attended: true })).statusCode).toBe(404);
    const marked = await call("PUT", `/v1/group-events/${live}/attendance/${a.memberId}`, lead.token, { attended: true });
    expect(marked.json().data).toEqual({ success: true, event_id: live, member_id: a.memberId, attended: true });
    const asLead = (await call("GET", `/v1/group-events/${live}/rsvps`, lead.token)).json().data as { rsvps: { attended: boolean | null }[] };
    expect(asLead.rsvps[0]?.attended).toBe(true);
    // Attendance is a record only: no reward share, no standing.
    const { rows } = await admin.query("select standing_score from public.member where id = $1", [a.memberId]);
    expect(Number(rows[0]!.standing_score)).toBe(0);
  });
});

describe("worker: email.group_event", () => {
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
        email: { transport, sealKey: null as never, appBaseUrl: "http://localhost:8080/" },
      },
      { batch: 20, leaseSec: 60 },
    );
  }

  it("sends published and reminder notices without the meeting link; skips notices no longer due", async () => {
    await isolateOutbox(admin);
    const g = await group("ev-mail");
    await seat(g, lead, "lead");
    const [a, gone] = [await member(), await member()];
    await seat(g, a);
    await seat(g, gone);
    const id = await createEvent(g, {
      location_kind: "online",
      location: null,
      meeting_url: "https://meet.example.org/secret-room",
    });
    await call("POST", `/v1/group-events/${id}/publish`, lead.token);
    await call("POST", `/v1/groups/${g}/leave`, gone.token);

    const sent: EmailMessage[] = [];
    expect(await worker(sent).tick()).toMatchObject({ claimed: 2, done: 2, dead: 0 });
    expect(sent).toHaveLength(1);
    expect(sent[0]).toMatchObject({
      to: a.email,
      subject: `New event in zz-test ev-mail ${TAG}: Practice night ${TAG}`,
      idempotencyKey: `group-event:${id}:published:${a.memberId}`,
    });
    expect(sent[0]!.text).toContain(`http://localhost:8080/groups/${g}`);
    expect(`${sent[0]!.text}${sent[0]!.html}`).not.toContain("secret-room");

    // Reminder: due within 24 h, going/maybe only, queued once.
    await call("POST", `/v1/group-events/${id}/rsvp`, a.token, { response: "maybe" });
    await admin.query("update public.group_event set starts_at = now() + interval '3 hours', ends_at = now() + interval '5 hours' where id = $1", [id]);
    await admin.query("select public.group_event_enqueue_reminders()");
    await admin.query("select public.group_event_enqueue_reminders()");
    const { rows } = await admin.query<{ n: number }>(
      "select count(*)::int as n from public.outbox_job where dedupe_key like $1",
      [`group-event:${id}:reminder:%`],
    );
    expect(rows[0]!.n).toBe(1);
    const reminders: EmailMessage[] = [];
    expect(await worker(reminders).tick()).toMatchObject({ claimed: 1, done: 1 });
    expect(reminders[0]?.subject).toMatch(/^Reminder: Practice night/);
  });
});
