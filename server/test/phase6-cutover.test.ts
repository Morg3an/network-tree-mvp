// Phase 6 (20261113000000): the client RPCs and direct table writes are refused
// through PostgREST; the gateway is the only way in. Real HTTP against the local
// Kong/PostgREST, real tokens.
import type pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { ANON_KEY, adminPool, testEnv, tokenFor } from "./helpers.js";

const GATED = [
  "activate_member(uuid)",
  "cancel_group_event(uuid,text)",
  "confirm_value_event(uuid)",
  "create_group(text,text,boolean,numeric,text,integer,text,text,text)",
  "create_group_event(uuid,text,text,timestamp with time zone,timestamp with time zone,text,text,text,integer)",
  "create_invitation(text)",
  "decide_group_membership(uuid,text,text)",
  "decide_sanction(uuid,boolean)",
  "delete_group_message(uuid)",
  "dispatch_payout(uuid,text)",
  "edit_group_message(uuid,text)",
  "flag_member(uuid,text)",
  "grant_admin(uuid)",
  "invite_to_group(uuid,text)",
  "leave_group(uuid)",
  "moderate_group_message(uuid,text,text)",
  "post_group_message(uuid,text)",
  "process_redemption_request(uuid,text,text,text)",
  "publish_group_event(uuid)",
  "reactivate_member(uuid,text,boolean)",
  "record_skill_vouch(uuid,text)",
  "redeem_invitation(text,text,jsonb)",
  "report_group_message(uuid,text)",
  "request_redemption(numeric,text)",
  "request_to_join_group(uuid,integer)",
  "resolve_payout_attempt(uuid,text,text,text)",
  "revoke_admin(uuid)",
  "revoke_member(uuid,text)",
  "rsvp_group_event(uuid,text)",
  "set_group_event_attendance(uuid,uuid,boolean)",
  "set_group_lead(uuid,boolean)",
  "set_payout_destination(text,text,text,text,text)",
  "set_payout_profile(text,text)",
  "suspend_member(uuid,text)",
  "update_group(uuid,text,text,boolean,numeric,boolean,text,integer,text,text,text)",
  "update_group_event(uuid,text,text,timestamp with time zone,timestamp with time zone,text,text,text,integer)",
  "update_rule_config(text,jsonb)",
  "validate_invitation_token(text)",
  "verify_payout_profile(uuid,text,text)",
] as const;

const GUARD_MESSAGE = "This action is only available through the API gateway";

let admin: pg.Pool;
const argNames = new Map<string, string[]>();

beforeAll(async () => {
  admin = adminPool();
  for (const sig of GATED) {
    const r = await admin.query<{ names: string[] | null }>(
      "select proargnames as names from pg_proc where oid = $1::regprocedure",
      [`public.${sig}`],
    );
    argNames.set(sig, r.rows[0]?.names ?? []);
  }
});

afterAll(async () => {
  await admin.end();
});

async function rpc(name: string, body: Record<string, unknown>, token?: string): Promise<Response> {
  return fetch(`${testEnv().SUPABASE_URL}/rest/v1/rpc/${name}`, {
    method: "POST",
    headers: {
      apikey: ANON_KEY,
      ...(token ? { authorization: `Bearer ${token}` } : {}),
      "content-type": "application/json",
    },
    body: JSON.stringify(body),
  });
}

describe("Phase 6: PostgREST is closed for client mutations", () => {
  it.each(GATED)("PostgREST /rpc %s as an admin → 403 42501 from the gateway guard", async (sig) => {
    const token = await tokenFor("admin1");
    const name = sig.slice(0, sig.indexOf("("));
    const body = Object.fromEntries((argNames.get(sig) ?? []).map((n) => [n, null]));
    const res = await rpc(name, body, token);
    const json = (await res.json()) as { code?: string; message?: string };
    expect(res.status).toBe(403);
    expect(json.code).toBe("42501");
    expect(json.message).toBe(GUARD_MESSAGE);
  });

  it("anon /rpc validate_invitation_token → refused by the guard", async () => {
    const res = await rpc("validate_invitation_token", { p_token: "x".repeat(43) });
    const json = (await res.json()) as { code?: string; message?: string };
    expect([401, 403]).toContain(res.status);
    expect(json.code).toBe("42501");
  });

  it("anon /rpc get_network → not executable", async () => {
    const res = await rpc("get_network", {});
    expect([401, 403, 404]).toContain(res.status);
  });

  it("direct INSERT into opportunity_tracker as a member → 403, no row", async () => {
    const token = await tokenFor("partner");
    const title = `phase6 direct insert ${Date.now()}`;
    const res = await fetch(`${testEnv().SUPABASE_URL}/rest/v1/opportunity_tracker`, {
      method: "POST",
      headers: { apikey: ANON_KEY, authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({
        member_id: "b3333333-3333-4333-b333-333333333333",
        title,
        opportunity_type: "A",
        status: "Submitted",
      }),
    });
    expect(res.status).toBe(403);
    expect(((await res.json()) as { code: string }).code).toBe("42501");
    const n = await admin.query<{ n: string }>("select count(*) as n from public.opportunity_tracker where title = $1", [title]);
    expect(n.rows[0]!.n).toBe("0");
  });

  it("anon table read → refused", async () => {
    const res = await fetch(`${testEnv().SUPABASE_URL}/rest/v1/member?select=id&limit=1`, { headers: { apikey: ANON_KEY } });
    expect([401, 403]).toContain(res.status);
  });
});
