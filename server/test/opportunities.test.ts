import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type pg from "pg";
import { ANON_KEY, adminPool, makeApp, testEnv, tokenFor, type TestApp } from "./helpers.js";

const PARTNER_MEMBER = "b3333333-3333-4333-b333-333333333333";
const ADMIN2_MEMBER = "b2222222-2222-4222-b222-222222222222";

let t: TestApp;
let admin: pg.Pool;
beforeAll(async () => {
  admin = adminPool();
  t = await makeApp();
});
afterAll(async () => {
  await t.close();
  await admin.end();
});

const post = async (token: string | null, payload: unknown) =>
  t.app.inject({
    method: "POST",
    url: "/v1/opportunities",
    headers: { ...(token ? { authorization: `Bearer ${token}` } : {}), "content-type": "application/json" },
    payload: JSON.stringify(payload),
  });

describe("POST /v1/opportunities", () => {
  it("stages the row and queues the CRM job in one step (202, asynchronous)", async () => {
    const token = await tokenFor("partner");
    const res = await post(token, {
      opportunity_type: "b",
      opportunity_name: "  Gateway opportunity test ",
      amount: 4200.5,
      currency: "kes",
      notes: "from the gateway test",
      referred_by_contact_ids: [ADMIN2_MEMBER],
    });
    expect(res.statusCode).toBe(202);
    const data = res.json().data as { tracker_id: string; status: string; crm_sync: string };
    expect(data).toMatchObject({ status: "Submitted", crm_sync: "queued" });

    const { rows } = await admin.query(
      `select t.member_id, t.opportunity_type, t.title, t.estimated_value::text as v, t.currency, t.referred_by_contact_ids::text[] as refs,
              j.kind, j.status as job_status
         from public.opportunity_tracker t
         join public.outbox_job j on j.dedupe_key = 'opportunity:' || t.id
        where t.id = $1`,
      [data.tracker_id],
    );
    expect(rows[0]).toEqual({
      member_id: PARTNER_MEMBER,
      opportunity_type: "B",
      title: "Gateway opportunity test",
      v: "4200.5000",
      currency: "KES",
      refs: [ADMIN2_MEMBER],
      kind: "crm.create_opportunity",
      job_status: "pending",
    });

    const list = await t.app.inject({ method: "GET", url: "/v1/opportunities?limit=5", headers: { authorization: `Bearer ${token}` } });
    expect(list.statusCode).toBe(200);
    const items = list.json().data.opportunities as Array<{ id: string; member_id: string }>;
    expect(items[0]?.id).toBe(data.tracker_id);
    expect(items.every((i) => i.member_id === PARTNER_MEMBER)).toBe(true);
  });

  it("400 with issue paths for contract violations", async () => {
    const token = await tokenFor("partner");
    const res = await post(token, { opportunity_type: "C", opportunity_name: "x" });
    expect(res.statusCode).toBe(400);
    const paths = (res.json().error.issues as Array<{ path: string }>).map((i) => i.path).sort();
    expect(paths).toEqual(["body.opportunity_name", "body.opportunity_type"]);
  });

  it("422 with the RPC's own message for rule violations (self as co-referrer)", async () => {
    const token = await tokenFor("partner");
    const res = await post(token, {
      opportunity_type: "D",
      opportunity_name: "Self credit attempt",
      referred_by_contact_ids: [PARTNER_MEMBER],
    });
    expect(res.statusCode).toBe(422);
    expect(res.json().error.message).toBe("You cannot tag yourself as a co-referrer");
  });

  it("401 without a token", async () => {
    expect((await post(null, { opportunity_type: "A", opportunity_name: "No token" })).statusCode).toBe(401);
  });

  it("declares the opportunity rate-limit bucket", async () => {
    const doc = (await t.app.inject({ method: "GET", url: "/v1/openapi.json" })).json() as {
      paths: Record<string, Record<string, Record<string, unknown>>>;
    };
    expect(doc.paths["/v1/opportunities"]?.["post"]?.["x-rate-limit-buckets"]).toEqual(["user", "opportunity"]);
    expect(doc.paths["/v1/opportunities"]?.["post"]?.["x-access"]).toBe("active");
  });

  it("the same RPC called straight through PostgREST is refused (no gateway rate-limit bypass)", async () => {
    const token = await tokenFor("partner");
    const before = await admin.query<{ n: string }>("select count(*) as n from public.opportunity_tracker where title = 'PostgREST bypass attempt'");
    const res = await fetch(`${testEnv().SUPABASE_URL}/rest/v1/rpc/submit_opportunity`, {
      method: "POST",
      headers: { apikey: ANON_KEY, authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({ p_opportunity_type: "A", p_title: "PostgREST bypass attempt" }),
    });
    expect(res.status).toBe(403);
    expect(((await res.json()) as { code: string }).code).toBe("42501");
    const after = await admin.query<{ n: string }>("select count(*) as n from public.opportunity_tracker where title = 'PostgREST bypass attempt'");
    expect(after.rows[0]!.n).toBe(before.rows[0]!.n);
  });
});

describe("GET /v1/opportunities", () => {
  it("returns only the caller's own rows, even for an admin", async () => {
    const token = await tokenFor("admin1");
    const res = await t.app.inject({ method: "GET", url: "/v1/opportunities", headers: { authorization: `Bearer ${token}` } });
    expect(res.statusCode).toBe(200);
    const items = res.json().data.opportunities as Array<{ member_id: string }>;
    expect(items.every((i) => i.member_id === "b1111111-1111-4111-b111-111111111111")).toBe(true);
  });
});
