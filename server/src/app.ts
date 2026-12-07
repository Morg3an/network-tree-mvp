import { randomUUID } from "node:crypto";
import Fastify, { type FastifyInstance } from "fastify";
import type { Env } from "./env.js";
import type { Pools } from "./db/pools.js";
import { authenticateV1, createAuthenticator, type Authenticator } from "./plugins/auth.js";
import { registerErrorHandling } from "./plugins/errors.js";
import { registerCorsAndHeaders } from "./plugins/cors.js";
import { registerAudit } from "./plugins/audit.js";
import { createPasswordPolicy } from "./security/password.js";
import { applyBuckets, type RateLimiter } from "./plugins/rate-limit.js";
import { buildOpenApi } from "./http/openapi.js";
import { routeDocs } from "./http/route.js";
import { authRoutes } from "./modules/auth/routes.js";
import { groupsRoutes } from "./modules/groups/routes.js";
import { groupEventRoutes } from "./modules/groups/events.js";
import { groupChatRoutes } from "./modules/groups/chat.js";
import { invitationsRoutes } from "./modules/invitations/routes.js";
import { ledgerRoutes } from "./modules/ledger/routes.js";
import { membersRoutes } from "./modules/members/routes.js";
import { opportunitiesRoutes } from "./modules/opportunities/routes.js";
import { redemptionsRoutes } from "./modules/redemptions/routes.js";
import { payoutsRoutes } from "./modules/payouts/routes.js";
import { payoutDispatchRoutes } from "./modules/payout-dispatch/routes.js";
import { webhooksRoutes } from "./modules/webhooks/routes.js";
import type { ReplayStore } from "./modules/webhooks/replay.js";

export interface AppDeps {
  env: Env;
  pools: Pools;
  limiter: RateLimiter;
  /** Webhook replay cache (Redis SET NX, 24 h). */
  replay: ReplayStore;
  /** Clock for the webhook sent_at window (tests). */
  now?: () => number;
  /** Injected in tests; defaults to the remote JWKS authenticator. */
  auth?: Authenticator;
  /** Test hook: register extra routes before the app is sealed. */
  extraRoutes?: (app: FastifyInstance) => void | Promise<void>;
}

export async function buildApp({ env, pools, limiter, replay, now, auth, extraRoutes }: AppDeps): Promise<FastifyInstance> {
  const app = Fastify({
    logger:
      env.LOG_LEVEL === "silent"
        ? false
        : {
            level: env.LOG_LEVEL,
            redact: {
              paths: ["req.headers.authorization", "req.headers.cookie", "req.headers.apikey"],
              censor: "[redacted]",
            },
          },
    // Request ids are always generated here; inbound x-request-id is not trusted.
    genReqId: () => randomUUID(),
    requestIdHeader: false,
    bodyLimit: 64 * 1024,
    // Only the configured load balancer may set X-Forwarded-For; otherwise the
    // socket address is the client IP and forwarding headers are ignored.
    trustProxy: env.TRUST_PROXY_CIDRS.length > 0 ? env.TRUST_PROXY_CIDRS : false,
  });

  // Every /v1 route must declare its access level; public ones an IP bucket.
  app.addHook("onRoute", (route) => {
    if (!route.url.startsWith("/v1/") || route.method === "OPTIONS") return;
    const config = (route.config ?? {}) as { access?: string; buckets?: readonly string[] };
    if (!config.access) throw new Error(`Route ${String(route.method)} ${route.url} must declare config.access`);
    if (config.access === "public" && !(config.buckets ?? []).some((b) => ["public", "webhook"].includes(b))) {
      throw new Error(`Public route ${route.url} must declare a 'public' or 'webhook' rate-limit bucket`);
    }
  });

  app.decorateRequest("principal", null);
  registerErrorHandling(app);

  const authenticator = auth ?? createAuthenticator(env);
  const rl = { limiter, mode: env.RATE_LIMIT_MODE };

  // Hook order (plan §3): CORS/preflight → IP bucket → JWT → per-route buckets.
  registerCorsAndHeaders(app, env);
  app.addHook("onRequest", async (req, reply) => {
    if (req.method === "OPTIONS" || !req.url.startsWith("/v1/")) return;
    await applyBuckets(req, reply, ["ip"], rl);
  });
  app.addHook("onRequest", authenticateV1(authenticator));
  app.addHook("onRequest", async (req, reply) => {
    if (req.method === "OPTIONS" || !req.url.startsWith("/v1/")) return;
    const buckets = req.routeOptions.config.buckets ?? [];
    await applyBuckets(req, reply, [...(req.principal ? (["user"] as const) : []), ...buckets], rl);
  });
  registerAudit(app, pools);

  app.get("/healthz", async () => ({ status: "ok" }));
  app.get("/readyz", async (_req, reply) => {
    try {
      await pools.raw.api.query("select 1");
      return { status: "ready" };
    } catch {
      return reply.code(503).send({ status: "unavailable" });
    }
  });
  app.get("/v1/openapi.json", { config: { access: "public", buckets: ["public"] } }, async () => buildOpenApi(routeDocs(app)));

  await authRoutes(app, { pools });
  await membersRoutes(app, { pools });
  await opportunitiesRoutes(app, { pools });
  await ledgerRoutes(app, { pools });
  await redemptionsRoutes(app, { pools });
  await payoutsRoutes(app, { pools });
  await payoutDispatchRoutes(app, { env, pools });
  await groupsRoutes(app, { pools });
  await groupEventRoutes(app, { pools });
  await groupChatRoutes(app, { pools });
  const passwordCheck = createPasswordPolicy({ mode: env.PASSWORD_BREACH_CHECK, rangeUrl: env.HIBP_RANGE_URL });
  await invitationsRoutes(app, { env, pools, authenticator, passwordCheck });
  await webhooksRoutes(app, { env, pools, replay, ...(now ? { now } : {}) });
  if (extraRoutes) await extraRoutes(app);

  return app;
}
