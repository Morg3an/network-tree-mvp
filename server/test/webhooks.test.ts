import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type pg from "pg";
import { adminPool, createTestMember, eventually, makeApp, submitAs, tokenFor, type TestApp } from "./helpers.js";
import { signFrappeBody } from "../src/modules/webhooks/signature.js";
import type { ReplayStore } from "../src/modules/webhooks/replay.js";

const SECRET = "test-webhook-secret-" + "x".repeat(40);
const TZ = "Africa/Nairobi";
const OPP = "/v1/webhooks/erpnext/opportunity";
const CONTACT = "/v1/webhooks/erpnext/contact";
const PARTNER_MEMBER = "b3333333-3333-4333-b333-333333333333";
const PARTNER_CONTACT = "CONT-SEED-01"; // seed.sql

/** Naive Africa/Nairobi wall time, as Frappe renders now_datetime(). */
function frappeNow(offsetMs = 0): string {
  const d = new Date(Date.now() + offsetMs + 3 * 3600_000);
  return d.toISOString().replace("T", " ").replace("Z", "") + String(Math.floor(Math.random() * 1000)).padStart(3, "0");
}

/** frappe.as_json: sorted keys, indent=1. */
function frappeJson(obj: Record<string, unknown>): string {
  const sorted = Object.fromEntries(Object.keys(obj).sort().map((k) => [k, obj[k]]));
  return JSON.stringify(sorted, null, 1);
}

function converted(deal: string, extra: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    doctype: "Opportunity",
    name: deal,
    status: "Converted",
    contact_person: PARTNER_CONTACT,
    opportunity_amount: "12345.5",
    currency: "KES",
    modified: "2026-11-06 10:00:00.000000",
    custom_cygnite_tracker_id: null,
    sent_at: frappeNow(),
    ...extra,
  };
}

let t: TestApp;
let admin: pg.Pool;

async function deliver(
  app: TestApp,
  url: string,
  body: string,
  opts: { signature?: string | null; contentType?: string } = {},
) {
  const signature = opts.signature === undefined ? signFrappeBody(body, SECRET) : opts.signature;
  return app.app.inject({
    method: "POST",
    url,
    headers: {
      "content-type": opts.contentType ?? "application/json",
      ...(signature === null ? {} : { "x-frappe-webhook-signature": signature }),
    },
    payload: body,
  });
}

async function eventsFor(deal: string) {
  const { rows } = await admin.query<{ id: string; actor_id: string; approver_1_id: string | null; approver_2_id: string | null; amount: string; status: string; metadata: Record<string, unknown> }>(
    "select id, actor_id, approver_1_id, approver_2_id, amount::text, status, metadata from public.value_event where metadata->>'erpnext_deal_id' = $1",
    [deal],
  );
  return rows;
}

beforeAll(async () => {
  admin = adminPool();
  t = await makeApp({ env: { ERPNEXT_WEBHOOK_SECRET: SECRET, ERPNEXT_TIME_ZONE: TZ } });
});
afterAll(async () => {
  await t.close();
  await admin.end();
});

