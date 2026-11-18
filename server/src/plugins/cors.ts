import type { FastifyInstance } from "fastify";
import type { Env } from "../env.js";

const ALLOW_METHODS = "GET, POST, PUT, DELETE";
const ALLOW_HEADERS = "authorization, content-type, idempotency-key";
const EXPOSE_HEADERS = "x-request-id, ratelimit-limit, ratelimit-remaining, ratelimit-reset, retry-after, idempotent-replayed";

/**
 * CORS with an exact origin allowlist (no wildcards, no credentials — the API
 * uses Bearer tokens, never cookies) and security headers for a JSON API.
 * Registered first so preflights never reach authentication.
 */
export function registerCorsAndHeaders(app: FastifyInstance, env: Env): void {
  const allowed = new Set(env.CORS_ORIGINS);

  app.addHook("onRequest", async (req, reply) => {
    const origin = req.headers.origin;
    const originAllowed = typeof origin === "string" && allowed.has(origin);
    reply.header("vary", "Origin");
    if (originAllowed) {
      reply.header("access-control-allow-origin", origin);
      reply.header("access-control-expose-headers", EXPOSE_HEADERS);
    }

    if (req.method === "OPTIONS") {
      if (!originAllowed || !req.headers["access-control-request-method"]) {
        return reply.code(403).send({ error: { code: "cors_rejected", message: "Origin not allowed", request_id: req.id } });
      }
      reply.header("access-control-allow-methods", ALLOW_METHODS);
      reply.header("access-control-allow-headers", ALLOW_HEADERS);
      reply.header("access-control-max-age", "600");
      return reply.code(204).send();
    }
    return undefined;
  });

  app.addHook("onSend", async (req, reply, payload) => {
    reply.header("x-request-id", req.id);
    reply.header("x-content-type-options", "nosniff");
    reply.header("x-frame-options", "DENY");
    reply.header("referrer-policy", "no-referrer");
    reply.header("content-security-policy", "default-src 'none'; frame-ancestors 'none'");
    reply.header("cross-origin-opener-policy", "same-origin");
    // Browsers check CORP only for no-cors loads (<script>/<img> embeds), so
    // the frontend's CORS fetches are unaffected; embedding is refused.
    reply.header("cross-origin-resource-policy", "same-origin");
    if (!reply.hasHeader("cache-control")) reply.header("cache-control", "no-store");
    if (env.NODE_ENV === "production") {
      reply.header("strict-transport-security", "max-age=31536000; includeSubDomains");
    }
    return payload;
  });
}
