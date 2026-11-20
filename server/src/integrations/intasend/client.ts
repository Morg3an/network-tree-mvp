/**
 * Minimal IntaSend send-money client for the outbox worker.
 *
 * - Auth: `Authorization: Bearer <secret key>` (server side only; the
 *   publishable key is not needed for payouts).
 * - Every request has a timeout and `redirect: "error"`. GET and the status
 *   query are retried on network errors, timeouts, 429 and 5xx. `initiate` and
 *   `cancel` are NEVER retried here: a send whose response was lost is an
 *   `unknown` attempt an admin checks, never a second send.
 * - Errors carry only the HTTP status and IntaSend's machine-readable error
 *   code. Response bodies (names, phone numbers, account numbers) are never
 *   stored or logged.
 */

export interface IntasendConfig {
  /** e.g. https://sandbox.intasend.com/api/v1 (no trailing slash needed). */
  baseUrl: string;
  secretKey: string;
  timeoutMs: number;
  maxRetries?: number;
}

export type PayoutChannel = "MPESA-B2C" | "PESALINK";

export class IntasendError extends Error {
  constructor(
    /** HTTP status, or null for transport failures and timeouts. */
    readonly status: number | null,
    /** IntaSend error code (`invalid_request_data`, `limits_exceeded`, …), sanitized. */
    readonly code: string | null,
    /** Transport failure, timeout, 429 or 5xx. */
    readonly retryable: boolean,
    /** IntaSend answered "duplicate transaction detected": the key was used before. */
    readonly duplicate = false,
  ) {
    super(
      status === null
        ? `IntaSend ${code ?? "unreachable"}`
        : `IntaSend HTTP ${status}${duplicate ? " duplicate" : code ? ` ${code}` : ""}`,
    );
    this.name = "IntasendError";
  }

  /**
   * IntaSend refused the request outright, so nothing was sent: a 4xx other
   * than 408/409/429 that is not a duplicate. A timeout, a 5xx or a duplicate
   * leaves the outcome open.
   */
  get definiteRefusal(): boolean {
    return (
      this.status !== null &&
      this.status >= 400 &&
      this.status < 500 &&
      ![408, 409, 429].includes(this.status) &&
      !this.duplicate
    );
  }
}

export interface Wallet {
  wallet_id: string;
  currency: string;
  can_disburse: boolean;
  wallet_type: string | null;
  available_balance: number;
}

export interface InitiateTransaction {
  name: string;
  account: string;
  amount: number;
  narrative: string;
  idempotency_key: string;
  bank_code?: string;
}

export interface InitiateResult {
  tracking_id: string | null;
  file_id: string | null;
  status_code: string | null;
}

export interface PayoutTransactionStatus {
  transaction_id: string | null;
  status_code: string | null;
  status_description: string | null;
  provider_reference: string | null;
  provider_account_name: string | null;
  charge: number | null;
  idempotency_key: string | null;
}

export interface BatchStatus {
  tracking_id: string | null;
  file_id: string | null;
  status_code: string | null;
  transactions: PayoutTransactionStatus[];
}

export interface Bank {
  bank_name: string;
  bank_code: string;
}

export interface IntasendClient {
  wallets(currency: string): Promise<Wallet[]>;
  /** Registered account name, or null when IntaSend returns none. */
  validateAccount(input: { provider: PayoutChannel; account: string; bank_code?: string }): Promise<string | null>;
  initiate(input: {
    currency: string;
    provider: PayoutChannel;
    batchReference: string;
    transaction: InitiateTransaction;
  }): Promise<InitiateResult>;
  status(trackingId: string): Promise<BatchStatus>;
  cancel(fileId: string): Promise<void>;
  bankCodes(country?: string): Promise<Bank[]>;
}

const str = (v: unknown): string | null => (typeof v === "string" && v.trim() !== "" ? v.trim() : null);
const num = (v: unknown): number | null => {
  const n = typeof v === "number" ? v : typeof v === "string" && v.trim() !== "" ? Number(v) : Number.NaN;
  return Number.isFinite(n) ? n : null;
};
const obj = (v: unknown): Record<string, unknown> =>
  v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : {};

/** Machine-readable code of an IntaSend error body, and whether it is a duplicate. Never the detail text. */
function errorCodeOf(json: unknown): { code: string | null; duplicate: boolean } {
  const body = obj(json);
  const errors = Array.isArray(body["errors"]) ? body["errors"].map(obj) : [];
  const texts = [str(body["detail"]), ...errors.map((e) => str(e["detail"]))].filter((t): t is string => t !== null);
  const duplicate = texts.some((t) => /duplicate/i.test(t));
  const raw = str(errors[0]?.["code"]) ?? str(body["type"]);
  const code = raw && /^[a-z_]{1,40}$/.test(raw) ? raw : null;
  return { code, duplicate };
}

/** IntaSend's name/narrative rule: letters, digits, spaces, `-`, `_` and `:` only. */
export function intasendText(value: string, max: number): string {
  return value
    .normalize("NFKD")
    .replace(/[̀-ͯ]/g, "")
    .replace(/[^A-Za-z0-9 _:-]+/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, max);
}

