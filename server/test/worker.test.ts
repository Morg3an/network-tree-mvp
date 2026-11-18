import { randomUUID } from "node:crypto";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type pg from "pg";
import { adminPool, createTestMember, isolateOutbox, makeJobsDue, submitAs, workerPool } from "./helpers.js";
import { startFakeFrappe, type FakeFrappe } from "./fake-frappe.js";
import { assertRolePosture } from "../src/db/pools.js";
import { createCircuitBreaker, createErpnextClient, type CircuitBreaker } from "../src/integrations/erpnext/client.js";
import type { JobContext } from "../src/jobs/handlers.js";
import { createLogger } from "../src/jobs/log.js";
import { createWorker } from "../src/jobs/runner.js";
import { RECONCILE_CURSOR } from "../src/jobs/reconcile.js";

let admin: pg.Pool;
let wpool: pg.Pool;
let frappe: FakeFrappe;

beforeAll(async () => {
  admin = adminPool();
  wpool = workerPool();
});
afterAll(async () => {
  await wpool.end();
  await admin.end();
});
beforeEach(async () => {
  await isolateOutbox(admin);
  frappe = await startFakeFrappe();
});
afterEach(async () => {
  await frappe.close();
});

function context(opts: { breaker?: CircuitBreaker; writebackDisabled?: boolean } = {}): JobContext {
  return {
    pool: wpool,
    log: createLogger("silent"),
    writebackDisabled: opts.writebackDisabled ?? false,
    erp: createErpnextClient(
      { baseUrl: frappe.url, apiKey: frappe.apiKey, apiSecret: frappe.apiSecret, timeoutMs: 3000, maxRetries: 0 },
      opts.breaker ?? createCircuitBreaker(5, 60_000),
    ),
  };
}
const worker = (opts: Parameters<typeof context>[0] = {}) => createWorker(context(opts), { batch: 10, leaseSec: 60 });

async function memberLink(memberId: string) {
  const { rows } = await admin.query<{ party: string | null; contact: string | null }>(
    "select metadata->>'erpnext_party_id' as party, metadata->>'erpnext_contact_id' as contact from public.member where id = $1",
    [memberId],
  );
  return rows[0]!;
}
async function job(dedupe: string) {
  const { rows } = await admin.query<{ status: string; attempts: number; last_error: string | null }>(
    "select status, attempts, last_error from public.outbox_job where dedupe_key = $1 order by id desc limit 1",
    [dedupe],
  );
  return rows[0]!;
}
async function trackerRef(trackerId: string) {
  const { rows } = await admin.query<{ ref: string | null }>("select erpnext_lead_id as ref from public.opportunity_tracker where id = $1", [
    trackerId,
  ]);
  return rows[0]!.ref;
}
const byMember = (dt: string, memberId: string) => frappe.all(dt).filter((d) => d["custom_cygnite_member_id"] === memberId);

describe("worker posture", () => {
  it("runs as crm_worker with no privileges beyond its RPCs", async () => {
    await expect(assertRolePosture(wpool, "crm_worker", [])).resolves.toBeUndefined();
  });
});

