import type { KeyObject } from "node:crypto";
import { z } from "zod";
import { dbUrl, intasendBaseUrl, isIntasendSandbox } from "./env.js";
import { parseSealPrivateKey } from "./crypto/seal.js";

/**
 * Outbox worker configuration (src/worker.ts). Separate from the gateway's
 * env: only the worker holds ERPNext API credentials, and it connects as
 * crm_worker (never postgres/service_role — dbUrl refuses them).
 */
const bool = z
  .enum(["true", "false", "1", "0", ""])
  .default("false")
  .transform((v) => v === "true" || v === "1");

/** Empty (`KEY=` placeholder from .env.example) counts as unset. */
const optionalText = z
  .string()
  .trim()
  .optional()
  .transform((v) => v || undefined);

const WorkerEnvSchema = z
  .object({
    NODE_ENV: z.enum(["development", "test", "production"]).default("development"),
    LOG_LEVEL: z.enum(["fatal", "error", "warn", "info", "debug", "trace", "silent"]).default("info"),

    DATABASE_URL_WORKER: dbUrl("crm_worker"),

    ERPNEXT_URL: z.url(),
    ERPNEXT_API_KEY: z.string().min(1),
    ERPNEXT_API_SECRET: z.string().min(1),
    ERPNEXT_TIMEOUT_MS: z.coerce.number().int().min(1000).max(60_000).default(8000),
    ERPNEXT_MAX_RETRIES: z.coerce.number().int().min(0).max(5).default(3),
    /** Skip standing write-back to ERPNext Contacts (local runs without the custom fields). */
    ERPNEXT_WRITEBACK_DISABLED: bool,

    WORKER_POLL_MS: z.coerce.number().int().min(200).max(60_000).default(2000),
    WORKER_BATCH: z.coerce.number().int().min(1).max(50).default(5),
    WORKER_LEASE_SEC: z.coerce.number().int().min(30).max(3600).default(120),
    /** Converted-Opportunity reconciliation period; 0 disables it. */
    RECONCILE_INTERVAL_SEC: z.coerce.number().int().min(0).max(86_400).default(600),

    /** Invitation e-mail (D4). disabled → email.invitation jobs are never claimed by this worker. */
    EMAIL_TRANSPORT: z.enum(["disabled", "mailpit", "resend"]).default("disabled"),
    /** Local Supabase Mailpit (supabase/config.toml [inbucket]). Development/test only. */
    MAILPIT_URL: z.url().default("http://127.0.0.1:54324"),
    RESEND_API_KEY: optionalText,
    /** `Name <addr@verified-domain>` for Resend; Mailpit accepts anything. */
    EMAIL_FROM: z.string().trim().min(3).max(320).default("Network Tree <invitations@networktree.local>"),
    /** Frontend origin for join links (`<APP_BASE_URL>/join?token=…`). */
    APP_BASE_URL: z.url().optional(),
    /** PEM or base64 PKCS#8 RSA ≥ 3072 bits; pair of the gateway's INVITE_SEAL_PUBLIC_KEY. Worker only. */
    INVITE_SEAL_PRIVATE_KEY: optionalText,

    /** Payouts stage 2: disabled → payout.* jobs are never claimed by this worker. */
    PAYOUT_DISPATCH: z.enum(["disabled", "intasend"]).default("disabled"),
    INTASEND_BASE_URL: intasendBaseUrl,
    /** ISSecretKey_test_… / ISSecretKey_live_…. Worker only; never on the gateway, never in VITE_*. */
    INTASEND_SECRET_KEY: optionalText,
    INTASEND_TIMEOUT_MS: z.coerce.number().int().min(2000).max(60_000).default(15_000),
    /** How often sent attempts get a status query (the webhook only speeds this up). */
    PAYOUT_POLL_SEC: z.coerce.number().int().min(10).max(3600).default(60),
  })
  .superRefine((env, ctx) => {
    const url = new URL(env.ERPNEXT_URL);
    const local = ["localhost", "127.0.0.1", "::1", "host.docker.internal"].includes(url.hostname);
    if (env.NODE_ENV === "production" && url.protocol !== "https:") {
      ctx.addIssue({ code: "custom", path: ["ERPNEXT_URL"], message: "must use https in production" });
    } else if (url.protocol !== "https:" && !local) {
      ctx.addIssue({ code: "custom", path: ["ERPNEXT_URL"], message: "must use https (http only for localhost)" });
    }
    if (env.PAYOUT_DISPATCH === "intasend") {
      if (!env.INTASEND_SECRET_KEY) {
        ctx.addIssue({ code: "custom", path: ["INTASEND_SECRET_KEY"], message: "required when PAYOUT_DISPATCH=intasend" });
      } else if (env.NODE_ENV === "production" && /_test_/.test(env.INTASEND_SECRET_KEY)) {
        ctx.addIssue({ code: "custom", path: ["INTASEND_SECRET_KEY"], message: "is a sandbox key; production needs a live key" });
      }
      if (env.NODE_ENV === "production" && isIntasendSandbox(env.INTASEND_BASE_URL)) {
        ctx.addIssue({ code: "custom", path: ["INTASEND_BASE_URL"], message: "is the sandbox host; production needs the live API" });
      }
    }
    if (env.EMAIL_TRANSPORT === "disabled") return;
    if (!env.INVITE_SEAL_PRIVATE_KEY) {
      ctx.addIssue({ code: "custom", path: ["INVITE_SEAL_PRIVATE_KEY"], message: "required unless EMAIL_TRANSPORT=disabled" });
    }
    if (!env.APP_BASE_URL) {
      ctx.addIssue({ code: "custom", path: ["APP_BASE_URL"], message: "required unless EMAIL_TRANSPORT=disabled" });
    } else if (env.NODE_ENV === "production" && new URL(env.APP_BASE_URL).protocol !== "https:") {
      ctx.addIssue({ code: "custom", path: ["APP_BASE_URL"], message: "must use https in production" });
    }
    if (env.EMAIL_TRANSPORT === "mailpit" && env.NODE_ENV === "production") {
      ctx.addIssue({ code: "custom", path: ["EMAIL_TRANSPORT"], message: "mailpit is a local catcher; use resend in production" });
    }
    if (env.EMAIL_TRANSPORT === "resend" && !env.RESEND_API_KEY) {
      ctx.addIssue({ code: "custom", path: ["RESEND_API_KEY"], message: "required when EMAIL_TRANSPORT=resend" });
    }
  });

