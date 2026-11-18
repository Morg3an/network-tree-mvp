import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { FastifyInstance } from "fastify";
import { makeApp, PERSONAS, postgrest, tokenFor, type Persona, type TestApp } from "./helpers.js";

let t: TestApp;
let app: FastifyInstance;

beforeAll(async () => {
  t = await makeApp();
  app = t.app;
});
afterAll(async () => {
  await t.close();
});

interface Me {
  member: { id: string; auth_id: string } | null;
  is_admin: boolean;
  identity_signals: unknown[];
  status_history: unknown[];
}

/** Phase 1 exit gate: /v1/me equals the PostgREST reads for every seed persona. */
describe.each(Object.keys(PERSONAS) as Persona[])("GET /v1/me parity — %s", (persona) => {
  it("matches PostgREST for member, is_admin, identity signals and status history", async () => {
    const token = await tokenFor(persona);
    const res = await app.inject({ method: "GET", url: "/v1/me", headers: { authorization: `Bearer ${token}` } });
    expect(res.statusCode).toBe(200);
    const me = (res.json() as { data: Me }).data;

    const authId = PERSONAS[persona].authId;
    const members = (await postgrest(token, `member?auth_id=eq.${authId}&select=*`)) as Me["member"][];
    expect(me.member).toEqual(members[0] ?? null);

    const isAdmin = await postgrest(token, "rpc/is_admin", { method: "POST", body: "{}" });
    expect(me.is_admin).toBe(isAdmin);

    const memberId = me.member?.id;
    expect(memberId).toBeDefined();
    const signals = await postgrest(token, `identity_signal?member_id=eq.${memberId}&select=*&order=created_at.asc,id.asc`);
    expect(me.identity_signals).toEqual(signals);

    const history = await postgrest(
      token,
      `status_history?member_id=eq.${memberId}&select=*&order=decided_at.desc,id.asc&limit=10`,
    );
    expect(me.status_history).toEqual(history);
  });
});

describe("GET /v1/me authentication", () => {
  it("401 without a token", async () => {
    const res = await app.inject({ method: "GET", url: "/v1/me" });
    expect(res.statusCode).toBe(401);
    expect(res.headers["www-authenticate"]).toMatch(/Bearer/);
    expect(res.json()).toMatchObject({ error: { code: "unauthorized" } });
  });

  it("401 for a malformed token", async () => {
    const res = await app.inject({ method: "GET", url: "/v1/me", headers: { authorization: "Bearer not.a.jwt" } });
    expect(res.statusCode).toBe(401);
  });

  it("401 for the anon key (role anon, HS256)", async () => {
    const { ANON_KEY } = await import("./helpers.js");
    const res = await app.inject({ method: "GET", url: "/v1/me", headers: { authorization: `Bearer ${ANON_KEY}` } });
    expect(res.statusCode).toBe(401);
  });

  it("401 for a tampered signature", async () => {
    const token = await tokenFor("partner");
    const [h, p, s] = token.split(".");
    const flipped = `${h}.${p}.${s!.slice(0, -2)}${s!.endsWith("AA") ? "BB" : "AA"}`;
    const res = await app.inject({ method: "GET", url: "/v1/me", headers: { authorization: `Bearer ${flipped}` } });
    expect(res.statusCode).toBe(401);
  });

  it("responses carry a server-generated request id and ignore the client's", async () => {
    const res = await app.inject({ method: "GET", url: "/v1/me", headers: { "x-request-id": "attacker-chosen" } });
    expect(res.headers["x-request-id"]).toMatch(/^[0-9a-f-]{36}$/);
    expect(res.json()).toMatchObject({ error: { request_id: res.headers["x-request-id"] } });
  });
});