describe("crm.create_opportunity — self-healing provisioning", () => {
  it("creates Lead, adopts ERPNext's auto-created Contact, links the member and creates the Opportunity", async () => {
    const m = await createTestMember(admin, { fullName: "Ada Lovelace King" });
    const tracker = await submitAs(admin, m.authId, { type: "B", title: "Worker E2E", amount: 2500, currency: "KES" });

    const r = await worker().tick();
    expect(r).toMatchObject({ claimed: 1, done: 1, dead: 0, retried: 0 });

    const [lead] = byMember("Lead", m.memberId);
    expect(lead).toMatchObject({ first_name: "Ada", last_name: "Lovelace King" });
    expect(lead).not.toHaveProperty("email_id"); // Lead emails must be unique in ERPNext; email goes on the Contact
    const contacts = byMember("Contact", m.memberId);
    expect(contacts).toHaveLength(1);
    expect(frappe.all("Contact")).toHaveLength(1); // the auto-created one was adopted, not duplicated
    expect(contacts[0]!["email_ids"]).toEqual([{ email_id: m.email, is_primary: 1 }]);
    expect(contacts[0]!["links"]).toEqual([{ link_doctype: "Lead", link_name: lead!["name"] }]);

    expect(await memberLink(m.memberId)).toEqual({ party: lead!["name"], contact: contacts[0]!["name"] });
    const opps = frappe.all("Opportunity");
    expect(opps).toHaveLength(1);
    expect(opps[0]).toMatchObject({
      opportunity_from: "Lead",
      party_name: lead!["name"],
      contact_person: contacts[0]!["name"],
      opportunity_type: "Client Engagement",
      status: "Open",
      title: "Worker E2E",
      opportunity_amount: 2500,
      currency: "KES",
      custom_cygnite_tracker_id: tracker,
    });
    expect(await trackerRef(tracker)).toBe(opps[0]!["name"]);
    expect((await job(`opportunity:${tracker}`)).status).toBe("done");
    const { rows } = await admin.query("select source from public.identity_signal where member_id = $1 and signal = 'erpnext_contact_mapped'", [
      m.memberId,
    ]);
    expect(rows).toEqual([{ source: "gateway" }]);
  });

  it("creates its own Contact (linked to the Lead) when ERPNext does not auto-create one", async () => {
    frappe.options.autoCreateContact = false;
    const m = await createTestMember(admin);
    await submitAs(admin, m.authId);
    expect((await worker().tick()).done).toBe(1);
    const [lead] = byMember("Lead", m.memberId);
    const contacts = byMember("Contact", m.memberId);
    expect(contacts).toHaveLength(1);
    expect(contacts[0]!["links"]).toEqual([{ link_doctype: "Lead", link_name: lead!["name"] }]);
  });

  it("falls back to its own Contact when the site refuses to adopt (Set Only Once)", async () => {
    frappe.options.contactMemberIdSetOnce = true;
    const m = await createTestMember(admin);
    await submitAs(admin, m.authId);
    expect((await worker().tick()).done).toBe(1);
    const mine = byMember("Contact", m.memberId);
    expect(mine).toHaveLength(1);
    expect((await memberLink(m.memberId)).contact).toBe(mine[0]!["name"]);
  });

  it("never links a pre-existing Contact found by email or name", async () => {
    const m = await createTestMember(admin, { fullName: "Grace Hopper" });
    const staffEntered = frappe.seed("Contact", {
      first_name: "Grace",
      last_name: "Hopper",
      email_ids: [{ email_id: m.email, is_primary: 1 }],
    });
    await submitAs(admin, m.authId);
    expect((await worker().tick()).done).toBe(1);
    const link = await memberLink(m.memberId);
    expect(link.contact).not.toBe(staffEntered["name"]);
    expect(staffEntered["custom_cygnite_member_id"]).toBeNull();
  });

  it.each(["Lead", "Opportunity"])("recovers a lost %s create response on retry without a duplicate", async (doctype) => {
    const m = await createTestMember(admin);
    const tracker = await submitAs(admin, m.authId);
    frappe.loseResponseNext("POST", doctype);

    const first = await worker().tick();
    expect(first).toMatchObject({ done: 0, retried: 1 });
    expect((await job(`opportunity:${tracker}`)).last_error).toBe("ERPNext HTTP 502 BadGateway");

    await makeJobsDue(admin);
    expect((await worker().tick()).done).toBe(1);
    expect(byMember("Lead", m.memberId)).toHaveLength(1);
    expect(byMember("Contact", m.memberId)).toHaveLength(1);
    expect(frappe.all("Opportunity").filter((o) => o["custom_cygnite_tracker_id"] === tracker)).toHaveLength(1);
    expect(await trackerRef(tracker)).not.toBeNull();
  });

  it("two workers provisioning one member in parallel create one Lead and one Contact", async () => {
    const m = await createTestMember(admin);
    const t1 = await submitAs(admin, m.authId, { title: "Parallel one" });
    const t2 = await submitAs(admin, m.authId, { title: "Parallel two" });
    const w1 = createWorker(context(), { batch: 1, leaseSec: 60 });
    const w2 = createWorker(context(), { batch: 1, leaseSec: 60 });

    await Promise.all([w1.tick(), w2.tick()]);
    for (let i = 0; i < 5 && ((await job(`opportunity:${t1}`)).status !== "done" || (await job(`opportunity:${t2}`)).status !== "done"); i++) {
      await makeJobsDue(admin);
      await Promise.all([w1.tick(), w2.tick()]);
    }

    expect(byMember("Lead", m.memberId)).toHaveLength(1);
    expect(byMember("Contact", m.memberId)).toHaveLength(1);
    expect(await trackerRef(t1)).not.toBeNull();
    expect(await trackerRef(t2)).not.toBeNull();
    expect(new Set([await trackerRef(t1), await trackerRef(t2)]).size).toBe(2);
    // A lock-busy pass never burns an attempt.
    expect((await job(`opportunity:${t1}`)).attempts + (await job(`opportunity:${t2}`)).attempts).toBeLessThanOrEqual(3);
  });

  it("a config error in ERPNext retries (not dead) and self-heals once fixed", async () => {
    frappe.options.opportunityTypes.delete("Client Engagement");
    const m = await createTestMember(admin);
    const tracker = await submitAs(admin, m.authId, { type: "B" });
    expect((await worker().tick()).retried).toBe(1);
    const failed = await job(`opportunity:${tracker}`);
    expect(failed).toMatchObject({ status: "pending", last_error: "ERPNext HTTP 417 LinkValidationError" });
    expect(byMember("Lead", m.memberId)).toHaveLength(1); // provisioning committed before the failure

    frappe.options.opportunityTypes.add("Client Engagement");
    await makeJobsDue(admin);
    expect((await worker().tick()).done).toBe(1);
    expect(byMember("Lead", m.memberId)).toHaveLength(1);
  });

  it("dead-letters a member with a partial CRM link, without touching ERPNext", async () => {
    const m = await createTestMember(admin, { metadata: { erpnext_contact_id: `CONT-PARTIAL-${randomUUID().slice(0, 8)}` } });
    const tracker = await submitAs(admin, m.authId);
    expect((await worker().tick()).dead).toBe(1);
    expect((await job(`opportunity:${tracker}`)).last_error).toMatch(/partial CRM link/);
    expect(frappe.log.filter((l) => l.method !== "GET")).toHaveLength(0);
  });

  it("opens the circuit on repeated 5xx: remaining jobs are not charged an attempt and claiming pauses", async () => {
    const breaker = createCircuitBreaker(2, 60_000);
    const w = worker({ breaker });
    const m = await createTestMember(admin);
    const ids = [await submitAs(admin, m.authId), await submitAs(admin, m.authId), await submitAs(admin, m.authId)];
    frappe.failNext({ status: 503, excType: "ServiceUnavailable", times: 10 });

    const r = await w.tick();
    expect(r).toMatchObject({ claimed: 3, done: 0, retried: 3 });
    const attempts = await Promise.all(ids.map(async (id) => (await job(`opportunity:${id}`)).attempts));
    expect(attempts.sort()).toEqual([0, 1, 1]);
    expect(await w.tick()).toMatchObject({ claimed: 0, skipped: "circuit_open" });
  });
});

