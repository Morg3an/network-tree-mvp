import pg from "pg";
import { loadWorkerEnv } from "./worker-env.js";
import { assertRolePosture } from "./db/pools.js";
import { createCircuitBreaker, createErpnextClient } from "./integrations/erpnext/client.js";
import { createLogger } from "./jobs/log.js";
import { createWorker } from "./jobs/runner.js";
import { createMailpitTransport, createResendTransport, parseFrom } from "./email/transport.js";
import type { EmailContext } from "./jobs/invitation-email.js";
import { createIntasendClient } from "./integrations/intasend/client.js";
import type { PayoutContext } from "./jobs/payout-dispatch.js";

/**
 * Outbox worker: a separate process from the gateway (`node dist/worker.js`).
 * Connects as crm_worker, claims jobs with FOR UPDATE SKIP LOCKED (several
 * instances may run), talks to ERPNext with the integration user's API key,
 * and periodically reconciles Converted Opportunities.
 */
const env = loadWorkerEnv();
const log = createLogger(env.LOG_LEVEL);

const pool = new pg.Pool({
  connectionString: env.DATABASE_URL_WORKER,
  max: 4,
  idleTimeoutMillis: 30_000,
  connectionTimeoutMillis: 5_000,
  application_name: "gateway-worker",
});

await assertRolePosture(pool, "crm_worker", []);

let email: EmailContext | undefined;
if (env.EMAIL_TRANSPORT !== "disabled" && env.inviteSealKey && env.APP_BASE_URL) {
  const from = parseFrom(env.EMAIL_FROM);
  email = {
    transport:
      env.EMAIL_TRANSPORT === "mailpit"
        ? createMailpitTransport(env.MAILPIT_URL, from)
        : createResendTransport(env.RESEND_API_KEY ?? "", from),
    sealKey: env.inviteSealKey,
    appBaseUrl: env.APP_BASE_URL,
  };
}

let payout: PayoutContext | undefined;
if (env.PAYOUT_DISPATCH === "intasend" && env.INTASEND_SECRET_KEY) {
  payout = {
    client: createIntasendClient({
      baseUrl: env.INTASEND_BASE_URL,
      secretKey: env.INTASEND_SECRET_KEY,
      timeoutMs: env.INTASEND_TIMEOUT_MS,
    }),
  };
}

const worker = createWorker(
  {
    pool,
    log,
    email,
    payout,
    writebackDisabled: env.ERPNEXT_WRITEBACK_DISABLED,
    erp: createErpnextClient(
      {
        baseUrl: env.ERPNEXT_URL,
        apiKey: env.ERPNEXT_API_KEY,
        apiSecret: env.ERPNEXT_API_SECRET,
        timeoutMs: env.ERPNEXT_TIMEOUT_MS,
        maxRetries: env.ERPNEXT_MAX_RETRIES,
      },
      createCircuitBreaker(5, 60_000),
    ),
  },
  { batch: env.WORKER_BATCH, leaseSec: env.WORKER_LEASE_SEC },
);

let stopping = false;
let wake: (() => void) | null = null;
const sleep = (ms: number) =>
  new Promise<void>((resolve) => {
    const t = setTimeout(resolve, ms);
    wake = () => {
      clearTimeout(t);
      resolve();
    };
  });

const shutdown = (signal: string) => {
  log.info({ signal }, "worker stopping");
  stopping = true;
  wake?.();
};
process.once("SIGTERM", () => shutdown("SIGTERM"));
process.once("SIGINT", () => shutdown("SIGINT"));

log.info(
  {
    erpnext: new URL(env.ERPNEXT_URL).host,
    reconcile_sec: env.RECONCILE_INTERVAL_SEC,
    writeback: !env.ERPNEXT_WRITEBACK_DISABLED,
    email: env.EMAIL_TRANSPORT,
    payouts: payout ? new URL(env.INTASEND_BASE_URL).host : "disabled",
  },
  "worker started",
);

let nextReconcile = env.RECONCILE_INTERVAL_SEC > 0 ? Date.now() : Number.POSITIVE_INFINITY;
let nextPayoutPoll = payout ? Date.now() : Number.POSITIVE_INFINITY;
while (!stopping) {
  try {
    const r = await worker.tick();
    if (r.claimed > 0 || r.skipped) log.debug({ ...r }, "tick");
    if (Date.now() >= nextReconcile) {
      nextReconcile = Date.now() + env.RECONCILE_INTERVAL_SEC * 1000;
      const rec = await worker.reconcile();
      if (rec.scanned > 0 || rec.initialized) log.info({ ...rec }, "reconciliation pass");
    }
    if (Date.now() >= nextPayoutPoll) {
      nextPayoutPoll = Date.now() + env.PAYOUT_POLL_SEC * 1000;
      const due = await worker.pollPayouts(env.PAYOUT_POLL_SEC);
      if (due > 0) log.info({ due }, "payout status queries queued");
    }
  } catch (err) {
    log.error({ error: err instanceof Error ? `${err.name}: ${err.message}`.slice(0, 300) : "unknown" }, "worker loop error");
  }
  if (!stopping) await sleep(env.WORKER_POLL_MS);
}

await pool.end();
log.info({}, "worker stopped");
