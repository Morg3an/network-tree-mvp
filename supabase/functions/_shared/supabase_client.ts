// supabase/functions/_shared/supabase_client.ts

import { createClient, SupabaseClient } from 'npm:@supabase/supabase-js@2';

/** Hard ceiling on webhook body size (1 MB) — ERPNext payloads are far smaller. */
export const MAX_WEBHOOK_BODY_BYTES = 1_000_000;

/** Sliding-window rate limit: max requests per IP per window (best effort).
 *  Edge Functions may run multiple instances, so treat this as a brake on
 *  brute force, not a hard guarantee — the platform gateway adds its own. */
export const RATE_LIMIT_MAX_REQUESTS = 30;
export const RATE_LIMIT_WINDOW_MS = 60_000;

const rateBuckets = new Map<string, number[]>();

export function isRateLimited(clientKey: string): boolean {
  const now = Date.now();
  const windowStart = now - RATE_LIMIT_WINDOW_MS;
  const hits = (rateBuckets.get(clientKey) ?? []).filter((t) => t > windowStart);
  if (hits.length >= RATE_LIMIT_MAX_REQUESTS) {
    rateBuckets.set(clientKey, hits);
    return true;
  }
  hits.push(now);
  rateBuckets.set(clientKey, hits);
  // Opportunistic cleanup so the map cannot grow without bound.
  if (rateBuckets.size > 10_000) {
    for (const [key, times] of rateBuckets) {
      if (times.every((t) => t <= windowStart)) rateBuckets.delete(key);
    }
  }
  return false;
}

let adminClientInstance: SupabaseClient | null = null;

/**
 * Creates or returns a singleton Supabase client configured with the service role key.
 * This client bypasses Row Level Security and is intended strictly for secure backend operations.
 */
export function getAdminClient(): SupabaseClient {
  if (adminClientInstance) {
    return adminClientInstance;
  }

  const supabaseUrl = Deno.env.get('SUPABASE_URL');
  const serviceRoleKey = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY');

  if (!supabaseUrl || !serviceRoleKey) {
    throw new Error(
      'Missing Supabase configuration: SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY environment variables are required.',
    );
  }

  adminClientInstance = createClient(supabaseUrl, serviceRoleKey, {
    auth: {
      persistSession: false,
      autoRefreshToken: false,
      detectSessionInUrl: false,
    },
  });

  return adminClientInstance;
}
