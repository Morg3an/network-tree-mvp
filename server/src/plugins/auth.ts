import { createRemoteJWKSet, jwtVerify, type JWTVerifyGetKey } from "jose";
import type { FastifyReply, FastifyRequest } from "fastify";
import type { Env } from "../env.js";
import type { Principal } from "../db/context.js";
import { HttpError } from "./errors.js";

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
/** Asymmetric only. HS256 (shared secret) is never accepted (risk R6). */
const ALGORITHMS = ["ES256", "RS256"];
const MAX_TOKEN_LENGTH = 8192;

declare module "fastify" {
  interface FastifyRequest {
    principal: Principal | null;
  }
}

export interface Authenticator {
  verify(authorization: string | undefined): Promise<Principal>;
}

export function createAuthenticator(env: Env, keys?: JWTVerifyGetKey): Authenticator {
  const jwks =
    keys ??
    createRemoteJWKSet(new URL(env.JWKS_URL), {
      cooldownDuration: 30_000, // refetch at most every 30 s on unknown kid
      cacheMaxAge: 10 * 60_000,
      timeoutDuration: 5_000,
    });

  return {
    async verify(authorization) {
      const token = parseBearer(authorization);
      let payload: Record<string, unknown>;
      try {
        ({ payload } = await jwtVerify(token, jwks, {
          issuer: env.JWT_ISSUER,
          audience: env.JWT_AUDIENCE,
          algorithms: ALGORITHMS,
          requiredClaims: ["sub", "exp", "iat", "role"],
          clockTolerance: 5,
        }));
      } catch {
        throw unauthorized();
      }
      // Only end-user sessions. anon / service_role / custom roles are refused,
      // as are anonymous sign-ins (the app has none).
      if (payload["role"] !== "authenticated" || payload["is_anonymous"] === true) throw unauthorized();
      const sub = payload["sub"];
      if (typeof sub !== "string" || !UUID_RE.test(sub)) throw unauthorized();
      return { authId: sub.toLowerCase(), claims: payload };
    },
  };
}

function parseBearer(header: string | undefined): string {
  if (!header) throw unauthorized();
  // Auth scheme is case-insensitive (RFC 7235); the token must be a 3-part JWS.
  const match = /^Bearer ([A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+)$/i.exec(header);
  if (!match?.[1] || match[1].length > MAX_TOKEN_LENGTH) throw unauthorized();
  return match[1];
}

function unauthorized(): HttpError {
  return new HttpError(401, "unauthorized", "Authentication required", {
    "www-authenticate": 'Bearer error="invalid_token"',
  });
}

/**
 * onRequest hook: every /v1 request needs a valid user JWT unless its route
 * is declared `public`. Unmatched /v1 paths are treated as protected too, so
 * an unauthenticated caller cannot tell existing routes from missing ones.
 */
export function authenticateV1(auth: Authenticator) {
  return async function authenticateHook(req: FastifyRequest, _reply: FastifyReply): Promise<void> {
    if (req.method === "OPTIONS" || !req.url.startsWith("/v1/")) return;
    if (req.routeOptions.config.access === "public") return;
    req.principal = await auth.verify(req.headers.authorization);
  };
}

/** Narrowing helper for handlers behind authentication. */
export function principalOf(req: FastifyRequest): Principal {
  if (!req.principal) throw new HttpError(401, "unauthorized", "Authentication required");
  return req.principal;
}
