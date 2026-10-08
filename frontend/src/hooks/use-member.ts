// frontend/src/hooks/use-member.ts

import { useQuery } from "@tanstack/react-query";
import { supabase } from "@/lib/supabase";
import { useAuth } from "@/hooks/use-auth";
import type { Member } from "@/types/database";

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
