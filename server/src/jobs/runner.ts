import { ErpnextError } from "../integrations/erpnext/client.js";
import { createOpportunity, LockBusyError, PermanentJobError, pushStanding, type JobContext } from "./handlers.js";
import { EmailError } from "../email/transport.js";
import { sendInvitationEmail } from "./invitation-email.js";
import { sendPayoutDestinationEmail } from "./payout-email.js";
import { sendGroupEventEmail } from "./group-event-email.js";
import { reconcileConvertedOpportunities, type ReconcileResult } from "./reconcile.js";
import { checkPayout, DeferJobError, dispatchPayout } from "./payout-dispatch.js";
import { IntasendError } from "../integrations/intasend/client.js";

export interface WorkerOptions {
  batch: number;
  leaseSec: number;
}

interface ClaimedJob {
  id: string; // bigint arrives as string from pg
  kind: string;
  payload: Record<string, unknown>;
  attempts: number;
  max_attempts: number;
  lease_id: string;
  /** Only email.invitation jobs carry one (RSA-OAEP ciphertext of the token). */
  sealed_secret: string | null;
  expires_at: string | null;
}

/** Kinds that talk to ERPNext: not claimed while the circuit is open. */
export const CRM_KINDS = ["crm.create_opportunity", "crm.push_standing"] as const;
export const EMAIL_KINDS = ["email.invitation", "email.payout_destination_changed", "email.group_event"] as const;
/** Claimed only when PAYOUT_DISPATCH=intasend (ctx.payout set). */
export const PAYOUT_KINDS = ["payout.dispatch", "payout.check"] as const;

export interface TickResult {
  claimed: number;
  done: number;
  retried: number;
  dead: number;
  skipped: "circuit_open" | null;
}

/** SQLSTATEs that will not change on retry (validation, write-once, auth). */
const PERMANENT_SQLSTATES = new Set(["22023", "23001", "23505", "23514", "42501", "P0002", "22P02"]);

/** Backoff: 30 s · 2^(n−1), capped at 1 h, +0–20 % jitter. ~2 h total over 8 attempts. */
export function retryDelaySec(attempts: number): number {
  const base = Math.min(3600, 30 * 2 ** Math.max(0, attempts - 1));
  return Math.round(base * (1 + Math.random() * 0.2));
}

/** Client-safe, PII-free summary for outbox_job.last_error and logs. */
export function errorSummary(err: unknown): string {
  if (
    err instanceof ErpnextError ||
    err instanceof PermanentJobError ||
    err instanceof LockBusyError ||
    err instanceof EmailError ||
    err instanceof IntasendError ||
    err instanceof DeferJobError
  ) {
    return err.message;
  }
  const pg = err as { code?: unknown; message?: unknown };
  if (typeof pg.code === "string" && /^[0-9A-Z]{5}$/.test(pg.code)) {
    return `DB ${pg.code}: ${String(pg.message ?? "").slice(0, 200)}`;
  }
  return err instanceof Error ? err.name : "unknown error";
}

