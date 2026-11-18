import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { sql } from "drizzle-orm";
import { withUser } from "../src/db/context.js";
import { eventually, makeApp, PERSONAS, tokenFor, type TestApp } from "./helpers.js";

let t: TestApp;
beforeAll(async () => {
  t = await makeApp();
});
afterAll(async () => {
  await t.close();
});

describe("CORS (exact allowlist)", () => {
  const preflight = (origin: string) =>
    t.app.inject({
      method: "OPTIONS",
      url: "/v1/me",
      headers: { origin, "access-control-request-method": "GET", "access-control-request-headers": "authorization" },
    });

  it("allowed origin: 204 preflight with methods, headers and max-age; no credentials", async () => {
    const res = await preflight("http://localhost:8080");
    expect(res.statusCode).toBe(204);
    expect(res.headers["access-control-allow-origin"]).toBe("http://localhost:8080");
    expect(res.headers["access-control-allow-headers"]).toContain("authorization");
    expect(res.headers["access-control-max-age"]).toBe("600");
    expect(res.headers["access-control-allow-credentials"]).toBeUndefined();
    expect(res.headers["vary"]).toContain("Origin");
  });

  it.each(["https://evil.example", "http://localhost:8080.evil.example", "null", "http://LOCALHOST:8080"])(
    "origin %s: preflight refused, no CORS headers",
    async (origin) => {
      const res = await preflight(origin);
      expect(res.statusCode).toBe(403);
      expect(res.headers["access-control-allow-origin"]).toBeUndefined();
    },
  );

  it("simple requests echo only allowlisted origins", async () => {
    const token = await tokenFor("partner");
    const ok = await t.app.inject({ method: "GET", url: "/v1/me", headers: { origin: "http://localhost:8080", authorization: `Bearer ${token}` } });
    expect(ok.headers["access-control-allow-origin"]).toBe("http://localhost:8080");
    expect(ok.headers["access-control-expose-headers"]).toContain("x-request-id");
    const evil = await t.app.inject({ method: "GET", url: "/v1/me", headers: { origin: "https://evil.example", authorization: `Bearer ${token}` } });
    expect(evil.headers["access-control-allow-origin"]).toBeUndefined();
  });
});

describe("security headers", () => {
  it("are set on success and error responses", async () => {
    for (const res of [
      await t.app.inject({ method: "GET", url: "/healthz" }),
      await t.app.inject({ method: "GET", url: "/v1/me" }),
      await t.app.inject({ method: "GET", url: "/v1/openapi.json" }),
    ]) {
      expect(res.headers["cross-origin-resource-policy"]).toBe("same-origin");
      expect(res.headers["cross-origin-opener-policy"]).toBe("same-origin");
      expect(res.headers["x-content-type-options"]).toBe("nosniff");
      expect(res.headers["x-frame-options"]).toBe("DENY");
      expect(res.headers["referrer-policy"]).toBe("no-referrer");
      expect(res.headers["content-security-policy"]).toBe("default-src 'none'; frame-ancestors 'none'");
      expect(res.headers["cache-control"]).toBe("no-store");
      expect(res.headers["strict-transport-security"]).toBeUndefined(); // not in test env
      expect(res.headers["x-powered-by"]).toBeUndefined();
    }
  });

  it("HSTS is sent in production", async () => {
    // testEnv() pins NODE_ENV=test, so exercise the header plugin directly.
    const { registerCorsAndHeaders } = await import("../src/plugins/cors.js");
    const Fastify = (await import("fastify")).default;
    const app = Fastify();
    registerCorsAndHeaders(app, { NODE_ENV: "production", CORS_ORIGINS: [] } as never);
    app.get("/x", async () => ({}));
    const res = await app.inject({ method: "GET", url: "/x" });
    expect(res.headers["strict-transport-security"]).toBe("max-age=31536000; includeSubDomains");
    await app.close();
  });
});

describe("audit log", () => {
  const auditRow = (requestId: string) =>
    eventually(async () => {
      // Read back through the real RLS path: admins see audit rows.
      const rows = await withUser(t.pools.api, { authId: PERSONAS.admin1.authId, claims: {} }, async (tx) =>
        (await tx.execute(sql`select auth_id::text, method, route, status_code, error_code, host(client_ip) as ip
                               from public.gateway_audit_log where request_id = ${requestId}::uuid`)).rows,
      );
      return rows[0];
    });

  it("records unauthenticated attempts with the route pattern and error code", async () => {
    const res = await t.app.inject({ method: "GET", url: "/v1/members?limit=5" });
    expect(res.statusCode).toBe(401);
    expect(await auditRow(res.headers["x-request-id"] as string)).toEqual({
      auth_id: null,
      method: "GET",
      route: "/v1/members",
      status_code: 401,
      error_code: "unauthorized",
      ip: "127.0.0.1",
    });
  });

  it("records admin-route access with the verified identity", async () => {
    const res = await t.app.inject({ method: "GET", url: "/v1/members", headers: { authorization: `Bearer ${await tokenFor("admin1")}` } });
    expect(res.statusCode).toBe(200);
    expect(await auditRow(res.headers["x-request-id"] as string)).toMatchObject({
      auth_id: PERSONAS.admin1.authId,
      status_code: 200,
      error_code: null,
    });
  });

  it("records a member's probe of an admin route as a 404", async () => {
    const res = await t.app.inject({ method: "GET", url: "/v1/members", headers: { authorization: `Bearer ${await tokenFor("partner")}` } });
    expect(await auditRow(res.headers["x-request-id"] as string)).toMatchObject({
      auth_id: PERSONAS.partner.authId,
      status_code: 404,
      error_code: "not_found",
    });
  });

  it("does not record ordinary successful member reads", async () => {
    const res = await t.app.inject({ method: "GET", url: "/v1/me", headers: { authorization: `Bearer ${await tokenFor("partner")}` } });
    expect(res.statusCode).toBe(200);
    await new Promise((r) => setTimeout(r, 300));
    const rows = await withUser(t.pools.api, { authId: PERSONAS.admin1.authId, claims: {} }, async (tx) =>
      (await tx.execute(sql`select 1 from public.gateway_audit_log where request_id = ${res.headers["x-request-id"] as string}::uuid`)).rows,
    );
    expect(rows).toEqual([]);
  });

  it("members cannot read the log; the gateway role cannot read it directly", async () => {
    const rows = await withUser(t.pools.api, { authId: PERSONAS.partner.authId, claims: {} }, async (tx) =>
      (await tx.execute(sql`select count(*)::int as n from public.gateway_audit_log`)).rows,
    );
    expect(rows).toEqual([{ n: 0 }]);
    await expect(t.pools.raw.api.query("select 1 from public.gateway_audit_log")).rejects.toMatchObject({ code: "42501" });
  });
});

describe("OpenAPI", () => {
  it("is public, lists every /v1 route with its access level", async () => {
    const res = await t.app.inject({ method: "GET", url: "/v1/openapi.json" });
    expect(res.statusCode).toBe(200);
    const doc = res.json() as { openapi: string; paths: Record<string, Record<string, Record<string, unknown>>> };
    expect(doc.openapi).toBe("3.1.0");
    expect(doc.paths["/v1/me"]?.["get"]?.["x-access"]).toBe("user");
    const members = doc.paths["/v1/members"]?.["get"] as { "x-access": string; parameters: Array<{ name: string }>; security: unknown[] };
    expect(members["x-access"]).toBe("admin");
    expect(members.parameters.map((p) => p.name)).toEqual(["limit", "offset"]);
    expect(members.security).toEqual([{ bearer: [] }]);
  });
});
