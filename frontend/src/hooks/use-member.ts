// frontend/src/hooks/use-member.ts

import {
  useQuery,
  useQueryClient,
  type QueryClient,
} from "@tanstack/react-query";
import { supabase } from "@/lib/supabase";
import { gatewayEnabled, gatewayRequest } from "@/lib/api";
import { useAuth } from "@/hooks/use-auth";
import type { Member, IdentitySignal } from "@/types/database";

/** GET /v1/me: the four reads below in one gateway call (AGENTS.md §6.7). */
type GatewayMe = {
  member: Member | null;
  is_admin: boolean;
  identity_signals: IdentitySignal[];
  status_history: StatusHistoryEntry[];
};

/**
 * Shared /v1/me fetch. The four hooks keep their own query keys (and their
 * invalidations); this inner query only dedupes simultaneous mounts.
 */
function fetchGatewayMe(qc: QueryClient, userId: string): Promise<GatewayMe> {
  return qc.fetchQuery({
    queryKey: ["gateway-me", userId],
    queryFn: () => gatewayRequest<GatewayMe>("/me"),
    staleTime: 1000,
  });
}

export type StatusHistoryEntry = {
  id: string;
  member_id: string;
  from_status: string;
  to_status: string;
  reason: string;
  decided_at: string;
};

export function useCurrentMember() {
  const { user } = useAuth();
  const qc = useQueryClient();

  return useQuery<Member | null>({
    queryKey: ["current-member", user?.id],
    enabled: !!user,
    queryFn: async () => {
      if (!user) return null;
      if (gatewayEnabled()) {
        return (await fetchGatewayMe(qc, user.id)).member;
      }

      const { data, error } = await supabase
        .from("member")
        .select("*")
        .eq("auth_id", user.id)
        .maybeSingle();

      if (error) {
        throw new Error(`Failed to load member profile: ${error.message}`);
      }

      return data as Member | null;
    },
    staleTime: 1000 * 30, // 30 seconds
  });
}

/**
 * Admin status as data (S1): asks the is_admin() SECURITY DEFINER RPC,
 * which reads the member_role table. Never derive admin-ness from
 * member.metadata — the `role` key there is dead data since S1.
 */
export function useIsAdmin() {
  const { user } = useAuth();
  const qc = useQueryClient();

  return useQuery<boolean>({
    queryKey: ["is-admin", user?.id],
    enabled: !!user,
    queryFn: async () => {
      if (!user) return false;
      if (gatewayEnabled()) {
        try {
          return (await fetchGatewayMe(qc, user.id)).is_admin === true;
        } catch {
          return false;
        }
      }

      const { data, error } = await supabase.rpc("is_admin");
      if (error) {
        // A denied/errored probe means "not admin" — never surface admin UI.
        return false;
      }
      return data === true;
    },
    staleTime: 1000 * 30,
  });
}

/**
 * The active system rules (F2): currency default + reward percentages,
 * read through the get_active_rules() SECURITY DEFINER RPC (rule_config
 * itself is not client-readable). Read-only snapshot.
 */
export function useActiveRules() {
  return useQuery<Record<string, unknown> | null>({
    queryKey: ["active-rules"],
    queryFn: async () => {
      if (gatewayEnabled()) {
        const { rules } = await gatewayRequest<{
          rules: Record<string, unknown> | null;
        }>("/rules");
        return rules ?? null;
      }
      const { data, error } = await supabase.rpc("get_active_rules");
      if (error) {
        throw new Error(`Failed to load system rules: ${error.message}`);
      }
      return (data ?? null) as Record<string, unknown> | null;
    },
    staleTime: 1000 * 60,
  });
}

/**
 * The caller's member status timeline (E1). RLS returns only the caller's
 * own rows; admins read others' through the admin console instead.
 */
export function useMyStatusHistory() {
  const { user } = useAuth();
  const qc = useQueryClient();

  return useQuery<StatusHistoryEntry[]>({
    queryKey: ["status-history", user?.id],
    enabled: !!user,
    queryFn: async () => {
      if (!user) return [];
      if (gatewayEnabled()) {
        // Own rows only, newest 10 (admins too: PostgREST returned everyone's).
        return (await fetchGatewayMe(qc, user.id)).status_history;
      }

      const { data, error } = await supabase
        .from("status_history")
        .select("*")
        .order("decided_at", { ascending: false })
        .limit(10);

      if (error) {
        throw new Error(`Failed to load status history: ${error.message}`);
      }
      return (data ?? []) as unknown as StatusHistoryEntry[];
    },
    staleTime: 1000 * 30,
  });
}

/**
 * Lists the caller's identity signals (email_verified,
 * erpnext_contact_mapped, member_activated). Row visibility is enforced
 * by the identity_signal_select_own RLS policy — the database returns
 * only the caller's own signals.
 */
export function useMyIdentitySignals() {
  const { user } = useAuth();
  const qc = useQueryClient();

  return useQuery<IdentitySignal[]>({
    queryKey: ["identity-signals", user?.id],
    enabled: !!user,
    queryFn: async () => {
      if (!user) return [];
      if (gatewayEnabled()) {
        return (await fetchGatewayMe(qc, user.id)).identity_signals;
      }

      const { data, error } = await supabase
        .from("identity_signal")
        .select("*");

      if (error) {
        throw new Error(`Failed to load identity signals: ${error.message}`);
      }
      return (data ?? []) as unknown as IdentitySignal[];
    },
    staleTime: 1000 * 30, // 30 seconds
  });
}
