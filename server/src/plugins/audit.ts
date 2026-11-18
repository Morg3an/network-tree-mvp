import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import type { Pools } from "../db/pools.js";

declare module "fastify" {
  interface FastifyRequest {
    /** Error code sent to the client, set by the error handler (for audit). */
    errorCode: string | null;
  }
}

/** Which /v1 requests leave an audit row. Successful member reads do not. */
export function shouldAudit(req: FastifyRequest, reply: FastifyReply): boolean {
  if (!req.url.startsWith("/v1/") || req.method === "OPTIONS") return false;
  const status = reply.statusCode;
  return (
    !["GET", "HEAD"].includes(req.method) ||
    req.routeOptions.config.access === "admin" ||
    status === 401 ||
    status === 403 ||
    status === 429 ||
    status >= 500
  );
}

/**
 * Append-only audit via gateway_record_audit() as api_authenticator (no user
 * role: clients cannot write audit rows). Runs after the response is sent; a
 * failed write is logged, never surfaced to the client. Records the route
 * pattern, never the raw URL, query string, body or token.
 */
export function registerAudit(app: FastifyInstance, pools: Pools): void {
  app.decorateRequest("errorCode", null);
  app.addHook("onResponse", async (req, reply) => {
    if (!shouldAudit(req, reply)) return;
    try {
      await pools.raw.api.query("select public.gateway_record_audit($1, $2, $3, $4, $5, $6, $7, $8)", [
        req.id,
        req.principal?.authId ?? null,
        req.method,
        req.routeOptions.url ?? "(unmatched)",
        reply.statusCode,
        req.ip,
        req.errorCode,
        Math.round(reply.elapsedTime),
      ]);
    } catch (err) {
      req.log.error({ err }, "audit write failed");
    }
  });
}
