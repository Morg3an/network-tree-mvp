import { IntasendError, intasendText, type IntasendClient, type PayoutChannel } from "../integrations/intasend/client.js";
import { PermanentJobError, type JobContext } from "./handlers.js";

/**
 * Payouts stage 2 (migration 20261119000000): the worker half of an IntaSend
 * send. The database owns every decision (gates, classification, settlement);
 * this file only moves data between the RPCs and IntaSend.
 *
 * Never-twice rule: `payout_attempt_begin` moves the attempt queued → sending
 * in its own transaction BEFORE the send. A job that finds it already
 * `sending` (the worker died or its lease expired mid-send) records `unknown`
 * and never sends again; an admin checks IntaSend and resolves it. IntaSend
 * also refuses a second send of the same idempotency key.
 */

export interface PayoutContext {
  client: IntasendClient;
}

/** The job could not run yet (e.g. the wallet is short): retry later, attempt not counted. */
export class DeferJobError extends Error {
  override name = "DeferJobError";
  constructor(
    message: string,
    readonly retryInSec: number,
  ) {
    super(message);
  }
}

/** Retry period while the disbursement wallet cannot cover a send. */
export const WALLET_SHORT_RETRY_SEC = 300;
/** Shown on the recipient's M-Pesa SMS / bank statement (IntaSend: keep it short). */
export const PAYOUT_NARRATIVE = "NT reward payout";

interface DispatchCtx {
  attempt_id: string;
  request_id: string;
  attempt_no: number;
  status: string;
  channel: PayoutChannel;
  bank_code: string | null;
  amount: number | string;
  currency: string;
  idempotency_key: string;
  legal_name: string;
  tracking_id: string | null;
  file_id: string | null;
  batch_status_code: string | null;
  request_status: string;
  /** Full phone (2547…) or account number; null when the destination changed since dispatch. */
  account: string | null;
}

type Ctx = JobContext & { payout: PayoutContext };

async function context(ctx: Ctx, attemptId: string): Promise<DispatchCtx> {
  if (!/^[0-9a-f-]{36}$/i.test(attemptId)) throw new PermanentJobError("payout job without an attempt id");
  const { rows } = await ctx.pool.query<{ c: DispatchCtx }>("select public.payout_dispatch_context($1::uuid) as c", [
    attemptId,
  ]);
  const c = rows[0]?.c;
  if (!c) throw new PermanentJobError("payout attempt not found");
  return c;
}

async function sendResult(
  ctx: Ctx,
  attemptId: string,
  outcome: "sent" | "failed" | "unknown",
  fields: { tracking_id?: string | null; file_id?: string | null; status_code?: string | null; reason?: string | null },
): Promise<string> {
  const { rows } = await ctx.pool.query<{ s: string }>(
    "select public.payout_attempt_send_result($1::uuid, $2, $3, $4, $5, $6) as s",
    [attemptId, outcome, fields.tracking_id ?? null, fields.file_id ?? null, fields.status_code ?? null, fields.reason ?? null],
  );
  return rows[0]?.s ?? "missing";
}

/** True when a KES wallet that may disburse holds at least `amount`. */
async function walletCovers(client: IntasendClient, currency: string, amount: number): Promise<boolean> {
  const wallets = await client.wallets(currency);
  return wallets.some((w) => w.can_disburse && w.currency === currency && w.available_balance >= amount);
}

