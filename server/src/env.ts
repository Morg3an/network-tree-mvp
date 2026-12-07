import type { KeyObject } from "node:crypto";
import { z } from "zod";
import { parseSealPublicKey } from "./crypto/seal.js";

/**
 * Gateway configuration. Parsed once at boot; the process refuses to start on
 * any missing or malformed value. Error messages name keys, never values.
 */

/** Login roles the gateway must never use (they bypass RLS or own objects). */
const FORBIDDEN_DB_USERS = new Set([
  "postgres",
  "supabase_admin",
  "service_role",
  "authenticator",
  "supabase_auth_admin",
  "supabase_storage_admin",
]);

export const dbUrl = (expectedUser: string) =>
  z
    .string()
    .min(1)
    .superRefine((value, ctx) => {
      let url: URL;
      try {
        url = new URL(value);
      } catch {
        ctx.addIssue({ code: "custom", message: "must be a postgres:// URL" });
        return;
      }
      if (url.protocol !== "postgres:" && url.protocol !== "postgresql:") {
        ctx.addIssue({ code: "custom", message: "must use the postgres:// scheme" });
      }
      const user = decodeURIComponent(url.username);
      if (FORBIDDEN_DB_USERS.has(user)) {
        ctx.addIssue({ code: "custom", message: `must not connect as ${user} (risk R2)` });
      } else if (user !== expectedUser) {
        ctx.addIssue({ code: "custom", message: `must connect as ${expectedUser}` });
      }
    });

/** IANA zone name accepted by Intl (e.g. Africa/Nairobi). */
export const timeZone = z
  .string()
  .default("UTC")
  .refine((tz) => {
    try {
      new Intl.DateTimeFormat("en-US", { timeZone: tz });
      return true;
    } catch {
      return false;
    }
  }, "must be an IANA time zone such as Africa/Nairobi");

/**
 * IntaSend API base (…/api/v1). https only, except a local stand-in. The
 * production refusal of the sandbox host is checked by the callers' schemas.
 */
export const intasendBaseUrl = z
  .url()
  .default("https://sandbox.intasend.com/api/v1")
  .superRefine((value, ctx) => {
    const url = new URL(value);
    const local = ["localhost", "127.0.0.1", "::1"].includes(url.hostname);
    if (url.protocol !== "https:" && !local) {
      ctx.addIssue({ code: "custom", message: "must use https (http only for localhost)" });
    }
    if (url.username || url.password || url.search || url.hash) {
      ctx.addIssue({ code: "custom", message: "must be a bare base URL" });
    }
  });

/** True for IntaSend's sandbox host (refused in production). */
export const isIntasendSandbox = (value: string) => {
  try {
    return new URL(value).hostname.startsWith("sandbox.");
  } catch {
    return false;
  }
};

const csv = z
  .string()
  .default("")
  .transform((s) =>
    s
      .split(",")
      .map((v) => v.trim())
      .filter(Boolean),
  );

