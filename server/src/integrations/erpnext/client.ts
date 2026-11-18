/**
 * Minimal Frappe REST client for the outbox worker (/api/resource/<DocType>).
 *
 * - Auth: `Authorization: token <api_key>:<api_secret>` (dedicated integration
 *   user; see AGENTS.md §4.4).
 * - Every request has a timeout. Idempotent methods (GET, PUT) retry up to
 *   `maxRetries` times with jittered backoff on network errors, timeouts, 429
 *   and 5xx. POST is never retried here: a create whose response was lost is
 *   recovered by the caller's look-up-by-custom-field on the next attempt.
 * - A circuit breaker opens after consecutive transport/5xx failures and
 *   short-circuits calls while open.
 * - Errors carry only HTTP status + Frappe `exc_type`. Response bodies (which
 *   can contain names, emails and tracebacks) are never stored or logged.
 */

export interface ErpnextConfig {
  baseUrl: string;
  apiKey: string;
  apiSecret: string;
  timeoutMs: number;
  maxRetries: number;
}

export type Doc = Record<string, unknown>;
export type Filter = [string, string, unknown] | [string, string, string, unknown];

export class ErpnextError extends Error {
  constructor(
    /** HTTP status, or null for transport failures / an open circuit. */
    readonly status: number | null,
    /** Frappe exception class (e.g. LinkValidationError), sanitized. */
    readonly excType: string | null,
    /** Transport failure, timeout, 429 or 5xx. */
    readonly retryable: boolean,
  ) {
    super(status === null ? `ERPNext ${excType ?? "unreachable"}` : `ERPNext HTTP ${status}${excType ? ` ${excType}` : ""}`);
    this.name = "ErpnextError";
  }

  /** A unique-key collision on insert (DuplicateEntryError 409 / UniqueValidationError). */
  get isDuplicate(): boolean {
    return this.status === 409 || this.excType === "DuplicateEntryError" || this.excType === "UniqueValidationError";
  }
}

export interface CircuitBreaker {
  /** Throws ErpnextError(null, "CircuitOpen") while open. */
  check(): void;
  success(): void;
  failure(): void;
  /** ms until a trial call is allowed again (0 when closed). */
  remainingMs(): number;
}

export function createCircuitBreaker(threshold = 5, openMs = 60_000, now: () => number = Date.now): CircuitBreaker {
  let failures = 0;
  let openUntil = 0;
  return {
    check() {
      if (openUntil > now()) throw new ErpnextError(null, "CircuitOpen", true);
    },
    success() {
      failures = 0;
      openUntil = 0;
    },
    failure() {
      failures += 1;
      if (failures >= threshold) {
        openUntil = now() + openMs;
        failures = 0;
      }
    },
    remainingMs() {
      return Math.max(0, openUntil - now());
    },
  };
}

export interface ErpnextClient {
  /** null on 404. */
  getDoc(doctype: string, name: string): Promise<Doc | null>;
  list(doctype: string, opts: { filters?: Filter[]; fields: string[]; orderBy?: string; limit?: number }): Promise<Doc[]>;
  findOne(doctype: string, filters: Filter[], fields?: string[]): Promise<Doc | null>;
  insert(doctype: string, doc: Doc): Promise<Doc>;
  update(doctype: string, name: string, patch: Doc): Promise<Doc>;
  readonly breaker: CircuitBreaker;
}

const EXC_TYPE_RE = /^[A-Za-z][A-Za-z0-9_]{0,63}$/;

async function excTypeOf(res: Response): Promise<string | null> {
  try {
    const body = (await res.json()) as { exc_type?: unknown };
    return typeof body.exc_type === "string" && EXC_TYPE_RE.test(body.exc_type) ? body.exc_type : null;
  } catch {
    return null;
  }
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export function createErpnextClient(
  config: ErpnextConfig,
  breaker: CircuitBreaker = createCircuitBreaker(),
  fetchImpl: typeof fetch = fetch,
): ErpnextClient {
  const base = config.baseUrl.replace(/\/+$/, "");
  const headers = {
    authorization: `token ${config.apiKey}:${config.apiSecret}`,
    accept: "application/json",
    "content-type": "application/json",
  };

  async function request(method: "GET" | "POST" | "PUT", path: string, body?: Doc): Promise<{ status: number; json: unknown }> {
    const retries = method === "POST" ? 0 : config.maxRetries;
    for (let attempt = 0; ; attempt++) {
      breaker.check();
      let res: Response;
      try {
        res = await fetchImpl(`${base}${path}`, {
          method,
          headers,
          ...(body ? { body: JSON.stringify(body) } : {}),
          signal: AbortSignal.timeout(config.timeoutMs),
          redirect: "error",
        });
      } catch (err) {
        breaker.failure();
        const timeout = err instanceof Error && (err.name === "TimeoutError" || err.name === "AbortError");
        if (attempt < retries) {
          await sleep(backoffMs(attempt));
          continue;
        }
        throw new ErpnextError(null, timeout ? "Timeout" : "NetworkError", true);
      }

      if (res.ok) {
        breaker.success();
        const json = res.status === 204 ? null : await res.json().catch(() => null);
        return { status: res.status, json };
      }

      const retryable = res.status === 429 || res.status >= 500;
      if (retryable) breaker.failure();
      else breaker.success(); // the server answered; a 4xx is not an outage
      const excType = await excTypeOf(res);
      if (retryable && attempt < retries) {
        await sleep(backoffMs(attempt));
        continue;
      }
      throw new ErpnextError(res.status, excType, retryable);
    }
  }

  const resourcePath = (doctype: string, name?: string) =>
    `/api/resource/${encodeURIComponent(doctype)}${name === undefined ? "" : `/${encodeURIComponent(name)}`}`;

  const dataOf = (json: unknown): unknown => (json && typeof json === "object" ? (json as { data?: unknown }).data : undefined);

  const client: ErpnextClient = {
    breaker,
    async getDoc(doctype, name) {
      try {
        const { json } = await request("GET", resourcePath(doctype, name));
        const data = dataOf(json);
        return data && typeof data === "object" ? (data as Doc) : null;
      } catch (err) {
        if (err instanceof ErpnextError && err.status === 404) return null;
        throw err;
      }
    },
    async list(doctype, { filters = [], fields, orderBy, limit = 20 }) {
      const qs = new URLSearchParams({
        fields: JSON.stringify(fields),
        filters: JSON.stringify(filters),
        limit_page_length: String(limit),
      });
      if (orderBy) qs.set("order_by", orderBy);
      const { json } = await request("GET", `${resourcePath(doctype)}?${qs.toString()}`);
      const data = dataOf(json);
      return Array.isArray(data) ? (data.filter((d) => d && typeof d === "object") as Doc[]) : [];
    },
    async findOne(doctype, filters, fields = ["name"]) {
      const rows = await client.list(doctype, { filters, fields, limit: 2 });
      return rows[0] ?? null;
    },
    async insert(doctype, doc) {
      const { json } = await request("POST", resourcePath(doctype), doc);
      const data = dataOf(json);
      if (!data || typeof data !== "object" || typeof (data as Doc)["name"] !== "string") {
        throw new ErpnextError(200, "UnexpectedResponse", true);
      }
      return data as Doc;
    },
    async update(doctype, name, patch) {
      const { json } = await request("PUT", resourcePath(doctype, name), patch);
      const data = dataOf(json);
      return data && typeof data === "object" ? (data as Doc) : {};
    },
  };
  return client;
}

function backoffMs(attempt: number): number {
  const base = 250 * 2 ** attempt;
  return base + Math.floor(Math.random() * base * 0.5);
}
