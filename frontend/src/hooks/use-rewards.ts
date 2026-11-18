// frontend/src/hooks/use-rewards.ts

import { useQuery } from "@tanstack/react-query";
import { z } from "zod";
import { gatewayEnabled, gatewayRequest } from "@/lib/api";
import { supabase } from "@/lib/supabase";
import { useAuth } from "@/hooks/use-auth";
import { useCurrentMember } from "@/hooks/use-member";

/** Runtime contract of the my_rewards view rows (F1). */
const rewardRowSchema = z.object({
  reward_id: z.string().uuid(),
  value_event_id: z.string().uuid(),
  recipient_id: z.string().uuid(),
  level: z.union([z.literal(1), z.literal(2)]),
  amount: z.number(),
  event_amount: z.number(),
  currency: z.string(),
  event_status: z.string(),
  actor_id: z.string().uuid(),
  event_created_at: z.string(),
  event_reference: z.string().nullable(),
  event_description: z.string().nullable(),
  /** Approver slots (my_rewards projection, additive): null = not signed yet.
   *  Optional so payloads from a pre-projection backend still parse (the UI
   *  then falls back to the single generic pending label). */
  approver_1_id: z.string().uuid().nullable().optional(),
  approver_2_id: z.string().uuid().nullable().optional(),
  incoming: z.boolean(),
  // Phase 2 liquid-standing aggregates (server-computed per member).
  total_accrued: z.number(),
  points_deducted: z.number(),
  liquid_standing: z.number(),
  // Business-day maturity (20261112000000). Optional so a pre-migration
  // backend still parses; absent = treat the share as available.
  share_status: z.string().optional(),
  share_payable_at: z.string().nullable().optional(),
  share_available: z.boolean().optional(),
  maturing_balance: z.number().optional(),
});

export type RewardRow = z.infer<typeof rewardRowSchema>;

/**
 * Every my_rewards row of the caller through GET /v1/rewards (the gateway
 * reads the same view; ≤ 500 rows per page, newest event first).
 */
export async function fetchGatewayRewards(): Promise<unknown[]> {
  const rows: unknown[] = [];
  for (let offset = 0; offset < 100_000; offset += 500) {
    const page = await gatewayRequest<{ rewards: unknown[] }>("/rewards", {
      query: { limit: 500, offset },
    });
    rows.push(...page.rewards);
    if (page.rewards.length < 500) break;
  }
  return rows;
}

/** my_rewards rows from the gateway or Supabase (live or mock). */
export async function loadMyRewardRows(label: string): Promise<unknown[]> {
  if (gatewayEnabled()) return fetchGatewayRewards();
  const { data, error } = await supabase
    .from("my_rewards")
    .select("*")
    .order("event_created_at", { ascending: false });
  if (error) {
    throw new Error(`Failed to load ${label}: ${error.message}`);
  }
  return data ?? [];
}

/**
 * The caller's rewards ledger (F1): received shares (including those still
 * awaiting the second sign-off — the event_status field tells which) and the
 * events they spawned. Rows are filtered server-side by the my_rewards view;
 * "rewards for someone else's event" simply never arrive.
 */
export function useMyRewards() {
  const { user } = useAuth();

  return useQuery<RewardRow[]>({
    queryKey: ["my-rewards", user?.id],
    enabled: !!user,
    queryFn: async () => {
      const data = await loadMyRewardRows("rewards");
      const parsed = z.array(rewardRowSchema).safeParse(data);
      if (!parsed.success) {
        // F2 discipline: malformed contracts fail loudly, never drift into
        // silently broken UI.
        throw new Error("Unexpected rewards payload. Please try again.");
      }
      return parsed.data;
    },
    staleTime: 1000 * 15,
  });
}

/**
 * The member's standing decomposition (F1): seed/account standing plus the
 * accrual rows standing_score already sums — used by /rewards to show where
 * a member's standing comes from without claiming anything unverified.
 */
export function useStandingSummary() {
  const query = useCurrentMember();

  return {
    standing: query.data?.standing_score ?? null,
    status: query.data?.status ?? null,
    isLoading: query.isLoading,
    error: query.error,
  };
}
