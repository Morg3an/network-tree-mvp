// frontend/src/lib/api.ts
//
// Client for the Node gateway (`server/`, AGENTS.md §6). The gateway is
// the only data path of a live build: every hook calls its `/v1`
// routes whenever mock mode is off. VITE_API_URL must name the gateway origin,
// e.g. http://127.0.0.1:8787 (no `/v1`; this client adds it); a build without
// it fails every data call with an explicit "gateway is not configured" error.
// The hooks' Supabase-shaped branches run only in mock mode (dev server or a
// VITE_USE_MOCK_DATA=true build), where `supabase` is the in-memory mock.
//
// Envelope (AGENTS.md §6.2): success → `{ data }`; failure →
// `{ error: { code, message, request_id, retryable?, issues? } }`. A 22023
// message is the RPC's own end-user text and is passed through as is.

import { z } from "zod";
import { checkIsMockMode, supabase } from "@/lib/supabase";

/** Gateway origin from VITE_API_URL, trailing slashes and `/v1` removed. */
export function gatewayBaseUrl(): string | undefined {
  const raw = import.meta.env.VITE_API_URL?.trim();
  if (!raw) return undefined;
  return raw.replace(/\/+$/, "").replace(/\/v1$/, "");
}

/**
 * True when the hooks must call the gateway: always, except in mock mode
 * (Phase 6). A live build never falls back to PostgREST, so a missing
 * VITE_API_URL surfaces as an error instead of a silent second data path.
 */
export function gatewayEnabled(): boolean {
  return !checkIsMockMode();
}

/** Retrieves the current session token for Bearer authentication. */
export async function getAccessToken(): Promise<string | null> {
  const { data } = await supabase.auth.getSession();
  return data.session?.access_token ?? null;
}

export class ApiClientError extends Error {
  status: number;
  /** Gateway error code (`invalid_request`, `maker_checker`, …), if any. */
  code: string | undefined;
  retryable: boolean;

  constructor(message: string, status = 0, code?: string, retryable = false) {
    super(message);
    this.name = "ApiClientError";
    this.status = status;
    this.code = code;
    this.retryable = retryable;
  }
}

export interface GatewayRequestOptions {
  method?: "GET" | "POST" | "PUT" | "DELETE";
  body?: unknown;
  /**
   * `required` (default): the caller must be signed in.
   * `optional`: send the token when there is a session (join/redeem).
   * `none`: never send one (public routes).
   */
  auth?: "required" | "optional" | "none";
  query?: Record<string, string | number | undefined>;
  headers?: Record<string, string>;
}

const errorEnvelopeSchema = z.object({
  error: z.object({
    code: z.string().optional(),
    message: z.string().optional(),
    retryable: z.boolean().optional(),
  }),
});

/** One `/v1` call: returns `data`, throws ApiClientError otherwise. */
export async function gatewayRequest<T = unknown>(
  path: string,
  {
    method = "GET",
    body,
    auth = "required",
    query,
    headers: extraHeaders,
  }: GatewayRequestOptions = {},
): Promise<T> {
  // Mock isolation (fail closed): the hooks already branch on
  // gatewayEnabled(), but a caller that forgets must still never reach the
  // gateway, nor read a real session token, while mock mode is on.
  if (checkIsMockMode()) {
    throw new ApiClientError(
      "Mock mode is on: requests to the gateway are blocked.",
      0,
      "mock_mode",
    );
  }
  const base = gatewayBaseUrl();
  if (!base) {
    throw new ApiClientError(
      "The gateway is not configured (VITE_API_URL missing).",
      0,
    );
  }
  if (!path.startsWith("/") || path.startsWith("//")) {
    throw new ApiClientError(`Invalid API path: ${path}`, 0);
  }

  const headers = new Headers({ Accept: "application/json" });
  for (const [name, value] of Object.entries(extraHeaders ?? {})) {
    headers.set(name, value);
  }
  if (body !== undefined) {
    headers.set("Content-Type", "application/json");
  }
  if (auth !== "none") {
    const token = await getAccessToken();
    if (token) {
      headers.set("Authorization", `Bearer ${token}`);
    } else if (auth === "required") {
      throw new ApiClientError("Please sign in before continuing.", 401);
    }
  }

  const search = new URLSearchParams();
  for (const [key, value] of Object.entries(query ?? {})) {
    if (value !== undefined) search.set(key, String(value));
  }
  const qs = search.toString();
  const url = `${base}/v1${path}${qs ? `?${qs}` : ""}`;

  let response: Response;
  try {
    response = await fetch(
      url,
      body === undefined
        ? { method, headers }
        : { method, headers, body: JSON.stringify(body) },
    );
  } catch {
    throw new ApiClientError(
      "Could not reach the server. Check your connection and try again.",
      0,
      "network",
      true,
    );
  }

  let payload: unknown = null;
  try {
    payload = await response.json();
  } catch {
    // Non-JSON bodies fall through to the generic messages below.
  }

  if (!response.ok) {
    const parsed = errorEnvelopeSchema.safeParse(payload);
    const err = parsed.success ? parsed.data.error : undefined;
    throw new ApiClientError(
      err?.message ?? `Request failed (${response.status}).`,
      response.status,
      err?.code,
      err?.retryable ?? false,
    );
  }

  if (payload && typeof payload === "object" && "data" in payload) {
    return (payload as { data: T }).data;
  }
  throw new ApiClientError("The server returned an unexpected response.", 0);
}

