// frontend/src/lib/supabase.ts

import { createClient } from "@supabase/supabase-js";
import type { Database } from "@/types/database";
import { DEV_TOOLS_ENABLED } from "./dev-tools";
import { mockSupabase } from "./mock-supabase-client";

// Standard Supabase local development defaults
const LOCAL_SUPABASE_URL = "http://127.0.0.1:54321";
const LOCAL_SUPABASE_ANON_KEY =
  "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJpc3MiOiJzdXBhYmFzZS1kZW1vIiwicm9sZSI6ImFub24iLCJleHAiOjE5ODM4MTI5OTZ9.CRXP1A7WOeoJeXxjNni43kdQwgnWNReilDMblYTn_I0";

/**
 * Dynamically resolves the Supabase Gateway URL and Anonymous Key.
 * Prioritizes environment variables (VITE_SUPABASE_URL, VITE_SUPABASE_ANON_KEY),
 * falling back gracefully to local Docker dev defaults when running in development.
 */
function resolveSupabaseConfig() {
  const envUrl = import.meta.env.VITE_SUPABASE_URL?.trim();
  const envKey = import.meta.env.VITE_SUPABASE_ANON_KEY?.trim();

  if (envUrl && envKey) {
    return {
      url: envUrl,
      anonKey: envKey,
      isLocal: envUrl.includes("127.0.0.1") || envUrl.includes("localhost"),
    };
  }

  // Development fallback
  if (import.meta.env.DEV) {
    return {
      url: envUrl || LOCAL_SUPABASE_URL,
      anonKey: envKey || LOCAL_SUPABASE_ANON_KEY,
      isLocal: true,
    };
  }

  // Production without configured env vars
  console.error(
    "CRITICAL: Supabase environment variables VITE_SUPABASE_URL or VITE_SUPABASE_ANON_KEY are missing!",
  );

  return {
    url: envUrl || "",
    anonKey: envKey || "",
    isLocal: false,
  };
}

export const {
  url: SUPABASE_URL,
  anonKey: SUPABASE_ANON_KEY,
  isLocal: isLocalSupabase,
} = resolveSupabaseConfig();

const isBrowser = typeof window !== "undefined";

/**
 * Mock mode exists only where the dev tooling exists (Phase 6, owner decision
 * 2026-11-13): the Vite dev server and builds made with
 * VITE_USE_MOCK_DATA=true. DEV_TOOLS_ENABLED is a build-time constant, so in a
 * live build this function folds to `false`, `localStorage.use_mock_data` is
 * never read, and the mock engine is dropped from the bundle.
 */
export function checkIsMockMode(): boolean {
  if (!DEV_TOOLS_ENABLED) return false;
  if (typeof window === "undefined") {
    return import.meta.env.VITE_USE_MOCK_DATA === "true";
  }
  const stored = localStorage.getItem("use_mock_data");
  if (stored !== null) {
    return stored === "true";
  }
  return import.meta.env.VITE_USE_MOCK_DATA === "true";
}

export const isMockMode = checkIsMockMode();

type RealClient = ReturnType<typeof createClient<Database>>;

/** Thrown when anything tries to reach Supabase while mock mode is on. */
export const MOCK_MODE_BLOCKED_MESSAGE =
  "Mock mode is on: requests to Supabase are blocked.";

/** Thrown when code asks the real client for anything but GoTrue (Phase 6). */
export const AUTH_ONLY_MESSAGE =
  "Supabase is used for sign-in only; data goes through the API gateway (/v1).";

/** GoTrue base of the configured project, e.g. http://127.0.0.1:54321/auth/v1/ */
export function supabaseAuthPrefix(): string {
  return `${SUPABASE_URL.replace(/\/+$/, "")}/auth/v1/`;
}

function requestUrl(input: Parameters<typeof fetch>[0]): string {
  if (typeof input === "string") return input;
  if (input instanceof URL) return input.href;
  return input.url;
}

/**
 * Transport fence for the real client (fail closed). Every request it makes
 * (GoTrue incl. token refresh, and anything else supabase-js might try) goes
 * through this fetch:
 *   - mock mode on → rejected before any network access, so a real client
 *     created earlier in the page's life cannot refresh a token or read data;
 *   - otherwise only GoTrue (`<SUPABASE_URL>/auth/v1/…`) is allowed. PostgREST,
 *     Edge Functions, Storage and Realtime are refused: since Phase 6 every data
 *     call goes through the gateway (lib/api.ts).
 */
export const guardedFetch: typeof fetch = (input, init) => {
  if (checkIsMockMode()) {
    return Promise.reject(new TypeError(MOCK_MODE_BLOCKED_MESSAGE));
  }
  if (!requestUrl(input).startsWith(supabaseAuthPrefix())) {
    return Promise.reject(new TypeError(AUTH_ONLY_MESSAGE));
  }
  return fetch(input, init);
};

let realClient: RealClient | undefined;

/**
 * The real Supabase client, created on first use. Mock mode never uses it,
 * so a mock-mode page starts no GoTrue session recovery, refresh timer or
 * PKCE code exchange.
 */
export function getRealSupabase(): RealClient {
  realClient ??= createClient<Database>(SUPABASE_URL, SUPABASE_ANON_KEY, {
    auth: {
      persistSession: isBrowser,
      autoRefreshToken: isBrowser,
      detectSessionInUrl: isBrowser,
      flowType: "pkce",
    },
    global: { fetch: guardedFetch },
  });
  return realClient;
}

export function getActiveSupabase(): RealClient {
  return DEV_TOOLS_ENABLED && checkIsMockMode()
    ? (mockSupabase as unknown as RealClient)
    : getRealSupabase();
}

/**
 * The app's Supabase handle. Mock mode (dev tooling only): the mock client,
 * which answers `from`/`rpc`/`functions` in memory. Live: the real client's
 * `auth` only; any other member throws AUTH_ONLY_MESSAGE.
 */
export const supabase = new Proxy(
  {} as ReturnType<typeof createClient<Database>>,
  {
    get(_target, prop) {
      const mock = DEV_TOOLS_ENABLED && checkIsMockMode();
      if (!mock && typeof prop === "string" && prop !== "auth") {
        throw new Error(AUTH_ONLY_MESSAGE);
      }
      const active = getActiveSupabase() as unknown as Record<string, unknown>;
      const val = active[prop as string];
      if (typeof val === "function") {
        return (val as (...args: unknown[]) => unknown).bind(active);
      }
      return val;
    },
  },
);
