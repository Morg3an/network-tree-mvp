import { Redis } from "ioredis";
import { loadEnv } from "./env.js";
import { assertRolePosture, createPools } from "./db/pools.js";
import { createRedisRateLimiter } from "./plugins/rate-limit.js";
import { createRedisReplayStore } from "./modules/webhooks/replay.js";
import { buildApp } from "./app.js";

const env = loadEnv();
const pools = createPools(env);

// Refuse to boot unless both pools connect as their least-privilege roles.
await assertRolePosture(pools.raw.api, "api_authenticator", ["anon", "authenticated"]);
await assertRolePosture(pools.raw.ingest, "webhook_ingest", []);

const redis = new Redis(env.REDIS_URL, {
  // Fail fast instead of queueing: the limiter decides fail-open/closed per bucket.
  enableOfflineQueue: false,
  maxRetriesPerRequest: 1,
  connectTimeout: 2_000,
  commandTimeout: 500,
});
redis.on("error", () => undefined); // surfaced per request by the limiter

const app = await buildApp({
  env,
  pools,
  limiter: createRedisRateLimiter(redis),
  replay: createRedisReplayStore(redis),
});
if (!env.ERPNEXT_WEBHOOK_SECRET) app.log.warn("ERPNEXT_WEBHOOK_SECRET unset: /v1/webhooks/erpnext/* answer 503");
if (!env.inviteSealKey) app.log.warn("INVITE_SEAL_PUBLIC_KEY unset: invitations are created without e-mail");
if (env.PAYOUT_DISPATCH === "intasend" && !env.INTASEND_WEBHOOK_CHALLENGE) {
  app.log.warn("INTASEND_WEBHOOK_CHALLENGE unset: /v1/webhooks/intasend answers 503 (the worker still polls payout status)");
}
if (env.RATE_LIMIT_MODE === "monitor") app.log.warn("rate limits in MONITOR mode: exceeding requests are logged, not rejected");

const shutdown = async (signal: string) => {
  app.log.info({ signal }, "shutting down");
  await app.close();
  await pools.close();
  redis.disconnect();
  process.exit(0);
};
process.once("SIGTERM", () => void shutdown("SIGTERM"));
process.once("SIGINT", () => void shutdown("SIGINT"));

await app.listen({ host: env.HOST, port: env.PORT });
