import type { Redis } from "ioredis";

/**
 * Replay cache for signed webhook deliveries: Redis SET NX on sha256(raw body)
 * for 24 h. Claimed only AFTER the signature check (unsigned junk cannot fill
 * it) and released when processing fails, so ERPNext's retry is processed
 * instead of being answered "duplicate".
 *
 * The database stays the authority on idempotency (unique erpnext_deal_id);
 * this cache only short-circuits exact re-deliveries. A Redis outage
 * therefore fails OPEN for this check.
 */
export interface ReplayStore {
  /** true = first delivery (claimed); false = seen within the TTL. Throws when Redis is unavailable. */
  claim(digest: string): Promise<boolean>;
  release(digest: string): Promise<void>;
}

export const REPLAY_TTL_SEC = 24 * 60 * 60;

export function createRedisReplayStore(redis: Redis, prefix = "wh:replay"): ReplayStore {
  return {
    async claim(digest) {
      const res = await redis.set(`${prefix}:${digest}`, "1", "EX", REPLAY_TTL_SEC, "NX");
      return res === "OK";
    },
    async release(digest) {
      await redis.del(`${prefix}:${digest}`);
    },
  };
}