/** `payout.dispatch {attempt_id}`: check the attempt again, then send it once. */
export async function dispatchPayout(ctx: Ctx, attemptId: string): Promise<string> {
  const c = await context(ctx, attemptId);

  if (c.status === "sending") {
    // A previous run passed begin and then vanished: the money may have left.
    const s = await sendResult(ctx, attemptId, "unknown", {
      reason: "the worker stopped during the send; check IntaSend before resolving",
    });
    ctx.log.error({ attempt_id: attemptId }, "payout attempt found mid-send; marked unknown");
    return `unknown (${s})`;
  }
  if (c.status !== "queued") return `skipped: attempt ${c.status}`;

  const amount = Number(c.amount);
  if (c.account !== null && c.request_status === "processing") {
    // Before begin: a short wallet leaves the attempt queued (the admin can
    // top up, or cancel it with resolve → failed).
    if (!(await walletCovers(ctx.payout.client, c.currency, amount))) {
      throw new DeferJobError("IntaSend wallet balance too low for this payout", WALLET_SHORT_RETRY_SEC);
    }
  }

  // Best effort: the account name the provider holds. Sandbox often returns none.
  let validatedName: string | null = null;
  if (c.account !== null) {
    try {
      validatedName = await ctx.payout.client.validateAccount({
        provider: c.channel,
        account: c.account,
        ...(c.bank_code && { bank_code: c.bank_code }),
      });
    } catch (err) {
      ctx.log.warn(
        { attempt_id: attemptId, error: err instanceof IntasendError ? err.message : "validation error" },
        "account validation unavailable; sending unverified",
      );
    }
  }

  // queued → sending (or failed when a gate closed since dispatch).
  const { rows } = await ctx.pool.query<{ b: { state: string; reason?: string; name_check?: string } }>(
    "select public.payout_attempt_begin($1::uuid, $2) as b",
    [attemptId, validatedName],
  );
  const begin = rows[0]?.b;
  if (begin?.state !== "ready") {
    ctx.log.info({ attempt_id: attemptId, state: begin?.state, reason: begin?.reason }, "payout attempt not sent");
    return `not sent: ${begin?.state ?? "missing"}`;
  }
  if (c.account === null) throw new PermanentJobError("payout attempt ready without an account"); // begin refuses this

  let outcome: "sent" | "failed" | "unknown";
  let fields: Parameters<typeof sendResult>[3];
  try {
    const r = await ctx.payout.client.initiate({
      currency: c.currency,
      provider: c.channel,
      batchReference: c.idempotency_key,
      transaction: {
        name: intasendText(c.legal_name, 240) || "Network Tree member",
        account: c.account,
        amount,
        narrative: PAYOUT_NARRATIVE,
        idempotency_key: c.idempotency_key,
        ...(c.bank_code && { bank_code: c.bank_code }),
      },
    });
    if (r.tracking_id) {
      outcome = "sent";
      fields = { tracking_id: r.tracking_id, file_id: r.file_id, status_code: r.status_code };
    } else {
      outcome = "unknown";
      fields = { reason: "IntaSend accepted the send without a tracking id" };
    }
  } catch (err) {
    if (err instanceof IntasendError && err.definiteRefusal) {
      outcome = "failed";
      fields = { reason: `not sent: ${err.message}` };
    } else {
      outcome = "unknown";
      fields = { reason: err instanceof IntasendError ? `${err.message}; check IntaSend before resolving` : "send error; check IntaSend before resolving" };
    }
  }

  const s = await sendResult(ctx, attemptId, outcome, fields);
  if (s !== outcome) {
    // Someone else recorded the attempt meanwhile (lease expiry). Keep the
    // tracking id in the log so an admin can find the batch.
    ctx.log.error({ attempt_id: attemptId, outcome, recorded: s, tracking_id: fields.tracking_id ?? null }, "payout send result not recorded");
  }
  return outcome;
}

/** `payout.check {attempt_id}`: one status query; the RPC classifies and settles. */
export async function checkPayout(ctx: Ctx, attemptId: string): Promise<string> {
  const c = await context(ctx, attemptId);
  if (c.status !== "sent" || !c.tracking_id) return `skipped: attempt ${c.status}`;

  const st = await ctx.payout.client.status(c.tracking_id);
  const tx = st.transactions.find((t) => t.idempotency_key === c.idempotency_key) ?? st.transactions[0] ?? null;
  const { rows } = await ctx.pool.query<{ r: { state: string; settled: boolean; payment_reference?: string } }>(
    "select public.payout_attempt_record_status($1::uuid, $2, $3, $4, $5, $6, $7, $8, $9::numeric) as r",
    [
      attemptId,
      c.tracking_id,
      st.status_code,
      tx?.status_code ?? null,
      tx?.status_description ?? null,
      tx?.transaction_id ?? null,
      tx?.provider_reference ?? null,
      tx?.provider_account_name ?? null,
      tx?.charge ?? null,
    ],
  );
  const r = rows[0]?.r;

  // BF105: the batch is waiting for a wallet top-up. Cancel it (IntaSend
  // allows that only while nothing has been sent); the next query sees BE111
  // and fails the attempt, so the admin can top up and send again.
  const fileId = st.file_id ?? c.file_id;
  if (r?.state === "sent" && st.status_code === "BF105" && fileId) {
    try {
      await ctx.payout.client.cancel(fileId);
      ctx.log.warn({ attempt_id: attemptId }, "IntaSend batch short of funds; cancel requested");
      return "cancel requested (BF105)";
    } catch (err) {
      ctx.log.warn(
        { attempt_id: attemptId, error: err instanceof IntasendError ? err.message : "cancel error" },
        "IntaSend batch short of funds; cancel refused",
      );
    }
  }
  return r ? `${r.state}${r.settled ? " (settled)" : ""}` : "missing";
}