/** Path segment for an id (uuid or rule key); never lets `/` or `?` through. */
export function seg(value: string): string {
  return encodeURIComponent(value);
}

/* -------------------------------------------------------------------------- */
/*  Opportunity Tracker passthrough (Options A/B/D/E — AGENTS.md §3/§4)        */
/* -------------------------------------------------------------------------- */

export const opportunityOptionSchema = z.enum(["A", "B", "D", "E"]);

/**
 * Submission contract. `referred_by_contact_ids` is the multi-select
 * co-referrer array required for Options D/E (deal-specific attribution);
 * when omitted, ledger attribution defaults to the topological backing chain.
 */
export const opportunitySubmissionSchema = z.object({
  opportunity_type: opportunityOptionSchema,
  opportunity_name: z
    .string()
    .trim()
    .min(3, "Give the opportunity a recognizable name.")
    .max(200),
  amount: z.number().positive().max(1e12).optional(),
  currency: z
    .string()
    .trim()
    .toUpperCase()
    .regex(/^[A-Z0-9]{3,10}$/, "Use a 3-10 letter/digit currency code.")
    .optional(),
  notes: z.string().trim().max(2000).optional(),
  referred_by_contact_ids: z
    .array(z.string().uuid())
    .max(10, "Tag at most 10 co-referrers.")
    .optional(),
});

export type OpportunitySubmission = z.infer<typeof opportunitySubmissionSchema>;

export const crmSubmissionResultSchema = z.object({
  success: z.literal(true),
  crm_reference: z.string().nullable().optional(),
  submitted_at: z.string().optional(),
  pipeline: z.string().optional(),
  // Explicit, auditable promise from the passthrough: no ledger writes.
  ledger_written: z.boolean().optional(),
});

/** POST /v1/opportunities → 202 (the worker creates the CRM record later). */
const gatewaySubmissionSchema = z.object({
  tracker_id: z.string().uuid(),
  status: z.string(),
  crm_sync: z.literal("queued"),
  created_at: z.string(),
});

export type CrmSubmissionResult = {
  crmReference: string | null;
  pipeline: string;
  /** Tracker row id; set on the gateway path (it inserts the row itself). */
  trackerId?: string;
};

/**
 * Pushes an opportunity to the external CRM (ERPNext) pipeline. Strictly a
 * pre-ledger passthrough: a value_event row is only ever created by the
 * ERPNext webhook when the deal is won, then signed off by two admins.
 *
 * Gateway: one call inserts the tracker row and queues the CRM job, so the
 * caller must NOT insert a staging row as well. Mock mode: the mock
 * client's in-memory `submit-opportunity` stand-in.
 */
export async function submitOpportunity(
  input: OpportunitySubmission,
): Promise<CrmSubmissionResult> {
  const parsed = opportunitySubmissionSchema.safeParse(input);
  if (!parsed.success) {
    throw new ApiClientError(
      parsed.error.issues[0]?.message ?? "Invalid opportunity payload.",
      0,
    );
  }
  const payload = parsed.data;

  if (gatewayEnabled()) {
    const raw = await gatewayRequest<unknown>("/opportunities", {
      method: "POST",
      body: payload,
    });
    const result = gatewaySubmissionSchema.safeParse(raw);
    if (!result.success) {
      throw new ApiClientError(
        "The CRM pipeline returned an unexpected response.",
        0,
      );
    }
    return {
      crmReference: null,
      pipeline: "CRM (queued)",
      trackerId: result.data.tracker_id,
    };
  }

  // Mock mode only: the mock client answers this in memory (no Edge Function
  // exists any more since Phase 6).
  const { data, error } = await supabase.functions.invoke(
    "submit-opportunity",
    { body: payload },
  );
  if (error) {
    const message = (error as { message?: string }).message;
    throw new ApiClientError(message || "Failed to reach the CRM pipeline.", 0);
  }
  const result = crmSubmissionResultSchema.safeParse(data);
  if (!result.success) {
    throw new ApiClientError(
      "The CRM pipeline returned an unexpected response.",
      0,
    );
  }
  return {
    crmReference: result.data.crm_reference ?? null,
    pipeline: result.data.pipeline ?? "CRM",
  };
}
