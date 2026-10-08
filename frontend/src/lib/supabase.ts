// frontend/src/lib/supabase.ts

import { createClient } from "@supabase/supabase-js";
import type { Database } from "@/types/database";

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
  const envUrl = (
    import.meta.env["VITE_SUPABASE_URL"] as string | undefined
  )?.trim();
  const envKey = (
    import.meta.env["VITE_SUPABASE_ANON_KEY"] as string | undefined
  )?.trim();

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

export const supabase = createClient<Database>(
  SUPABASE_URL,
  SUPABASE_ANON_KEY,
  {
    auth: {
      persistSession: isBrowser,
      autoRefreshToken: isBrowser,
      detectSessionInUrl: isBrowser,
      flowType: "pkce",
    },
  },
);