describe("ERPNext opportunity webhook — signed deliveries", () => {
  it("records a Converted deal once; exact replays and re-signed re-deliveries are duplicates", async () => {
    const deal = `WH-${randomUUID().slice(0, 8)}`;
    const body = frappeJson(converted(deal));
    const first = await deliver(t, OPP, body);
    expect(first.statusCode).toBe(200);
    expect(first.json().data).toMatchObject({ status: "recorded", deal_id: deal });

    const [ev] = await eventsFor(deal);
    expect(ev).toMatchObject({ actor_id: PARTNER_MEMBER, approver_1_id: null, approver_2_id: null, status: "pending_confirmation" });
    expect(ev!.amount).toBe("12345.5000");
    expect(ev!.metadata["ingest_source"]).toBe("webhook");

    const replay = await deliver(t, OPP, body);
    expect(replay.statusCode).toBe(200);
    expect(replay.json().data).toEqual({ status: "duplicate", replay: true });

    // ERPNext re-fires the webhook later: new bytes, new signature, same deal.
    const again = await deliver(t, OPP, frappeJson(converted(deal, { modified: "2026-11-06 11:00:00.000000" })));
    expect(again.statusCode).toBe(200);
    expect(again.json().data).toMatchObject({ status: "duplicate", event_id: ev!.id });
    expect(await eventsFor(deal)).toHaveLength(1);
  });

  it("ignores identity and approval fields in the payload", async () => {
    const deal = `WH-${randomUUID().slice(0, 8)}`;
    const res = await deliver(
      t,
      OPP,
      frappeJson(
        converted(deal, {
          actor_id: "b1111111-1111-4111-b111-111111111111",
          member_id: "b1111111-1111-4111-b111-111111111111",
          approver_1_id: "b1111111-1111-4111-b111-111111111111",
          approver_2_id: "b2222222-2222-4222-b222-222222222222",
        }),
      ),
    );
    expect(res.statusCode).toBe(200);
    const [ev] = await eventsFor(deal);
    expect(ev).toMatchObject({ actor_id: PARTNER_MEMBER, approver_1_id: null, approver_2_id: null });
  });

  it("parallel duplicate deliveries of one deal create exactly one event", async () => {
    const deal = `WH-${randomUUID().slice(0, 8)}`;
    // Distinct bytes (sent_at differs) so the replay cache cannot dedupe them: the DB must.
    const bodies = Array.from({ length: 10 }, () => frappeJson(converted(deal)));
    const results = await Promise.all(bodies.map((b) => deliver(t, OPP, b)));
    expect(results.map((r) => r.statusCode)).toEqual(Array(10).fill(200));
    const statuses = results.map((r) => (r.json() as { data: { status: string } }).data.status).sort();
    expect(statuses.filter((s) => s === "recorded")).toHaveLength(1);
    expect(statuses.filter((s) => s === "duplicate")).toHaveLength(9);
    expect(await eventsFor(deal)).toHaveLength(1);
  });

  it("an unmapped contact is 422 and does not poison the replay cache", async () => {
    const deal = `WH-${randomUUID().slice(0, 8)}`;
    const body = frappeJson(converted(deal, { contact_person: "CONT-NOBODY-" + deal }));
    const first = await deliver(t, OPP, body);
    expect(first.statusCode).toBe(422);
    expect(first.json().error.code).toBe("unmapped_contact");
    // ERPNext retries the same bytes: processed again, not answered "duplicate".
    const retry = await deliver(t, OPP, body);
    expect(retry.statusCode).toBe(422);
    expect(await eventsFor(deal)).toHaveLength(0);
  });

  it("moves the linked tracker row on pipeline statuses without touching the ledger", async () => {
    const m = await createTestMember(admin);
    const tracker = await submitAs(admin, m.authId, { title: "Webhook pipeline row" });
    const deal = `WH-${randomUUID().slice(0, 8)}`;
    const res = await deliver(
      t,
      OPP,
      frappeJson({ ...converted(deal), status: "Quotation", contact_person: null, custom_cygnite_tracker_id: tracker }),
    );
    expect(res.statusCode).toBe(200);
    expect(res.json().data).toMatchObject({ status: "ignored", tracker_updated: true });
    const { rows } = await admin.query("select status, erpnext_lead_id from public.opportunity_tracker where id = $1", [tracker]);
    expect(rows[0]).toEqual({ status: "Negotiating", erpnext_lead_id: deal });
    expect(await eventsFor(deal)).toHaveLength(0);
  });

  it("writes an audit row with the route pattern and no auth id", async () => {
    const deal = `WH-${randomUUID().slice(0, 8)}`;
    const res = await deliver(t, OPP, frappeJson(converted(deal)));
    const requestId = res.headers["x-request-id"] as string;
    const row = await eventually(async () => {
      const { rows } = await admin.query("select route, method, status_code, auth_id from public.gateway_audit_log where request_id = $1", [
        requestId,
      ]);
      return rows[0] as Record<string, unknown> | undefined;
    });
    expect(row).toEqual({ route: OPP, method: "POST", status_code: 200, auth_id: null });
  });
});