const EnvSchema = z.object({
  NODE_ENV: z.enum(["development", "test", "production"]).default("development"),
  HOST: z.string().default("127.0.0.1"),
  PORT: z.coerce.number().int().min(1).max(65535).default(8787),
  LOG_LEVEL: z.enum(["fatal", "error", "warn", "info", "debug", "trace", "silent"]).default("info"),

  /** Supabase project URL (Kong gateway). JWKS and issuer derive from it. */
  SUPABASE_URL: z.url(),
  /** Defaults to `${SUPABASE_URL}/auth/v1`. */
  JWT_ISSUER: z.url().optional(),
  JWT_AUDIENCE: z.string().default("authenticated"),

  DATABASE_URL_API: dbUrl("api_authenticator"),
  DATABASE_URL_INGEST: dbUrl("webhook_ingest"),
  DB_POOL_MAX: z.coerce.number().int().min(1).max(100).default(10),

  /** Exact browser origins allowed by CORS (no wildcards). */
  CORS_ORIGINS: csv,

  /** Redis for rate limits (and the webhook replay cache in Phase 3). */
  REDIS_URL: z.string().regex(/^rediss?:\/\//, "must be a redis:// or rediss:// URL"),
  /**
   * `enforce` rejects with 429. `monitor` only logs would-be rejections
   * (plan risk R12: run monitor-only for the first week, then tune).
   */
  RATE_LIMIT_MODE: z.enum(["enforce", "monitor"]).default("enforce"),
  /**
   * Load-balancer addresses/CIDRs whose X-Forwarded-For is trusted. Empty →
   * forwarding headers are ignored and the socket address is the client IP.
   */
  TRUST_PROXY_CIDRS: csv,

  /**
   * Frappe Webhook Secret (Webhook doctype → Enable Security). Verifies
   * X-Frappe-Webhook-Signature. Unset → webhook routes answer 503. Must never
   * equal a dev/mock secret or appear in any VITE_* variable.
   */
  ERPNEXT_WEBHOOK_SECRET: z
    .string()
    .min(32, "must be at least 32 characters (openssl rand -base64 48)")
    .optional(),
  /** Accepted |now − sent_at| for signed deliveries (replay window). */
  ERPNEXT_WEBHOOK_MAX_SKEW_SEC: z.coerce.number().int().min(30).max(3600).default(300),
  /** Frappe System Settings time zone: sent_at / modified are naive local times. */
  ERPNEXT_TIME_ZONE: timeZone,

  /**
   * Worker's RSA public key (PEM or base64 DER SPKI, ≥ 3072 bits) for sealing
   * invitation tokens into the e-mail outbox (D4). Unset → invitations are
   * created without e-mail (`email_delivery: "disabled"`). The private half
   * lives only in the worker's INVITE_SEAL_PRIVATE_KEY.
   */
  INVITE_SEAL_PUBLIC_KEY: z
    .string()
    .trim()
    .optional()
    .transform((v) => v || undefined), // empty (`INVITE_SEAL_PUBLIC_KEY=`) = unset

  /**
   * Payouts stage 2. `intasend` → POST /v1/redemptions/:id/dispatch queues an
   * IntaSend send (the worker sends it); `disabled` → that route answers 503
   * and payouts stay manual. Must match the worker's PAYOUT_DISPATCH.
   */
  PAYOUT_DISPATCH: z.enum(["disabled", "intasend"]).default("disabled"),
  /** Bank list for PesaLink sends (GET /v1/admin/payout-banks; no key needed). */
  INTASEND_BASE_URL: intasendBaseUrl,
  /**
   * The Challenge string of the IntaSend dashboard webhook (≥ 32 chars). It
   * authenticates deliveries to POST /v1/webhooks/intasend, which only queue
   * a status query. Unset → that route answers 503.
   */
  INTASEND_WEBHOOK_CHALLENGE: z
    .string()
    .trim()
    .optional()
    .transform((v) => v || undefined)
    .pipe(z.string().min(32, "must be at least 32 characters (openssl rand -hex 24)").optional()),
  /**
   * Breach check for new passwords (join, POST /v1/password-check): `hibp`
   * queries the Have I Been Pwned range API (k-anonymity, fails open);
   * `disabled` keeps only the length and common-password rules.
   */
  PASSWORD_BREACH_CHECK: z.enum(["hibp", "disabled"]).default("hibp"),
  HIBP_RANGE_URL: z
    .url()
    .default("https://api.pwnedpasswords.com/range/")
    .superRefine((value, ctx) => {
      const url = new URL(value);
      const local = ["localhost", "127.0.0.1", "::1"].includes(url.hostname);
      if (url.protocol !== "https:" && !local) {
        ctx.addIssue({ code: "custom", message: "must use https (http only for localhost)" });
      }
      if (!value.endsWith("/") || url.username || url.password || url.search || url.hash) {
        ctx.addIssue({ code: "custom", message: "must be a bare base URL ending in /" });
      }
    }),
}).superRefine((env, ctx) => {
  if (env.NODE_ENV === "production" && env.PAYOUT_DISPATCH === "intasend" && isIntasendSandbox(env.INTASEND_BASE_URL)) {
    ctx.addIssue({ code: "custom", path: ["INTASEND_BASE_URL"], message: "is the sandbox host; production needs the live API" });
  }
});

export type Env = Omit<z.infer<typeof EnvSchema>, "JWT_ISSUER" | "INVITE_SEAL_PUBLIC_KEY"> & {
  JWT_ISSUER: string;
  JWKS_URL: string;
  /** Parsed INVITE_SEAL_PUBLIC_KEY; null → invitation e-mail disabled. */
  inviteSealKey: KeyObject | null;
};

export function loadEnv(source: NodeJS.ProcessEnv = process.env): Env {
  const parsed = EnvSchema.safeParse(source);
  if (!parsed.success) {
    const problems = parsed.error.issues
      .map((i) => `  - ${i.path.join(".") || "(root)"}: ${i.message}`)
      .join("\n");
    throw new Error(`Invalid gateway configuration:\n${problems}`);
  }
  const env = parsed.data;
  const base = env.SUPABASE_URL.replace(/\/+$/, "");
  for (const origin of env.CORS_ORIGINS) {
    if (origin.includes("*")) {
      throw new Error("Invalid gateway configuration:\n  - CORS_ORIGINS: wildcard origins are not allowed");
    }
    let parsedOrigin: URL;
    try {
      parsedOrigin = new URL(origin);
    } catch {
      throw new Error("Invalid gateway configuration:\n  - CORS_ORIGINS: entries must be origins like https://app.example.com");
    }
    if (parsedOrigin.origin !== origin) {
      throw new Error("Invalid gateway configuration:\n  - CORS_ORIGINS: entries must be bare origins (scheme://host[:port], no path)");
    }
  }
  if (env.TRUST_PROXY_CIDRS.some((c) => c === "0.0.0.0/0" || c === "::/0")) {
    throw new Error("Invalid gateway configuration:\n  - TRUST_PROXY_CIDRS: trusting every address defeats IP rate limits");
  }
  let inviteSealKey: KeyObject | null = null;
  if (env.INVITE_SEAL_PUBLIC_KEY) {
    try {
      inviteSealKey = parseSealPublicKey(env.INVITE_SEAL_PUBLIC_KEY);
    } catch (err) {
      const why = err instanceof Error && err.message.startsWith("must be") ? err.message : "could not be parsed (PEM or base64 DER SPKI)";
      throw new Error(`Invalid gateway configuration:\n  - INVITE_SEAL_PUBLIC_KEY: ${why}`);
    }
  }
  const { INVITE_SEAL_PUBLIC_KEY: _sealKeyText, ...rest } = env;
  return {
    ...rest,
    inviteSealKey,
    JWT_ISSUER: rest.JWT_ISSUER ?? `${base}/auth/v1`,
    JWKS_URL: `${base}/auth/v1/.well-known/jwks.json`,
  };
}
