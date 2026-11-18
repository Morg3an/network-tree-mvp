import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { sql } from "drizzle-orm";
import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { defineRoute } from "../src/http/route.js";
import { withAccess } from "../src/plugins/access.js";
import { firstRow } from "../src/db/context.js";
import { makeApp, postgrest, testEnv, tokenFor, type TestApp } from "./helpers.js";
import { buildApp } from "../src/app.js";
import { createPools } from "../src/db/pools.js";

let t: TestApp;

beforeAll(async () => {
  t = await makeApp({
    extraRoutes: (app) => {
      // Test-only route exercising the `active` access level.
      defineRoute(app, {
        method: "GET",
        url: "/v1/__test/active",
        summary: "test",
        tag: "test",
        access: "active",
        response: z.object({ member_id: z.guid(), uid: z.guid() }),
        handler: async ({ req }) =>
          withAccess(req, t.pools, async ({ tx, memberId }) => {
            const r = firstRow<{ uid: string }>(await tx.execute(sql`select auth.uid()::text as uid`));
            return { member_id: memberId!, uid: r!.uid };
          }),
      });
    },
  });
});
afterAll(async () => {
  await t.close();
});

const get = async (url: string, token?: string) =>
  t.app.inject({ method: "GET", url, headers: token ? { authorization: `Bearer ${token}` } : {} });

describe("admin routes (Phase 2 exit gate)", () => {
  it("an admin gets the directory, identical to PostgREST", async () => {
    const token = await tokenFor("admin1");
    const res = await get("/v1/members?limit=200", token);
    expect(res.statusCode).toBe(200);
    const data = res.json().data as { members: unknown[]; open_sanctions: unknown[]; limit: number };
    expect(data.limit).toBe(200);
    expect(data.members).toEqual(await postgrest(token, "member?select=*&order=created_at.desc,id.asc&limit=200"));
    expect(data.open_sanctions).toEqual(await postgrest(token, "rpc/open_sanctions", { method: "POST", body: "{}" }));
    expect(data.members.length).toBeGreaterThanOrEqual(3);
  });

  it("a member gets a 404 indistinguishable from a route that does not exist", async () => {
    const token = await tokenFor("partner");
    const admin = await get("/v1/members", token);
    const missing = await get("/v1/definitely-not-a-route", token);
    expect(admin.statusCode).toBe(404);
    expect(missing.statusCode).toBe(404);
    const strip = (b: { error: Record<string, unknown> }) => ({ ...b.error, request_id: undefined });
    expect(strip(admin.json())).toEqual(strip(missing.json()));
  });

  it("unauthenticated callers get 401 on admin, member and unknown /v1 paths alike", async () => {
    for (const url of ["/v1/members", "/v1/me", "/v1/definitely-not-a-route"]) {
      expect((await get(url)).statusCode).toBe(401);
    }
  });

  it("query validation reports paths, not values", async () => {
    const res = await get("/v1/members?limit=not-a-number-SENTINEL", await tokenFor("admin1"));
    expect(res.statusCode).toBe(400);
    expect(res.body).not.toContain("SENTINEL");
    expect(res.json().error.issues[0].path).toBe("query.limit");
  });
});

describe("active routes", () => {
  it("an active member passes and the handler sees their member id", async () => {
    const res = await get("/v1/__test/active", await tokenFor("partner"));
    expect(res.statusCode).toBe(200);
    expect(res.json().data).toEqual({
      member_id: "b3333333-3333-4333-b333-333333333333",
      uid: "a3333333-3333-4333-a333-333333333333",
    });
  });
});

describe("route declarations are enforced at startup", () => {
  const build = (extraRoutes: (app: FastifyInstance) => void) => {
    const env = testEnv();
    const pools = createPools(env);
    return buildApp({
      env,
      pools,
      limiter: { hit: async () => ({ allowed: true, limit: 1, remaining: 1, resetSec: 1 }) },
      replay: { claim: async () => true, release: async () => undefined },
      extraRoutes,
    }).finally(
      () => pools.close(),
    );
  };

  it("a /v1 route without an access level refuses to register", async () => {
    await expect(build((app) => void app.get("/v1/undeclared", async () => ({})))).rejects.toThrow(/must declare config.access/);
  });

  it("a public /v1 route without an IP bucket refuses to register", async () => {
    await expect(
      build((app) => void app.get("/v1/open", { config: { access: "public" } }, async () => ({}))),
    ).rejects.toThrow(/must declare a 'public' or 'webhook'/);
  });
});
