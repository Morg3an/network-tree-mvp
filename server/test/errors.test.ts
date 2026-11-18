import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { sql } from "drizzle-orm";
import { z } from "zod";
import { defineRoute } from "../src/http/route.js";
import { withAccess } from "../src/plugins/access.js";
import { mapSqlState } from "../src/plugins/errors.js";
import { makeApp, tokenFor, type TestApp } from "./helpers.js";

/**
 * Error bodies never carry database text, constraint names or stacks —
 * except 22023, whose RPC messages are written for end users.
 * Test routes run real statements through withAccess as the partner.
 */
let t: TestApp;

const statements: Record<string, ReturnType<typeof sql>> = {
  // 42501: authenticated has no grant on rule_config.
  forbidden: sql`select * from public.rule_config`,
  // 22023 raised by the RPC with a user-facing message.
  rpc_message: sql`select public.request_redemption(-1, null, null)`,
  // 22012 is unmapped → generic 500.
  unmapped: sql`select 1 / 0`,
  // 22P02 (invalid uuid text) → 422 generic.
  invalid_text: sql`select 'not-a-uuid'::uuid`,
};

beforeAll(async () => {
  t = await makeApp({
    extraRoutes: (app) => {
      defineRoute(app, {
        method: "GET",
        url: "/v1/__test/sql/:name",
        summary: "test",
        tag: "test",
        access: "active",
        params: z.object({ name: z.enum(Object.keys(statements) as [string, ...string[]]) }),
        response: z.unknown(),
        handler: async ({ req, params }) =>
          withAccess(req, t.pools, async ({ tx }) => {
            await tx.execute(statements[params.name]!);
            return null;
          }),
      });
      defineRoute(app, {
        method: "GET",
        url: "/v1/__test/admin-sql",
        summary: "test",
        tag: "test",
        access: "admin",
        response: z.unknown(),
        handler: async ({ req }) =>
          withAccess(req, t.pools, async ({ tx }) => {
            await tx.execute(sql`select * from public.rule_config`);
            return null;
          }),
      });
      defineRoute(app, {
        method: "POST",
        url: "/v1/__test/echo",
        summary: "test",
        tag: "test",
        access: "user",
        body: z.object({ n: z.number() }),
        response: z.object({ n: z.number() }),
        handler: async ({ body }) => body,
      });
      defineRoute(app, {
        method: "GET",
        url: "/v1/__test/bad-contract",
        summary: "test",
        tag: "test",
        access: "user",
        response: z.object({ n: z.number() }),
        handler: async () => ({ n: "SECRET-INTERNAL-VALUE" }) as unknown as { n: number },
      });
    },
  });
});
afterAll(async () => {
  await t.close();
});

const DB_TEXT = /permission denied|rule_config|division|uuid|syntax|relation|column|constraint|pg_|SQLSTATE|at .*\.ts/i;

async function call(url: string, init: { method?: "GET" | "POST"; body?: string; headers?: Record<string, string> } = {}) {
  return t.app.inject({
    method: init.method ?? "GET",
    url,
    headers: { authorization: `Bearer ${await tokenFor("partner")}`, ...(init.headers ?? {}) },
    ...(init.body !== undefined ? { body: init.body } : {}),
  });
}

describe("SQLSTATE mapping over real statements", () => {
  it("42501 → 403 generic", async () => {
    const res = await call("/v1/__test/sql/forbidden");
    expect(res.statusCode).toBe(403);
    expect(res.json().error).toMatchObject({ code: "forbidden", message: "You are not allowed to do that" });
    expect(res.body).not.toMatch(DB_TEXT);
  });

  it("42501 on an admin route → 404 for a non-admin", async () => {
    const res = await call("/v1/__test/admin-sql");
    expect(res.statusCode).toBe(404);
  });

  it("22023 → 422 carrying the RPC's user-facing message", async () => {
    const res = await call("/v1/__test/sql/rpc_message");
    expect(res.statusCode).toBe(422);
    expect(res.json().error.message).toBe("The requested amount must be greater than zero");
  });

  it("unmapped SQLSTATE → 500 with only a request id", async () => {
    const res = await call("/v1/__test/sql/unmapped");
    expect(res.statusCode).toBe(500);
    expect(res.json()).toEqual({
      error: { code: "internal", message: "Something went wrong", request_id: res.headers["x-request-id"] },
    });
  });

  it("22P02 → 422 generic", async () => {
    const res = await call("/v1/__test/sql/invalid_text");
    expect(res.statusCode).toBe(422);
    expect(res.body).not.toMatch(DB_TEXT);
  });

  it("mapSqlState covers the plan table", () => {
    expect(mapSqlState("23505", "x", false)?.status).toBe(409);
    expect(mapSqlState("23001", "x", false)?.status).toBe(409);
    expect(mapSqlState("P0002", "x", false)?.status).toBe(404);
    expect(mapSqlState("40001", "x", false)).toMatchObject({ status: 409, retryable: true });
    expect(mapSqlState("23514", "secret detail", false)?.message).not.toContain("secret");
  });
});

describe("request and response contracts", () => {
  it("valid JSON body passes", async () => {
    const res = await call("/v1/__test/echo", { method: "POST", body: '{"n":1}', headers: { "content-type": "application/json" } });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ data: { n: 1 } });
  });

  it("malformed JSON → 400 without parser detail", async () => {
    const res = await call("/v1/__test/echo", { method: "POST", body: '{"n":', headers: { "content-type": "application/json" } });
    expect(res.statusCode).toBe(400);
    expect(res.json().error.code).toBe("bad_request");
    expect(res.body).not.toMatch(/Unexpected|position|JSON/);
  });

  it("body over 64 KiB → 413", async () => {
    const res = await call("/v1/__test/echo", {
      method: "POST",
      body: JSON.stringify({ n: 1, pad: "x".repeat(70 * 1024) }),
      headers: { "content-type": "application/json" },
    });
    expect(res.statusCode).toBe(413);
  });

  it("unsupported content type → 415", async () => {
    const res = await call("/v1/__test/echo", { method: "POST", body: "n=1", headers: { "content-type": "application/x-www-form-urlencoded" } });
    expect(res.statusCode).toBe(415);
  });

  it("a response that breaks its contract → 500, value not leaked", async () => {
    const res = await call("/v1/__test/bad-contract");
    expect(res.statusCode).toBe(500);
    expect(res.body).not.toContain("SECRET-INTERNAL-VALUE");
  });
});
