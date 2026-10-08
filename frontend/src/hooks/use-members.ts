// frontend/src/hooks/use-members.ts

import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { z } from "zod";
import { toast } from "sonner";
import { supabase } from "@/lib/supabase";
import type { Member } from "@/types/database";

/** Runtime contract for the activate_member RPC result (week-3/4 flow). */
const activateMemberRpcSchema = z.object({
  success: z.literal(true),
  member_id: z.string().uuid(),
  status: z.literal("active"),
  activated_by: z.string().uuid(),
});

export type ActivateMemberRpcResult = z.infer<typeof activateMemberRpcSchema>;

/**
 * Lists member records as an admin. Visibility is enforced server-side:
 * `member_select_admin` returns every record for admins, while
 * `member_select_own` keeps non-admins to their own row — so a caller
 * seeing more than one row here IS an admin.
 */
export function useAdminMembers() {
  return useQuery<Member[]>({
    queryKey: ["admin-members"],
    queryFn: async () => {
      const { data, error } = await supabase
        .from("member")
        .select("*")
        .order("created_at", { ascending: false });

      if (error) {
        throw new Error(`Failed to load members: ${error.message}`);
      }
      return (data ?? []) as unknown as Member[];
    },
    staleTime: 1000 * 15,
  });
}

/**
 * Activates a pending member (admin-only SECURITY DEFINER RPC).
 * The response is zod-validated so a contract change in the RPC
 * surfaces as an explicit error, not a silently broken UI.
 */
export function useActivateMember() {
  const queryClient = useQueryClient();

  return useMutation<ActivateMemberRpcResult, Error, string>({
    mutationFn: async (memberId: string) => {
      const { data, error } = await supabase.rpc("activate_member", {
        p_member_id: memberId,
      });

      if (error) {
        throw new Error(error.message || "Failed to activate the member.");
      }

      const parsed = activateMemberRpcSchema.safeParse(data);
      if (!parsed.success) {
        throw new Error(
          "Unexpected response while activating the member. Contact an administrator.",
        );
      }
      return parsed.data;
    },
    onSuccess: () => {
      toast.success(
        "Member activated — they can now receive and sign off events.",
      );
      queryClient.invalidateQueries({ queryKey: ["admin-members"] });
      queryClient.invalidateQueries({ queryKey: ["invitations"] });
    },
    onError: (err: Error) => {
      toast.error(err.message || "Could not activate the member.");
    },
  });
}
