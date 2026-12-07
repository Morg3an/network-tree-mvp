import type { Redis } from "ioredis";
import type { FastifyReply, FastifyRequest } from "fastify";
import { HttpError } from "./errors.js";

/**
 * Fixed-window rate limits in Redis (plan §3 table). Buckets keyed by the
 * verified auth id use the identity, not the token string, so refreshing a
 * token does not reset a bucket.
 */
export type BucketName =
  | "ip"
  | "user"
  | "invitations"
  | "opportunity"
  | "redemption"
  | "public"
  | "webhook"
  | "group_post";

interface Window {
  limit: number;
  windowSec: number;
}
interface Bucket {
  key: "principal" | "ip";
  windows: readonly Window[];
  /** When Redis is unavailable: true → 503, false → allow and log. */
  failClosed: boolean;
}

export const BUCKETS: Readonly<Record<BucketName, Bucket>> = {
  /** Every /v1 request, before authentication (dampens token spraying and probing). */
  ip: { key: "ip", windows: [{ limit: 300, windowSec: 60 }], failClosed: false },
  /** Every authenticated request. */
  user: { key: "principal", windows: [{ limit: 120, windowSec: 60 }], failClosed: false },
  invitations: {
    key: "principal",
    windows: [
      { limit: 10, windowSec: 60 },
      { limit: 50, windowSec: 86_400 },
    ],
    failClosed: true,
  },
  opportunity: { key: "principal", windows: [{ limit: 10, windowSec: 60 }], failClosed: true },
  redemption: { key: "principal", windows: [{ limit: 3, windowSec: 60 }], failClosed: true },
  /** Public routes (join validate/redeem, OpenAPI). */
  public: { key: "ip", windows: [{ limit: 20, windowSec: 60 }], failClosed: true },
  /** ERPNext inbound, applied before signature verification. */
  webhook: { key: "ip", windows: [{ limit: 120, windowSec: 60 }], failClosed: false },
  /** Group chat posts, edits and reports (a spam cost guard, not a security boundary). */
  group_post: { key: "principal", windows: [{ limit: 20, windowSec: 60 }], failClosed: false },
};

export interface Decision {
  allowed: boolean;
  limit: number;
  remaining: number;
  /** Seconds until the most constraining window resets. */
  resetSec: number;
}

export interface RateLimiter {
  hit(bucket: BucketName, subject: string): Promise<Decision>;
}

// INCR + set expiry on first hit; returns {count, pttl}. Atomic per key.
const HIT_SCRIPT = `
local c = redis.call('INCR', KEYS[1])
if c == 1 then redis.call('PEXPIRE', KEYS[1], ARGV[1]) end
local t = redis.call('PTTL', KEYS[1])
return {c, t}`;

export function createRedisRateLimiter(redis: Redis, prefix = "rl", now: () => number = Date.now): RateLimiter {
  return {
    async hit(bucketName, subject) {
      const bucket = BUCKETS[bucketName];
      const decisions: Decision[] = [];
      for (const w of bucket.windows) {
        const windowMs = w.windowSec * 1000;
        const slot = Math.floor(now() / windowMs);
        const key = `${prefix}:${bucketName}:${w.windowSec}:${subject}:${slot}`;
        const [count, pttl] = (await redis.eval(HIT_SCRIPT, 1, key, String(windowMs))) as [number, number];
        decisions.push({
          allowed: count <= w.limit,
          limit: w.limit,
          remaining: Math.max(0, w.limit - count),
          resetSec: Math.max(1, Math.ceil((pttl > 0 ? pttl : windowMs) / 1000)),
        });
      }
      // The first exhausted window decides; otherwise report the one closest to its limit.
      const denied = decisions.find((d) => !d.allowed);
      if (denied) return denied;
      return decisions.reduce((a, b) => (b.remaining < a.remaining ? b : a));
    },
  };
}

declare module "fastify" {
  interface FastifyContextConfig {
    /** Route-specific buckets, in addition to `ip` (all /v1) and `user` (authenticated /v1). */
    buckets?: readonly BucketName[];
  }
}

export interface RateLimitOptions {
  limiter: RateLimiter;
  mode: "enforce" | "monitor";
}

/** Applies the given buckets to the request; throws 429 (enforce) or logs (monitor). */
export async function applyBuckets(
  req: FastifyRequest,
  reply: FastifyReply,
  names: readonly BucketName[],
  { limiter, mode }: RateLimitOptions,
): Promise<void> {
  for (const name of names) {
    const bucket = BUCKETS[name];
    const subject = bucket.key === "ip" ? req.ip : req.principal?.authId;
    if (!subject) continue;
    let decision: Decision;
    try {
      decision = await limiter.hit(name, subject);
    } catch (err) {
      req.log.warn({ err, bucket: name }, "rate limiter unavailable");
      if (bucket.failClosed) {
        throw new HttpError(503, "unavailable", "Service temporarily unavailable", { "retry-after": "5" }, true);
      }
      continue;
    }
    reply.header("ratelimit-limit", String(decision.limit));
    reply.header("ratelimit-remaining", String(decision.remaining));
    reply.header("ratelimit-reset", String(decision.resetSec));
    if (!decision.allowed) {
      if (mode === "monitor") {
        req.log.warn({ bucket: name, subjectKind: bucket.key }, "rate limit exceeded (monitor mode, allowed)");
        continue;
      }
      throw new HttpError(429, "rate_limited", "Too many requests", { "retry-after": String(decision.resetSec) }, true);
    }
  }
}