export function createIntasendClient(cfg: IntasendConfig, fetchImpl: typeof fetch = fetch): IntasendClient {
  const base = cfg.baseUrl.replace(/\/+$/, "");
  const maxRetries = cfg.maxRetries ?? 2;

  async function request(
    method: "GET" | "POST",
    path: string,
    { body, retry, auth = true }: { body?: unknown; retry: boolean; auth?: boolean },
  ): Promise<unknown> {
    for (let attempt = 0; ; attempt += 1) {
      let res: Response;
      try {
        res = await fetchImpl(`${base}${path}`, {
          method,
          headers: {
            accept: "application/json",
            ...(auth && { authorization: `Bearer ${cfg.secretKey}` }),
            ...(body !== undefined && { "content-type": "application/json" }),
          },
          ...(body !== undefined && { body: JSON.stringify(body) }),
          redirect: "error",
          signal: AbortSignal.timeout(cfg.timeoutMs),
        });
      } catch (err) {
        if (retry && attempt < maxRetries) {
          await sleep(backoffMs(attempt));
          continue;
        }
        const timeout = err instanceof Error && (err.name === "TimeoutError" || err.name === "AbortError");
        throw new IntasendError(null, timeout ? "timeout" : "unreachable", true);
      }
      const text = await res.text();
      let json: unknown = null;
      if (text) {
        try {
          json = JSON.parse(text);
        } catch {
          json = null;
        }
      }
      if (res.ok) return json;
      const retryable = res.status === 429 || res.status >= 500;
      if (retry && retryable && attempt < maxRetries) {
        await sleep(backoffMs(attempt));
        continue;
      }
      const { code, duplicate } = errorCodeOf(json);
      throw new IntasendError(res.status, code, retryable, duplicate);
    }
  }

  return {
    async wallets(currency) {
      const json = await request("GET", `/wallets/?currency=${encodeURIComponent(currency)}`, { retry: true });
      const rows = Array.isArray(obj(json)["results"]) ? (obj(json)["results"] as unknown[]) : Array.isArray(json) ? json : [];
      return rows.map(obj).map((w) => ({
        wallet_id: str(w["wallet_id"]) ?? "",
        currency: str(w["currency"]) ?? "",
        can_disburse: w["can_disburse"] === true,
        wallet_type: str(w["wallet_type"]),
        available_balance: num(w["available_balance"]) ?? 0,
      }));
    },

    async validateAccount({ provider, account, bank_code }) {
      const json = await request("POST", "/send-money/validate-accounts/", {
        body: { provider, account, ...(bank_code && { bank_code }) },
        retry: false, // best effort; keeps a dispatch well inside the job lease
      });
      return str(obj(json)["name"]);
    },

    async initiate({ currency, provider, batchReference, transaction }) {
      const json = await request("POST", "/send-money/initiate/", {
        body: {
          currency,
          provider,
          requires_approval: "NO",
          batch_reference: batchReference,
          transactions: [{ ...transaction, amount: String(transaction.amount) }],
        },
        retry: false,
      });
      const b = obj(json);
      return { tracking_id: str(b["tracking_id"]), file_id: str(b["file_id"]), status_code: str(b["status_code"]) };
    },

    async status(trackingId) {
      // A read: safe to retry.
      const json = await request("POST", "/send-money/status/", { body: { tracking_id: trackingId }, retry: true });
      const b = obj(json);
      const txs = Array.isArray(b["transactions"]) ? b["transactions"].map(obj) : [];
      return {
        tracking_id: str(b["tracking_id"]),
        file_id: str(b["file_id"]),
        status_code: str(b["status_code"]),
        transactions: txs.map((t) => ({
          transaction_id: str(t["transaction_id"]),
          status_code: str(t["status_code"]),
          status_description: str(t["status_description"]),
          provider_reference: str(t["provider_reference"]),
          provider_account_name: str(t["provider_account_name"]),
          charge: num(t["charge"]),
          idempotency_key: str(t["idempotency_key"]),
        })),
      };
    },

    async cancel(fileId) {
      await request("POST", "/send-money/cancel/", { body: { file_id: fileId }, retry: false });
    },

    async bankCodes(country = "ke") {
      const json = await request("GET", `/send-money/bank-codes/${encodeURIComponent(country)}/`, {
        retry: true,
        auth: false,
      });
      const rows = Array.isArray(json) ? json.map(obj) : [];
      return rows
        .map((r) => ({ bank_name: str(r["bank_name"]) ?? "", bank_code: str(r["bank_code"]) ?? String(r["bank_code"] ?? "") }))
        .filter((r) => r.bank_name !== "" && /^[0-9]{1,10}$/.test(r.bank_code));
    },
  };
}

function backoffMs(attempt: number): number {
  const base = 250 * 2 ** attempt;
  return base + Math.floor(Math.random() * base * 0.5);
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
