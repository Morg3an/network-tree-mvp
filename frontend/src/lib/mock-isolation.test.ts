import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// Mock isolation (fail closed): while mock mode is on, neither the real
// Supabase client nor the gateway client may touch the network. The hooks
// already branch on mock mode; these tests pin the second line of defence.
// Phase 6: outside mock mode the real client may reach GoTrue only, and a
// live build (no dev tooling) has no mock mode at all.
import {
  AUTH_ONLY_MESSAGE,
  MOCK_MODE_BLOCKED_MESSAGE,
  getActiveSupabase,
  getRealSupabase,
  guardedFetch,
  supabase,
} from "./supabase";
import { mockSupabase } from "./mock-supabase-client";
import { ApiClientError, gatewayRequest } from "./api";

let fetchSpy: ReturnType<typeof vi.fn>;

beforeEach(() => {
  fetchSpy = vi.fn(
    async () =>
      new Response(JSON.stringify({ data: {} }), {
        status: 200,
        headers: { "content-type": "application/json" },
      }),
  );
  vi.stubGlobal("fetch", fetchSpy);
  vi.stubEnv("VITE_API_URL", "http://127.0.0.1:8788");
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

const mockOn = () => vi.stubEnv("VITE_USE_MOCK_DATA", "true");
const mockOff = () => vi.stubEnv("VITE_USE_MOCK_DATA", "false");

describe("guardedFetch", () => {
  it("rejects in mock mode without calling fetch", async () => {
    mockOn();
    await expect(
      guardedFetch("http://127.0.0.1:54321/rest/v1/member"),
    ).rejects.toThrow(MOCK_MODE_BLOCKED_MESSAGE);
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("passes GoTrue through when mock mode is off", async () => {
    mockOff();
    await guardedFetch(
      "http://127.0.0.1:54321/auth/v1/token?grant_type=password",
    );
    await guardedFetch(new URL("http://127.0.0.1:54321/auth/v1/user"));
    expect(fetchSpy).toHaveBeenCalledTimes(2);
  });

  it("refuses PostgREST, Edge Functions and look-alike hosts when mock mode is off", async () => {
    mockOff();
    for (const url of [
      "http://127.0.0.1:54321/rest/v1/member",
      "http://127.0.0.1:54321/rest/v1/rpc/get_network",
      "http://127.0.0.1:54321/functions/v1/submit-opportunity",
      "http://127.0.0.1:54321/storage/v1/object/x",
      "http://127.0.0.1:54321/auth/v1",
      "http://127.0.0.1:543210/auth/v1/user",
      "http://evil.example/http://127.0.0.1:54321/auth/v1/",
    ]) {
      await expect(guardedFetch(url)).rejects.toThrow(AUTH_ONLY_MESSAGE);
    }
    expect(fetchSpy).not.toHaveBeenCalled();
  });
});

describe("the supabase proxy outside mock mode", () => {
  it("exposes auth only", () => {
    mockOff();
    expect(typeof supabase.auth.getSession).toBe("function");
    expect(() => supabase.from("member")).toThrow(AUTH_ONLY_MESSAGE);
    expect(() => supabase.rpc("get_network")).toThrow(AUTH_ONLY_MESSAGE);
    expect(() => supabase.functions).toThrow(AUTH_ONLY_MESSAGE);
    expect(() => supabase.storage).toThrow(AUTH_ONLY_MESSAGE);
    expect(fetchSpy).not.toHaveBeenCalled();
  });
});

describe("a live build (no dev tooling)", () => {
  it("ignores VITE_USE_MOCK_DATA and localStorage.use_mock_data", async () => {
    vi.resetModules();
    vi.stubEnv("DEV", false);
    vi.stubEnv("VITE_USE_MOCK_DATA", "false");
    const store = new Map([["use_mock_data", "true"]]);
    vi.stubGlobal("window", {});
    vi.stubGlobal("localStorage", {
      getItem: (k: string) => store.get(k) ?? null,
    });
    try {
      const live = await import("./supabase");
      const liveApi = await import("./api");
      const tools = await import("./dev-tools");
      expect(tools.DEV_TOOLS_ENABLED).toBe(false);
      expect(live.checkIsMockMode()).toBe(false);
      expect(liveApi.gatewayEnabled()).toBe(true);
      expect(() => live.supabase.from("member")).toThrow(AUTH_ONLY_MESSAGE);
    } finally {
      vi.resetModules();
    }
  });
});

describe("the real client in mock mode", () => {
  it("the proxy answers from the mock engine and never fetches", async () => {
    mockOn();
    expect(getActiveSupabase()).toBe(mockSupabase);
    await supabase.auth.getSession();
    await supabase.from("member").select("*");
    await supabase.rpc("get_network");
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("a real client created in live mode cannot reach Supabase after a flip to mock", async () => {
    mockOff();
    const real = getRealSupabase();
    expect(getActiveSupabase()).toBe(real);
    mockOn();

    // A blocked request looks like a network error, so PostgREST GETs and
    // GoTrue's refresh retry with backoff (never with a real fetch). Fake
    // timers run those retries out in milliseconds.
    vi.useFakeTimers();
    try {
      const pending = Promise.all([
        real.from("member").select("*"),
        real.rpc("get_network"),
        real.auth.refreshSession({ refresh_token: "not-a-real-token" }),
        real.functions.invoke("submit-opportunity", { body: {} }),
      ]);
      for (let i = 0; i < 20; i++) await vi.advanceTimersByTimeAsync(5_000);
      const [rest, rpc, refresh, fn] = await pending;
      expect(rest.error?.message ?? "").toContain(MOCK_MODE_BLOCKED_MESSAGE);
      expect(rpc.error?.message ?? "").toContain(MOCK_MODE_BLOCKED_MESSAGE);
      expect(refresh.error?.message ?? "").toContain(MOCK_MODE_BLOCKED_MESSAGE);
      expect(fn.error).not.toBeNull();
    } finally {
      vi.useRealTimers();
    }

    expect(fetchSpy).not.toHaveBeenCalled();
  });
});

describe("gatewayRequest in mock mode", () => {
  it("refuses before reading a session or calling fetch", async () => {
    mockOn();
    const err = await gatewayRequest("/me").catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ApiClientError);
    expect(err).toMatchObject({ code: "mock_mode", status: 0 });
    const pub = await gatewayRequest("/join/validate", {
      method: "POST",
      auth: "none",
      body: { token: "x" },
    }).catch((e: unknown) => e);
    expect(pub).toMatchObject({ code: "mock_mode" });
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("calls the gateway when mock mode is off (control)", async () => {
    mockOff();
    await gatewayRequest("/join/validate", {
      method: "POST",
      auth: "none",
      body: { token: "x" },
    });
    expect(fetchSpy).toHaveBeenCalledTimes(1);
  });
});
