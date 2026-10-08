// frontend/src/hooks/use-member.ts

import { useQuery } from "@tanstack/react-query";
import { supabase } from "@/lib/supabase";
import { useAuth } from "@/hooks/use-auth";
import type { Member, IdentitySignal } from "@/types/database";

export function useCurrentMember() {
  const { user } = useAuth();

  return useQuery<Member | null>({
    queryKey: ["current-member", user?.id],
    enabled: !!user,
    queryFn: async () => {
      if (!user) return null;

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
 * Lists the caller's identity signals (email_verified,
 * erpnext_contact_mapped, member_activated). Row visibility is enforced
 * by the identity_signal_select_own RLS policy — the database returns
 * only the caller's own signals.
 */
export function useMyIdentitySignals() {
  const { user } = useAuth();

  return useQuery<IdentitySignal[]>({
    queryKey: ["identity-signals", user?.id],
    enabled: !!user,
    queryFn: async () => {
      if (!user) return [];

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