export function createWorker(ctx: JobContext, opts: WorkerOptions) {
  const email = ctx.email;
  const payout = ctx.payout;
  const handlers: Record<string, (job: ClaimedJob) => Promise<string>> = {
    "crm.create_opportunity": (j) => createOpportunity(ctx, String(j.payload["tracker_id"] ?? "")),
    "crm.push_standing": (j) => pushStanding(ctx, String(j.payload["member_id"] ?? "")),
    ...(email && {
      "email.invitation": (j: ClaimedJob) =>
        sendInvitationEmail({ ...ctx, email }, String(j.payload["invitation_id"] ?? ""), j.sealed_secret),
      "email.payout_destination_changed": (j: ClaimedJob) =>
        sendPayoutDestinationEmail({ ...ctx, email }, String(j.payload["member_id"] ?? ""), Number(j.payload["version"])),
      "email.group_event": (j: ClaimedJob) =>
        sendGroupEventEmail(
          { ...ctx, email },
          String(j.payload["event_id"] ?? ""),
          String(j.payload["member_id"] ?? ""),
          String(j.payload["kind"] ?? ""),
        ),
    }),
    ...(payout && {
      "payout.dispatch": (j: ClaimedJob) => dispatchPayout({ ...ctx, payout }, String(j.payload["attempt_id"] ?? "")),
      "payout.check": (j: ClaimedJob) => checkPayout({ ...ctx, payout }, String(j.payload["attempt_id"] ?? "")),
    }),
  };

  async function settle(job: ClaimedJob, err: unknown): Promise<"retried" | "dead"> {
    const summary = errorSummary(err);
    let status: string | null;
    if (
      err instanceof LockBusyError ||
      err instanceof DeferJobError ||
      (err instanceof ErpnextError && err.excType === "CircuitOpen")
    ) {
      // The job never ran: give the attempt back.
      const wait =
        err instanceof LockBusyError
          ? 5
          : err instanceof DeferJobError
            ? err.retryInSec
            : Math.ceil(ctx.erp.breaker.remainingMs() / 1000) + 1;
      status = await fail(job, summary, wait, false, false);
    } else {
      const pgCode = (err as { code?: unknown }).code;
      const permanent =
        err instanceof PermanentJobError ||
        (err instanceof EmailError && err.permanent) ||
        (typeof pgCode === "string" && PERMANENT_SQLSTATES.has(pgCode));
      status = await fail(job, summary, retryDelaySec(job.attempts), permanent, true);
    }
    const outcome = status === "dead" ? "dead" : "retried";
    (outcome === "dead" ? ctx.log.error : ctx.log.warn)(
      { job_id: job.id, kind: job.kind, attempts: job.attempts, error: summary, outcome },
      "outbox job failed",
    );
    return outcome;
  }

  async function fail(job: ClaimedJob, error: string, retryIn: number, permanent: boolean, countAttempt: boolean) {
    const { rows } = await ctx.pool.query<{ s: string | null }>(
      "select public.outbox_fail($1, $2, $3, $4, $5, $6) as s",
      [job.id, job.lease_id, error, retryIn, permanent, countAttempt],
    );
    return rows[0]?.s ?? null;
  }

  return {
    /**
     * Claims one batch and runs it. CRM kinds are not claimed while the
     * ERPNext circuit is open; e-mail kinds only when a transport is configured
     * (an unconfigured worker leaves them for one that is, or for expiry).
     */
    async tick(): Promise<TickResult> {
      const circuitOpen = ctx.erp.breaker.remainingMs() > 0;
      const result: TickResult = { claimed: 0, done: 0, retried: 0, dead: 0, skipped: circuitOpen ? "circuit_open" : null };
      const kinds: string[] = [
        ...(circuitOpen ? [] : CRM_KINDS),
        ...(email ? EMAIL_KINDS : []),
        ...(payout ? PAYOUT_KINDS : []),
      ];
      if (kinds.length === 0) return result;
      const { rows } = await ctx.pool.query<ClaimedJob>("select * from public.outbox_claim($1, $2, $3::text[])", [
        opts.batch,
        opts.leaseSec,
        kinds,
      ]);
      result.claimed = rows.length;
      for (const job of rows) {
        const handler = handlers[job.kind];
        try {
          if (!handler) throw new PermanentJobError(`no handler for ${job.kind}`);
          const outcome = await handler(job);
          const { rows: done } = await ctx.pool.query<{ ok: boolean }>("select public.outbox_complete($1, $2) as ok", [
            job.id,
            job.lease_id,
          ]);
          if (!done[0]?.ok) ctx.log.warn({ job_id: job.id, kind: job.kind }, "job lease lost before completion");
          ctx.log.info({ job_id: job.id, kind: job.kind, outcome }, "outbox job done");
          result.done += 1;
        } catch (err) {
          result[await settle(job, err)] += 1;
        }
      }
      return result;
    },

    reconcile(): Promise<ReconcileResult> {
      return reconcileConvertedOpportunities(ctx);
    },

    /** Queues a status query for every sent attempt not checked for `minAgeSec`. */
    async pollPayouts(minAgeSec: number): Promise<number> {
      if (!payout) return 0;
      const { rows } = await ctx.pool.query<{ n: number }>("select public.payout_enqueue_checks($1) as n", [minAgeSec]);
      return rows[0]?.n ?? 0;
    },
  };
}

export type Worker = ReturnType<typeof createWorker>;