describe("D3 — co-referrer attribution captured at ingest", () => {
  const ADMIN1_MEMBER = "b1111111-1111-4111-b111-111111111111";
  const ADMIN2_MEMBER = "b2222222-2222-4222-b222-222222222222";
  const approve = (eventId: string, token: string) =>
    t.app.inject({ method: "POST", url: `/v1/value-events/${eventId}/approvals`, headers: { authorization: `Bearer ${token}` } });
  const sharesOf = async (eventId: string) =>
    (
      await admin.query<{ level: number; recipient_id: string; amount: string }>(
        `select level, recipient_id, amount::text as amount from public.reward_share
          where value_event_id = $1 order by level, recipient_id`,
        [eventId],
      )
    ).rows;

  it("freezes the tracker's co-referrers into the event and pays them the D1 split on the final signature", async () => {
    const contact = `CONT-D3-${randomUUID().slice(0, 8)}`;
    const m = await createTestMember(admin, { metadata: { erpnext_contact_id: contact } });
    const tracker = await submitAs(admin, m.authId, { type: "D", title: "D3 co-referred deal", refs: [ADMIN2_MEMBER, ADMIN1_MEMBER] });
    const deal = `WH-D3-${randomUUID().slice(0, 8)}`;

    // The payload's own attribution keys are not read; only the tracker counts.
    const res = await deliver(
      t,
      OPP,
      frappeJson(
        converted(deal, {
          contact_person: contact,
          custom_cygnite_tracker_id: tracker,
          referred_by_contact_ids: [PARTNER_MEMBER],
          l1_attribution_override: [PARTNER_MEMBER],
        }),
      ),
    );
    expect(res.statusCode).toBe(200);
    expect(res.json().data).toMatchObject({ status: "recorded", deal_id: deal });

    const [ev] = await eventsFor(deal);
    expect(ev).toMatchObject({ actor_id: m.memberId, status: "pending_confirmation", approver_1_id: null, approver_2_id: null });
    expect(ev!.metadata).toMatchObject({
      attribution_source: "tracker",
      l1_attribution_override: [ADMIN2_MEMBER, ADMIN1_MEMBER],
      l1_attribution_check: { status: "ok", unknown_ids: [], inactive_ids: [], includes_actor: false },
    });

    // After submission the co-referrers cannot be rewritten (not even by the owner role).
    await expect(
      admin.query("update public.opportunity_tracker set referred_by_contact_ids = '{}' where id = $1", [tracker]),
    ).rejects.toMatchObject({ code: "23001" });

    // Phase 4b (20261111000000): the second signature confirms and mints the split.
    // 12345.5 → L1 pool 8641.85 split evenly across [admin2, admin1] (4320.925 each);
    // L2 pool 3703.65 → admin2's part 1851.825 to admin2's backer (admin1); admin1
    // has no backer, so admin1's part is unpaid. The actor's own chain gets nothing.
    const first = await approve(ev!.id, await tokenFor("admin1"));
    expect(first.statusCode).toBe(200);
    expect(first.json().data).toMatchObject({ fully_confirmed: false });
    const second = await approve(ev!.id, await tokenFor("admin2"));
    expect(second.statusCode).toBe(200);
    expect(second.json().data).toMatchObject({ fully_confirmed: true, reward_shares_created: 3 });

    expect(await sharesOf(ev!.id)).toEqual([
      { level: 1, recipient_id: ADMIN1_MEMBER, amount: "4320.9250" },
      { level: 1, recipient_id: ADMIN2_MEMBER, amount: "4320.9250" },
      { level: 2, recipient_id: ADMIN1_MEMBER, amount: "1851.8250" },
    ]);
    const { rows } = await admin.query<{ status: string }>("select status from public.value_event where id = $1", [ev!.id]);
    expect(rows[0]!.status).toBe("confirmed");
  });

  it("holds an event whose co-referrer is no longer active: nothing minted, final signature rolled back", async () => {
    const contact = `CONT-D3-${randomUUID().slice(0, 8)}`;
    const m = await createTestMember(admin, { metadata: { erpnext_contact_id: contact } });
    const ref = await createTestMember(admin);
    const tracker = await submitAs(admin, m.authId, { type: "D", title: "D4b held deal", refs: [ref.memberId] });
    await admin.query("update public.member set status = 'suspended' where id = $1", [ref.memberId]);
    const deal = `WH-D3-${randomUUID().slice(0, 8)}`;
    const res = await deliver(t, OPP, frappeJson(converted(deal, { contact_person: contact, custom_cygnite_tracker_id: tracker })));
    expect(res.statusCode).toBe(200);
    const [ev] = await eventsFor(deal);
    expect(ev!.metadata).toMatchObject({
      l1_attribution_override: [ref.memberId],
      l1_attribution_check: { status: "hold", inactive_ids: [ref.memberId] },
    });

    expect((await approve(ev!.id, await tokenFor("admin1"))).statusCode).toBe(200);
    const second = await approve(ev!.id, await tokenFor("admin2"));
    expect(second.statusCode).toBe(422);
    expect(second.json().error.message).toBe(
      "This event names a co-referrer who is not an active member. It is held for review.",
    );
    const { rows } = await admin.query<{ status: string; approvals: number }>(
      `select e.status, (select count(*)::int from public.value_event_approval a where a.value_event_id = e.id) as approvals
         from public.value_event e where e.id = $1`,
      [ev!.id],
    );
    expect(rows[0]).toEqual({ status: "pending_confirmation", approvals: 1 });
    expect(await sharesOf(ev!.id)).toEqual([]);
  });

  it("an event without co-referrers records its source and confirms normally", async () => {
    const contact = `CONT-D3-${randomUUID().slice(0, 8)}`;
    const m = await createTestMember(admin, { metadata: { erpnext_contact_id: contact } });
    const tracker = await submitAs(admin, m.authId, { title: "D3 solo deal" });
    const deal = `WH-D3-${randomUUID().slice(0, 8)}`;
    const res = await deliver(t, OPP, frappeJson(converted(deal, { contact_person: contact, custom_cygnite_tracker_id: tracker })));
    expect(res.statusCode).toBe(200);
    const [ev] = await eventsFor(deal);
    expect(ev!.metadata["attribution_source"]).toBe("tracker");
    expect(ev!.metadata).not.toHaveProperty("l1_attribution_override");
  });
});