export type WorkerEnv = Omit<z.infer<typeof WorkerEnvSchema>, "INVITE_SEAL_PRIVATE_KEY"> & {
  /** Parsed INVITE_SEAL_PRIVATE_KEY; the raw string is not kept on the env object. */
  inviteSealKey: KeyObject | null;
};

export function loadWorkerEnv(source: NodeJS.ProcessEnv = process.env): WorkerEnv {
  const parsed = WorkerEnvSchema.safeParse(source);
  if (!parsed.success) {
    const problems = parsed.error.issues.map((i) => `  - ${i.path.join(".") || "(root)"}: ${i.message}`).join("\n");
    throw new Error(`Invalid worker configuration:\n${problems}`);
  }
  const { INVITE_SEAL_PRIVATE_KEY, ...rest } = parsed.data;
  let inviteSealKey: KeyObject | null = null;
  if (rest.EMAIL_TRANSPORT !== "disabled" && INVITE_SEAL_PRIVATE_KEY) {
    try {
      inviteSealKey = parseSealPrivateKey(INVITE_SEAL_PRIVATE_KEY);
    } catch (err) {
      const why = err instanceof Error && err.message.startsWith("must be") ? err.message : "not a valid PEM/base64 PKCS#8 key";
      throw new Error(`Invalid worker configuration:\n  - INVITE_SEAL_PRIVATE_KEY: ${why}`);
    }
  }
  return { ...rest, inviteSealKey };
}
