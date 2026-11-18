// frontend/src/hooks/use-network.ts

import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { z } from "zod";
import { toast } from "sonner";
import { supabase } from "@/lib/supabase";
import { gatewayEnabled, gatewayRequest, seg } from "@/lib/api";
import { useAuth } from "@/hooks/use-auth";

/** Runtime contract of a get_network() row (no silent drift). */
const networkRowSchema = z.object({
  member_id: z.string().uuid(),
  full_name: z.string().nullable(),
  email: z.string().nullable(),
  standing_score: z.number(),
  status: z.string(),
  backer_id: z.string().uuid().nullable(),
  depth: z.number().int(),
});

export type NetworkMemberRow = z.infer<typeof networkRowSchema>;

/**
 * The caller's backing network (Phase 2): the backing subtree (caller + two
 * levels of downstream invitees) for partners, the global tree for admins.
 * Server-side scoped via the get_network() SECURITY DEFINER RPC — the
 * database decides visibility, never the client.
 */
export function useNetwork() {
  const { user } = useAuth();

  return useQuery<NetworkMemberRow[]>({
    queryKey: ["network", user?.id],
    enabled: !!user,
    queryFn: async () => {
      let data: unknown;
      if (gatewayEnabled()) {
        data = (await gatewayRequest<{ nodes: unknown }>("/network")).nodes;
      } else {
        const result = await supabase.rpc("get_network");
        if (result.error) {
          throw new Error(`Failed to load network: ${result.error.message}`);
        }
        data = result.data;
      }
      const parsed = z.array(networkRowSchema).safeParse(data ?? []);
      if (!parsed.success) {
        throw new Error("Unexpected network payload. Please try again.");
      }
      return parsed.data;
    },
    staleTime: 1000 * 20,
  });
}

/**
 * Dashboard stats derived from the partner's network rows: direct (L1)
 * invitees at depth 1 and downstream (L2) members at depth 2.
 */
export function useActiveInviteeCounts() {
  const { data: network, isLoading } = useNetwork();
  const rows = network ?? [];

  // The caller is the only depth-0 row in partner scope.
  const dto = rows.filter((n) => n.depth === 1);
  const l2 = rows.filter((n) => n.depth === 2);

  return {
    directCount: dto.length,
    activeInvitees: dto.filter((n) => n.status === "active").length,
    directInviteeNames: dto
      .map((n) => n.full_name || n.email)
      .filter((name): name is string => Boolean(name)),
    downstreamCount: l2.length,
    isLoading,
  };
}

const vouchRpcSchema = z.object({
  success: z.literal(true),
  member_id: z.string().uuid(),
  skill: z.string(),
});

const skillVouchSchema = z.object({
  id: z.string().uuid(),
  skill: z.string(),
  vouched_by_member_id: z.string().uuid(),
  vouched_by_name: z.string().nullable(),
  created_at: z.string(),
});

export type SkillVouchRow = z.infer<typeof skillVouchSchema>;

export function useSkillVouches(memberId: string | undefined) {
  const { user } = useAuth();
  return useQuery<SkillVouchRow[]>({
    queryKey: ["skill-vouches", memberId, user?.id],
    enabled: !!memberId && !!user,
    queryFn: async () => {
      if (!memberId) return [];
      let data: unknown;
      if (gatewayEnabled()) {
        data = (
          await gatewayRequest<{ vouches: unknown }>(
            `/members/${seg(memberId)}/vouches`,
          )
        ).vouches;
      } else {
        const result = await supabase.rpc("get_skill_vouches", {
          p_member_id: memberId,
        });
        if (result.error)
          throw new Error(result.error.message || "Failed to load vouches.");
        data = result.data;
      }
      const parsed = z.array(skillVouchSchema).safeParse(data ?? []);
      if (!parsed.success) throw new Error("Unexpected vouch history.");
      return parsed.data;
    },
    staleTime: 1000 * 15,
  });
}

/**
 * "Vouch for Skill": appends a skill-specific audit row plus the coarse
 * identity signal used by the decay policy.
 */
export function useVouchForSkill() {
  const qc = useQueryClient();

  return useMutation<
    z.infer<typeof vouchRpcSchema>,
    Error,
    { memberId: string; skill: string }
  >({
    mutationFn: async ({ memberId, skill }) => {
      let data: unknown;
      if (gatewayEnabled()) {
        data = await gatewayRequest(`/members/${seg(memberId)}/vouches`, {
          method: "POST",
          body: { skill },
        });
      } else {
        const result = await supabase.rpc("record_skill_vouch", {
          p_member_id: memberId,
          p_skill: skill,
        });
        if (result.error) {
          throw new Error(result.error.message || "Failed to vouch.");
        }
        data = result.data;
      }
      const parsed = vouchRpcSchema.safeParse(data);
      if (!parsed.success) {
        throw new Error("Unexpected vouch response. Contact an administrator.");
      }
      return parsed.data;
    },
    onSuccess: (result) => {
      toast.success("Skill Vouched", {
        description: `${result.skill} vouch recorded. This activity signal contributes to network trust and prevents score decay.`,
      });
      qc.invalidateQueries({ queryKey: ["network"] });
      qc.invalidateQueries({ queryKey: ["identity-signals"] });
      qc.invalidateQueries({ queryKey: ["skill-vouches"] });
    },
    onError: (err: Error) => {
      toast.error("Vouch Failed", {
        description: err.message || "Could not vouch for this peer.",
      });
    },
  });
}
