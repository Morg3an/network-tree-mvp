import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { randomUUID } from "node:crypto";
import type { Redis } from "ioredis";
import { z } from "zod";
import { defineRoute } from "../src/http/route.js";
import { createRedisRateLimiter, type RateLimiter } from "../src/plugins/rate-limit.js";
import { makeApp, testRedis, tokenFor, type TestApp } from "./helpers.js";

let redis: Redis;
beforeAll(() => {
  redis = testRedis();
});
afterAll(() => {
  redis.disconnect();
});

describe("Redis fixed-window limiter", () => {
  it("allows up to the limit, then denies until the window rolls", async () => {
    let clock = 1_800_000_000_000;
    const limiter = createRedisRateLimiter(redis, `rl-unit-${randomUUID()}`, () => clock);
    const subject = randomUUID();
    const results = [];
    for (let i = 0; i < 4; i++) results.push(await limiter.hit("redemption", subject));
    expect(results.map((r) => r.allowed)).toEqual([true, true, true, false]);
    expect(results[2]!.remaining).toBe(0);
    expect(results[3]!.resetSec).toBeGreaterThan(0);
    expect(results[3]!.resetSec).toBeLessThanOrEqual(60);

    clock += 60_000; // next window
    expect((await limiter.hit("redemption", subject)).allowed).toBe(true);
  });

  it("multi-window buckets: the daily cap holds even when each minute is under its limit", async () => {
    let clock = 1_800_000_000_000 - (1_800_000_000_000 % 86_400_000); // start of a day window
    const limiter = createRedisRateLimiter(redis, `rl-unit-${randomUUID()}`, () => clock);
    const subject = randomUUID();
    let allowed = 0;
    for (let minute = 0; minute < 6; minute++) {
      for (let i = 0; i < 10; i++) if ((await limiter.hit("invitations", subject)).allowed) allowed++;
      clock += 60_000;
    }
    expect(allowed).toBe(50); // 10/min × 5 minutes, then the 50/day cap
  });

  it("subjects never share a bucket", async () => {
    const limiter = createRedisRateLimiter(redis, `rl-unit-${randomUUID()}`);
    for (let i = 0; i < 3; i++) await limiter.hit("redemption", "subject-a");
    expect((await limiter.hit("redemption", "subject-a")).allowed).toBe(false);
    expect((await limiter.hit("redemption", "subject-b")).allowed).toBe(true);
  });
});

const tightRoute = (app: Parameters<NonNullable<Parameters<typeof makeApp>[0]>["extraRoutes"] & {}>[0]) => {
  defineRoute(app, {
    method: "POST",
    url: "/v1/__test/redeem-like",
    summary: "test",
    tag: "test",
    access: "user",
    buckets: ["redemption"],
    response: z.object({ ok: z.boolean() }),
    handler: async () => ({ ok: true }),
  });
};

async function post(t: TestApp, token: string) {
  return t.app.inject({ method: "POST", url: "/v1/__test/redeem-like", headers: { authorization: `Bearer ${token}` } });
}

describe("route buckets (enforce mode)", () => {
  let t: TestApp;
  beforeAll(async () => {
    t = await makeApp({ extraRoutes: tightRoute });
  });
  afterAll(async () => {
    await t.close();
  });

  it("the 4th request in a minute gets 429 with Retry-After and RateLimit headers", async () => {
    const token = await tokenFor("partner");
    const codes = [];
    for (let i = 0; i < 4; i++) codes.push((await post(t, token)).statusCode);
    expect(codes).toEqual([200, 200, 200, 429]);
    const res = await post(t, token);
    expect(res.headers["retry-after"]).toMatch(/^\d+$/);
    expect(res.headers["ratelimit-remaining"]).toBe("0");
    expect(res.json().error).toMatchObject({ code: "rate_limited", retryable: true });
  });

  it("the bucket is keyed on identity: a freshly issued token does not reset it", async () => {
    const fresh = await tokenFor("partner", { fresh: true });
    expect((await post(t, fresh)).statusCode).toBe(429);
    // A different member is unaffected.
    expect((await post(t, await tokenFor("admin2"))).statusCode).toBe(200);
  });
});

describe("monitor mode (risk R12)", () => {
  it("logs instead of rejecting", async () => {
    const t = await makeApp({ env: { RATE_LIMIT_MODE: "monitor" }, extraRoutes: tightRoute });
    try {
      const token = await tokenFor("admin1");
      const codes = [];
      for (let i = 0; i < 5; i++) codes.push((await post(t, token)).statusCode);
      expect(codes).toEqual([200, 200, 200, 200, 200]);
    } finally {
      await t.close();
    }
  });
});

describe("Redis outage", () => {
  const broken: RateLimiter = {
    hit: async () => {
      throw new Error("ECONNREFUSED");
    },
  };

  it("fail-closed buckets answer 503; fail-open buckets keep serving", async () => {
    const t = await makeApp({ limiter: broken, extraRoutes: tightRoute });
    try {
      const token = await tokenFor("partner");
      const money = await post(t, token);
      expect(money.statusCode).toBe(503);
      expect(money.json().error).toMatchObject({ code: "unavailable", retryable: true });
      // /v1/me only uses the fail-open ip + user buckets.
      const me = await t.app.inject({ method: "GET", url: "/v1/me", headers: { authorization: `Bearer ${token}` } });
      expect(me.statusCode).toBe(200);
    } finally {
      await t.close();
    }
  });
});

describe("client IP and forwarding headers", () => {
  const spray = async (t: TestApp, n: number, forwarded: (i: number) => string) => {
    const codes: number[] = [];
    for (let i = 0; i < n; i++) {
      const res = await t.app.inject({
        method: "GET",
        url: "/v1/openapi.json",
        headers: { "x-forwarded-for": forwarded(i) },
        remoteAddress: "10.9.9.9",
      });
      codes.push(res.statusCode);
    }
    return codes;
  };

  it("without trusted proxies, a spoofed X-Forwarded-For cannot mint fresh buckets", async () => {
    const t = await makeApp();
    try {
      const codes = await spray(t, 21, (i) => `203.0.113.${i}`);
      expect(codes.slice(0, 20).every((c) => c === 200)).toBe(true);
      expect(codes[20]).toBe(429); // public bucket: 20/min per socket IP
    } finally {
      await t.close();
    }
  });

  it("behind a configured load balancer, the forwarded client IP is used", async () => {
    const t = await makeApp({ env: { TRUST_PROXY_CIDRS: "10.9.9.9/32" } });
    try {
      const codes = await spray(t, 25, (i) => `203.0.113.${i}`);
      expect(codes.every((c) => c === 200)).toBe(true); // 25 distinct clients
    } finally {
      await t.close();
    }
  });
});