describe("ERPNext webhook — signature, freshness and transport refusals", () => {
  const body = () => frappeJson(converted(`WH-${randomUUID().slice(0, 8)}`));

  it.each([
    ["missing header", null],
    ["empty header", ""],
    ["not base64", "!!!not-base64!!!"],
    ["wrong secret", signFrappeBody("x", "another-secret-of-sufficient-length-1234567890")],
    ["truncated", signFrappeBody("{}", SECRET).slice(0, 20)],
    ["hex instead of base64", "a".repeat(64)],
  ])("401 for a %s signature", async (_label, signature) => {
    const res = await deliver(t, OPP, body(), { signature });
    expect(res.statusCode).toBe(401);
    expect(res.json().error.code).toBe("invalid_signature");
  });

  it("401 for a tampered body (signature of the original bytes)", async () => {
    const original = body();
    const tampered = original.replace("12345.5", "99999.5");
    const res = await deliver(t, OPP, tampered, { signature: signFrappeBody(original, SECRET) });
    expect(res.statusCode).toBe(401);
  });

  it("401 when the body is re-serialized (signature covers raw bytes, not parsed JSON)", async () => {
    const original = body();
    const compact = JSON.stringify(JSON.parse(original));
    const res = await deliver(t, OPP, compact, { signature: signFrappeBody(original, SECRET) });
    expect(res.statusCode).toBe(401);
  });

  it("a failed signature never claims the replay key", async () => {
    const deal = `WH-${randomUUID().slice(0, 8)}`;
    const b = frappeJson(converted(deal));
    expect((await deliver(t, OPP, b, { signature: signFrappeBody(b, SECRET + "x") })).statusCode).toBe(401);
    const ok = await deliver(t, OPP, b);
    expect(ok.json().data.status).toBe("recorded");
  });

  it.each([
    ["10 minutes old", -10 * 60_000],
    ["10 minutes in the future", 10 * 60_000],
  ])("401 stale_delivery when sent_at is %s", async (_l, offset) => {
    const res = await deliver(t, OPP, frappeJson(converted(`WH-${randomUUID().slice(0, 8)}`, { sent_at: frappeNow(offset) })));
    expect(res.statusCode).toBe(401);
    expect(res.json().error.code).toBe("stale_delivery");
  });

  it("accepts sent_at within the window (4 minutes old)", async () => {
    const res = await deliver(t, OPP, frappeJson(converted(`WH-${randomUUID().slice(0, 8)}`, { sent_at: frappeNow(-4 * 60_000) })));
    expect(res.statusCode).toBe(200);
  });

  it("400 for malformed JSON or schema violations, even when correctly signed", async () => {
    expect((await deliver(t, OPP, "{not json")).statusCode).toBe(400);
    const wrongDoctype = await deliver(t, OPP, frappeJson({ ...converted("X"), doctype: "Quotation" }));
    expect(wrongDoctype.statusCode).toBe(400);
    expect(wrongDoctype.json().error.issues[0].path).toBe("body.doctype");
    const noSentAt = converted("Y");
    delete noSentAt["sent_at"];
    expect((await deliver(t, OPP, frappeJson(noSentAt))).statusCode).toBe(400);
    const badSentAt = await deliver(t, OPP, frappeJson(converted("Z", { sent_at: "yesterday" })));
    expect(badSentAt.statusCode).toBe(400);
    // No DB text and no payload echo in error bodies.
    expect(JSON.stringify(badSentAt.json())).not.toContain("yesterday");
  });

  it("415 without a JSON content type; 413 above 64 KiB", async () => {
    expect((await deliver(t, OPP, body(), { contentType: "text/plain" })).statusCode).toBe(415);
    const big = frappeJson(converted("BIG", { padding: "x".repeat(70 * 1024) }));
    expect((await deliver(t, OPP, big)).statusCode).toBe(413);
  });

  it("503 when the webhook secret is not configured", async () => {
    const unconfigured = await makeApp({ env: { ERPNEXT_TIME_ZONE: TZ } });
    try {
      const res = await deliver(unconfigured, OPP, body());
      expect(res.statusCode).toBe(503);
      expect(res.json().error.code).toBe("unavailable");
    } finally {
      await unconfigured.close();
    }
  });

  it("fails open on a Redis outage: the database still enforces idempotency", async () => {
    const broken: ReplayStore = {
      claim: async () => {
        throw new Error("redis down");
      },
      release: async () => undefined,
    };
    const app = await makeApp({ env: { ERPNEXT_WEBHOOK_SECRET: SECRET, ERPNEXT_TIME_ZONE: TZ }, replay: broken });
    try {
      const deal = `WH-${randomUUID().slice(0, 8)}`;
      const b = frappeJson(converted(deal));
      expect((await deliver(app, OPP, b)).json().data.status).toBe("recorded");
      expect((await deliver(app, OPP, b)).json().data.status).toBe("duplicate");
      expect(await eventsFor(deal)).toHaveLength(1);
    } finally {
      await app.close();
    }
  });
});

