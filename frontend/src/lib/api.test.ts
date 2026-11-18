import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// The gateway transport (Phase 5). Supabase is replaced by a stub so the
// tests control the session token and the mock-mode switch.
const state = vi.hoisted(() => ({
  mock: false,
  token: "tok-123" as string | null,
}));

vi.mock("@/lib/supabase", () => ({
  checkIsMockMode: () => state.mock,
  supabase: {
    auth: {
      getSession: async () => ({
        data: {
          session: state.token ? { access_token: state.token } : null,
        },
      }),
    },
  },
}));

import {
  ApiClientError,
  gatewayBaseUrl,
  gatewayEnabled,
  gatewayRequest,
  seg,
} from "./api";

type Call = { url: string; init: RequestInit };
let calls: Call[];

function respond(status: number, body: unknown) {
  const fetchMock = vi.fn(async (url: string, init: RequestInit) => {
    calls.push({ url, init });
    return new Response(
      typeof body === "string" ? body : JSON.stringify(body),
      { status, headers: { "content-type": "application/json" } },
    );
  });
  vi.stubGlobal("fetch", fetchMock);
  return fetchMock;
}

function header(call: Call | undefined, name: string): string | null {
  return new Headers(call?.init.headers).get(name);
}

beforeEach(() => {
  calls = [];
  state.mock = false;
  state.token = "tok-123";
  vi.stubEnv("VITE_API_URL", "http://127.0.0.1:8788");
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

describe("gateway switch", () => {
  it("strips trailing slashes and a trailing /v1 from VITE_API_URL", () => {
    vi.stubEnv("VITE_API_URL", " http://gw.example:8787/v1/ ");
    expect(gatewayBaseUrl()).toBe("http://gw.example:8787");
  });

  it("is off only in mock mode (Phase 6: no PostgREST fallback without VITE_API_URL)", () => {
    expect(gatewayEnabled()).toBe(true);
    state.mock = true;
    expect(gatewayEnabled()).toBe(false);
    state.mock = false;
    vi.stubEnv("VITE_API_URL", "  ");
    expect(gatewayEnabled()).toBe(true);
    expect(gatewayBaseUrl()).toBeUndefined();
  });

  it("refuses in mock mode before reading the session or fetching", async () => {
    state.mock = true;
    const fetchMock = respond(200, { data: {} });
    await expect(gatewayRequest("/me")).rejects.toMatchObject({
      code: "mock_mode",
    });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("refuses to call without a base URL", async () => {
    vi.stubEnv("VITE_API_URL", "");
    const fetchMock = respond(200, { data: {} });
    await expect(gatewayRequest("/me")).rejects.toBeInstanceOf(ApiClientError);
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

describe("gatewayRequest", () => {
  it("prefixes /v1, adds the query string and unwraps { data }", async () => {
    respond(200, { data: { rewards: [1, 2] } });
    const data = await gatewayRequest<{ rewards: number[] }>("/rewards", {
      query: { limit: 500, offset: 0, status: undefined },
    });
    expect(data).toEqual({ rewards: [1, 2] });
    expect(calls[0]?.url).toBe(
      "http://127.0.0.1:8788/v1/rewards?limit=500&offset=0",
    );
    expect(calls[0]?.init.method).toBe("GET");
  });

  it("sends the bearer token, JSON body and extra headers", async () => {
    respond(201, { data: { ok: true } });
    await gatewayRequest("/redemptions", {
      method: "POST",
      body: { request_amount: 5 },
      headers: { "Idempotency-Key": "key-0001-abcd" },
    });
    const call = calls[0];
    expect(header(call, "authorization")).toBe("Bearer tok-123");
    expect(header(call, "content-type")).toBe("application/json");
    expect(header(call, "idempotency-key")).toBe("key-0001-abcd");
    expect(call?.init.body).toBe('{"request_amount":5}');
  });

  it("sends no Content-Type and no body on a bodiless POST", async () => {
    respond(200, { data: {} });
    await gatewayRequest("/members/x/activate", { method: "POST" });
    expect(header(calls[0], "content-type")).toBeNull();
    expect(calls[0]?.init.body).toBeUndefined();
  });

  it("auth required without a session → 401 before any fetch", async () => {
    state.token = null;
    const fetchMock = respond(200, { data: {} });
    await expect(gatewayRequest("/me")).rejects.toMatchObject({
      status: 401,
    });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("auth optional sends the token only when signed in", async () => {
    respond(200, { data: {} });
    await gatewayRequest("/join/redeem", { method: "POST", auth: "optional" });
    expect(header(calls[0], "authorization")).toBe("Bearer tok-123");
    state.token = null;
    await gatewayRequest("/join/redeem", { method: "POST", auth: "optional" });
    expect(header(calls[1], "authorization")).toBeNull();
  });

  it("auth none never sends the token", async () => {
    respond(200, { data: {} });
    await gatewayRequest("/join/validate", { method: "POST", auth: "none" });
    expect(header(calls[0], "authorization")).toBeNull();
  });

  it("passes the error envelope's message, code and retryable through", async () => {
    respond(409, {
      error: {
        code: "retry",
        message: "Please try again",
        request_id: "r",
        retryable: true,
      },
    });
    const err = await gatewayRequest("/x").catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ApiClientError);
    expect(err).toMatchObject({
      message: "Please try again",
      status: 409,
      code: "retry",
      retryable: true,
    });
  });

  it("falls back to a generic message for a non-JSON error", async () => {
    respond(502, "<html>bad gateway</html>");
    await expect(gatewayRequest("/x")).rejects.toMatchObject({
      message: "Request failed (502).",
      status: 502,
      retryable: false,
    });
  });

  it("a network failure is retryable with code network", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => {
        throw new TypeError("fetch failed");
      }),
    );
    await expect(gatewayRequest("/x")).rejects.toMatchObject({
      status: 0,
      code: "network",
      retryable: true,
    });
  });

  it("a 2xx without { data } is an error, not undefined", async () => {
    respond(200, { rewards: [] });
    await expect(gatewayRequest("/rewards")).rejects.toBeInstanceOf(
      ApiClientError,
    );
  });

  it("rejects relative and protocol-relative paths", async () => {
    const fetchMock = respond(200, { data: {} });
    await expect(gatewayRequest("me")).rejects.toBeInstanceOf(ApiClientError);
    await expect(gatewayRequest("//evil.example/v1")).rejects.toBeInstanceOf(
      ApiClientError,
    );
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("seg() keeps path separators out of ids", () => {
    expect(seg("a/b?c#d")).toBe("a%2Fb%3Fc%23d");
  });
});