describe("crm.push_standing", () => {
  async function linkedMember(standing: number) {
    const contact = frappe.seed("Contact", { first_name: "Standing", last_name: randomUUID().slice(0, 6) });
    const m = await createTestMember(admin, { metadata: { erpnext_contact_id: contact["name"] } });
    await admin.query("update public.member set standing_score = $2 where id = $1", [m.memberId, standing]);
    return { m, contact };
  }
  const enqueue = (contactName: unknown) =>
    admin.query("select public.ingest_erpnext_contact($1::jsonb)", [JSON.stringify({ doctype: "Contact", name: contactName })]);

  it("pushes score and badge once, then skips identical values (no webhook loop)", async () => {
    const { contact } = await linkedMember(1200);
    await enqueue(contact["name"]);
    expect((await worker().tick()).done).toBe(1);
    expect(contact).toMatchObject({ custom_standing_score: 1200, custom_rating_badge: "Gold" });
    expect(frappe.count("PUT", "Contact")).toBe(1);

    await enqueue(contact["name"]); // the PUT above fired ERPNext's Contact webhook
    expect((await worker().tick()).done).toBe(1);
    expect(frappe.count("PUT", "Contact")).toBe(1);
  });

  it("dead-letters when the Contact lacks the standing fields (a PUT would loop forever)", async () => {
    frappe.options.contactStandingFields = false;
    const { m, contact } = await linkedMember(10);
    await enqueue(contact["name"]);
    expect((await worker().tick()).dead).toBe(1);
    expect((await job(`standing:${m.memberId}`)).last_error).toMatch(/lacks custom_standing_score/);
    expect(frappe.count("PUT", "Contact")).toBe(0);
  });

  it("is a no-op when write-back is disabled", async () => {
    const { contact } = await linkedMember(300);
    await enqueue(contact["name"]);
    expect((await worker({ writebackDisabled: true }).tick()).done).toBe(1);
    expect(frappe.log).toHaveLength(0);
  });
});

