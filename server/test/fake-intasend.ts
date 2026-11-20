import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { randomUUID } from "node:crypto";

/**
 * In-process stand-in for IntaSend's send-money API (/api/v1), modelling the
 * behaviour the worker depends on:
 *   - Bearer auth on everything except the bank-code list;
 *   - GET /wallets/?currency=KES → {results:[{wallet_id, currency, can_disburse, available_balance}]};
 *   - POST /send-money/validate-accounts/ → {name} (or no name, as the sandbox often answers);
 *   - POST /send-money/initiate/ → {tracking_id, file_id, status_code}; a reused
 *     idempotency_key → 400 "duplicate transaction detected";
 *   - POST /send-money/status/ {tracking_id} → the batch with its transactions
 *     (the test sets the next status with setStatus);
 *   - POST /send-money/cancel/ {file_id}; GET /send-money/bank-codes/ke/.
 * Fault injection: `initiateMode` (ok | refuse | error500 | noTracking).
 */
export interface FakeBatch {
  tracking_id: string;
  file_id: string;
  status_code: string;
  transactions: Array<Record<string, unknown>>;
}

export interface FakeIntasend {
  url: string;
  secretKey: string;
  wallet: { balance: number; canDisburse: boolean };
  /** Name validate-accounts reports, or null (no name). */
  validatedName: string | null;
  initiateMode: "ok" | "refuse" | "error500" | "noTracking";
  batches: Map<string, FakeBatch>;
  log: Array<{ method: string; path: string; status: number; body?: Record<string, unknown> }>;
  cancelled: string[];
  /** Sets the batch and its (only) transaction status for the next status query. */
  setStatus(
    trackingId: string,
    s: { batch?: string; tx?: string; transaction_id?: string; account_name?: string | null; description?: string },
  ): void;
  count(path: string): number;
  close(): Promise<void>;
}

export async function startFakeIntasend(): Promise<FakeIntasend> {
  const secretKey = `ISSecretKey_test_${randomUUID()}`;
  const usedKeys = new Set<string>();
  const fake: FakeIntasend = {
    url: "",
    secretKey,
    wallet: { balance: 1_000_000, canDisburse: true },
    validatedName: null,
    initiateMode: "ok",
    batches: new Map(),
    log: [],
    cancelled: [],
    setStatus(trackingId, s) {
      const b = fake.batches.get(trackingId);
      if (!b) throw new Error(`unknown batch ${trackingId}`);
      if (s.batch) b.status_code = s.batch;
      const tx = b.transactions[0]!;
      if (s.tx) tx["status_code"] = s.tx;
      if (s.transaction_id) tx["transaction_id"] = s.transaction_id;
      if (s.account_name !== undefined) tx["provider_account_name"] = s.account_name;
      if (s.description) tx["status_description"] = s.description;
    },
    count: (path) => fake.log.filter((l) => l.path.startsWith(path)).length,
    close: () => new Promise((resolve) => server.close(() => resolve())),
  };

  const send = (res: ServerResponse, status: number, body: unknown) => {
    res.writeHead(status, { "content-type": "application/json" });
    res.end(JSON.stringify(body));
  };

  const server = createServer(async (req: IncomingMessage, res: ServerResponse) => {
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(c as Buffer);
    const raw = Buffer.concat(chunks).toString("utf8");
    const body = raw ? (JSON.parse(raw) as Record<string, unknown>) : undefined;
    const url = new URL(req.url ?? "/", "http://fake");
    const path = url.pathname.replace(/^\/api\/v1/, "");
    const reply = (status: number, payload: unknown) => {
      fake.log.push({ method: req.method ?? "", path, status, ...(body && { body }) });
      send(res, status, payload);
    };

    if (path === "/send-money/bank-codes/ke/" && req.method === "GET") {
      return reply(200, [
        { bank_name: "Equity Bank", bank_code: "68" },
        { bank_name: "KCB", bank_code: "1" },
        { bank_name: "Broken row", bank_code: "x" },
      ]);
    }
    if (req.headers.authorization !== `Bearer ${secretKey}`) {
      return reply(401, { type: "client_error", errors: [{ code: "not_authenticated", detail: "Invalid token." }] });
    }

    if (path === "/wallets/" && req.method === "GET") {
      return reply(200, {
        results: [
          {
            wallet_id: "WALLET1",
            currency: url.searchParams.get("currency") ?? "KES",
            wallet_type: "SETTLEMENT",
            can_disburse: fake.wallet.canDisburse,
            available_balance: fake.wallet.balance,
          },
        ],
      });
    }
    if (path === "/send-money/validate-accounts/" && req.method === "POST") {
      return reply(200, { account: body?.["account"], ...(fake.validatedName !== null && { name: fake.validatedName }) });
    }
    if (path === "/send-money/initiate/" && req.method === "POST") {
      if (fake.initiateMode === "refuse") {
        return reply(400, { type: "client_error", errors: [{ code: "invalid_request_data", detail: "Invalid account" }] });
      }
      if (fake.initiateMode === "error500") return reply(502, { detail: "upstream" });
      const txs = (body?.["transactions"] as Array<Record<string, unknown>>) ?? [];
      const key = String(txs[0]?.["idempotency_key"] ?? "");
      if (usedKeys.has(key)) {
        return reply(400, { type: "client_error", errors: [{ code: "invalid_request_data", detail: "Duplicate transaction detected" }] });
      }
      usedKeys.add(key);
      const b: FakeBatch = {
        tracking_id: randomUUID(),
        file_id: `F${randomUUID().slice(0, 8).toUpperCase()}`,
        status_code: "BP103",
        transactions: txs.map((t) => ({
          transaction_id: null,
          status_code: "TP101",
          status_description: "Processing",
          provider_reference: null,
          provider_account_name: null,
          charge: "10.00",
          idempotency_key: t["idempotency_key"],
          account: t["account"],
          amount: t["amount"],
        })),
      };
      fake.batches.set(b.tracking_id, b);
      if (fake.initiateMode === "noTracking") return reply(200, { status: "Processing" });
      return reply(200, { tracking_id: b.tracking_id, file_id: b.file_id, status_code: b.status_code });
    }
    if (path === "/send-money/status/" && req.method === "POST") {
      const b = fake.batches.get(String(body?.["tracking_id"] ?? ""));
      if (!b) return reply(404, { detail: "Not found." });
      return reply(200, b);
    }
    if (path === "/send-money/cancel/" && req.method === "POST") {
      const fileId = String(body?.["file_id"] ?? "");
      fake.cancelled.push(fileId);
      for (const b of fake.batches.values()) if (b.file_id === fileId) b.status_code = "BE111";
      return reply(200, { status: "Cancelled" });
    }
    return reply(404, { detail: "Not found." });
  });

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  fake.url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/v1`;
  return fake;
}