describe("ERPNext contact webhook", () => {
  it("queues a standing push for a mapped member and ignores other contacts", async () => {
    const m = await createTestMember(admin, { metadata: { erpnext_contact_id: `CONT-WH-${randomUUID().slice(0, 8)}` } });
    const { rows } = await admin.query<{ c: string }>("select metadata->>'erpnext_contact_id' as c from public.member where id = $1", [
      m.memberId,
    ]);
    const contact = rows[0]!.c;
    const mapped = await deliver(t, CONTACT, frappeJson({ doctype: "Contact", name: contact, sent_at: frappeNow() }));
    expect(mapped.statusCode).toBe(200);
    expect(mapped.json().data).toEqual({ status: "queued", contact_id: contact });
    const { rows: jobs } = await admin.query("select kind, status from public.outbox_job where dedupe_key = $1", [`standing:${m.memberId}`]);
    expect(jobs).toEqual([{ kind: "crm.push_standing", status: "pending" }]);

    const other = await deliver(t, CONTACT, frappeJson({ doctype: "Contact", name: "Some Staff Contact", sent_at: frappeNow() }));
    expect(other.json().data).toEqual({ status: "ignored", contact_id: "Some Staff Contact" });
  });
});

describe("OpenAPI", () => {
  it("documents both webhook routes as public with the webhook bucket", async () => {
    const doc = (await t.app.inject({ method: "GET", url: "/v1/openapi.json" })).json() as {
      paths: Record<string, Record<string, Record<string, unknown>>>;
    };
    for (const p of [OPP, CONTACT]) {
      expect(doc.paths[p]?.["post"]?.["x-access"]).toBe("public");
      expect(doc.paths[p]?.["post"]?.["x-rate-limit-buckets"]).toEqual(["webhook"]);
    }
  });
});