describe("reconciliation of Converted opportunities", () => {
  // The cursor is shared state in the dev database: never leave a fake-Frappe
  // timestamp behind for a real worker to pick up, and put back the real
  // (staging) cursor if one existed — deleting it makes the next real worker
  // re-initialize at the newest Opportunity and skip deals converted meanwhile.
  let saved: { value: string; updated_at: Date } | undefined;
  beforeEach(async () => {
    const { rows } = await admin.query<{ value: string; updated_at: Date }>(
      "select value, updated_at from public.crm_sync_state where name = $1",
      [RECONCILE_CURSOR],
    );
    saved = rows[0];
  });
  afterEach(async () => {
    await admin.query("delete from public.crm_sync_state where name = $1", [RECONCILE_CURSOR]);
    if (saved) {
      await admin.query("insert into public.crm_sync_state (name, value, updated_at) values ($1, $2, $3)", [
        RECONCILE_CURSOR,
        saved.value,
        saved.updated_at,
      ]);
    }
  });

  it("starts at the newest record, then records only deals converted later, once", async () => {
    await admin.query("delete from public.crm_sync_state where name = $1", [RECONCILE_CURSOR]);
    const contact = `CONT-REC-${randomUUID().slice(0, 8)}`;
    const m = await createTestMember(admin, { metadata: { erpnext_contact_id: contact } });
    // Historical lead + deal converted before the worker existed.
    const lead = frappe.seed("Lead", { first_name: "Hist" });
    const historical = frappe.seed("Opportunity", {
      opportunity_from: "Lead", party_name: lead["name"], opportunity_type: "Qualified Referral",
      status: "Converted", contact_person: contact, opportunity_amount: 900, currency: "KES",
    });
    const w = worker();
    expect(await w.reconcile()).toMatchObject({ initialized: true, cursor: historical["modified"] });

    const fresh = frappe.seed("Opportunity", {
      opportunity_from: "Lead", party_name: lead["name"], opportunity_type: "Qualified Referral",
      status: "Converted", contact_person: contact, opportunity_amount: 1500, currency: "KES",
    });
    frappe.seed("Opportunity", { opportunity_from: "Lead", party_name: lead["name"], opportunity_type: "Qualified Referral",
      status: "Converted", contact_person: contact, opportunity_amount: 0 }); // invalid for the ledger: skipped
    frappe.seed("Opportunity", { opportunity_from: "Lead", party_name: lead["name"], opportunity_type: "Qualified Referral",
      status: "Converted", contact_person: "Someone Else", opportunity_amount: 10 }); // unmapped: skipped

    const pass = await w.reconcile();
    expect(pass).toMatchObject({ initialized: false, recorded: 1 });
    const { rows } = await admin.query("select metadata->>'erpnext_deal_id' as deal, metadata->>'ingest_source' as src from public.value_event where actor_id = $1", [
      m.memberId,
    ]);
    expect(rows).toEqual([{ deal: fresh["name"], src: "reconcile" }]);

    expect((await w.reconcile()).recorded).toBe(0);
  });
});
