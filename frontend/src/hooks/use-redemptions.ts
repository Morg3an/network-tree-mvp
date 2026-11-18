// frontend/src/hooks/use-redemptions.ts

import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { z } from "zod";
import { toast } from "sonner";
import { gatewayEnabled, gatewayRequest, seg } from "@/lib/api";
import { supabase } from "@/lib/supabase";
import { useAuth } from "@/hooks/use-auth";
import { useCurrentMember, useIsAdmin } from "@/hooks/use-member";
import { useMyRewards } from "@/hooks/use-rewards";

/**
 * Aggregates derived from the my_rewards view (Phase 2): accrued reward
 * points, unrejected redemption deductions, and liquid standing
 * (= payable shares - pending/processing/paid redemptions). All values are
 * server-computed; the client only renders them.
 */
export function useLiquidStanding() {
  const { user } = useAuth();
  const query = useMyRewards();
  const firstRow = query.data?.[0];

  return {
    isLoading: query.isLoading,
    error: query.error,
    totalAccrued: firstRow?.total_accrued ?? 0,
    pointsDeducted: firstRow?.points_deducted ?? 0,
    liquidStanding: firstRow?.liquid_standing ?? 0,
    enabled: !!user && !!firstRow,
  };
}

/** Runtime contract of a redemption_request row. */
const redemptionRowSchema = z.object({
  id: z.string().uuid(),
  member_id: z.string().uuid(),
  points_deducted: z.number(),
  fiat_value: z.number(),
  currency: z.string(),
  status: z.enum(["pending", "processing", "paid", "rejected"]),
  created_at: z.string(),
  decided_at: z.string().nullable(),
  decided_reason: z.string().nullable(),
  // Payout details (MPESA number / bank details) captured at request time.
  metadata: z.record(z.string(), z.unknown()).nullable().optional(),
});

export type RedemptionRow = z.infer<typeof redemptionRowSchema>;

async function selectRedemptionRows(
  ownOnly: { memberId: string } | null,
): Promise<unknown[]> {
  let query = supabase
    .from("redemption_request")
    .select("*")
    .order("created_at", { ascending: false });
  if (ownOnly) query = query.eq("member_id", ownOnly.memberId);
  const { data, error } = await query;
  if (error) {
    throw new Error(`Failed to load redemptions: ${error.message}`);
  }
  return data ?? [];
}

/** Every page of a gateway list route that answers `{ redemptions }`. */
async function fetchGatewayRedemptions(
  path: string,
  query: Record<string, string | undefined> = {},
): Promise<unknown[]> {
  const rows: unknown[] = [];
  for (let offset = 0; offset < 100_000; offset += 200) {
    const page = await gatewayRequest<{ redemptions: unknown[] }>(path, {
      query: { ...query, limit: 200, offset },
    });
    rows.push(...page.redemptions);
    if (page.redemptions.length < 200) break;
  }
  return rows;
}

/**
 * The caller's OWN redemption requests (the wallet). GET /v1/redemptions is
 * own-only for admins too; on PostgREST the admin policy would return
 * everyone's rows, so that path filters by the caller's member id. Admin
 * views use useAdminRedemptions().
 */
export function useMyRedemptions() {
  const { user } = useAuth();
  const { data: member } = useCurrentMember();

  return useQuery<RedemptionRow[]>({
    queryKey: ["redemptions", "own", user?.id, member?.id],
    enabled: !!user && (gatewayEnabled() || !!member),
    queryFn: async () => {
      let data: unknown[];
      if (gatewayEnabled()) {
        data = await fetchGatewayRedemptions("/redemptions");
      } else {
        if (!member) return [];
        data = await selectRedemptionRows({ memberId: member.id });
      }
      const parsed = z.array(redemptionRowSchema).safeParse(data);
      if (!parsed.success) {
        throw new Error("Unexpected redemptions payload. Please try again.");
      }
      return parsed.data;
    },
    staleTime: 1000 * 15,
  });
}

/**
 * Admin payout queue / explorer: every member's requests.
 * GET /v1/admin/redemptions (non-admins get the unknown-route 404), else
 * PostgREST under the admin policy. `status` narrows on the server.
 */
export function useAdminRedemptions(
  status?: "pending" | "processing" | "paid" | "rejected",
) {
  const { user } = useAuth();
  const { data: isAdmin } = useIsAdmin();

  return useQuery<RedemptionRow[]>({
    queryKey: ["redemptions", "admin", status ?? "all", user?.id],
    enabled: !!user && isAdmin === true,
    queryFn: async () => {
      let data: unknown[];
      if (gatewayEnabled()) {
        data = await fetchGatewayRedemptions("/admin/redemptions", { status });
      } else {
        data = await selectRedemptionRows(null);
        if (status) {
          data = data.filter(
            (row) => (row as { status?: unknown }).status === status,
          );
        }
      }
      const parsed = z.array(redemptionRowSchema).safeParse(data);
      if (!parsed.success) {
        throw new Error("Unexpected redemptions payload. Please try again.");
      }
      return parsed.data;
    },
    staleTime: 1000 * 15,
  });
}

/** The exact payout object the gateway's strict schema accepts. */
function payoutBody(details: PayoutDetails): Record<string, string> {
  if (details.method === "mpesa") {
    return { method: "mpesa", phone: details.phone ?? "" };
  }
  return {
    method: "bank",
    bank_name: details.bank_name ?? "",
    account_number: details.account_number ?? "",
    account_name: details.account_name ?? "",
  };
}

const requestRedemptionRpcSchema = z.object({
  success: z.literal(true),
  request_id: z.string().uuid(),
  request_amount: z.number().optional(),
  points_deducted: z.number(),
  fiat_value: z.number(),
  currency: z.string(),
  status: z.literal("pending"),
});

export type PayoutMethod = "mpesa" | "bank";

export interface PayoutDetails {
  method: PayoutMethod;
  /** MPESA phone number when method is mpesa. */
  phone?: string;
  /** Fields when method is bank. */
  bank_name?: string;
  account_number?: string;
  account_name?: string;
}

/**
 * Request Payout (Phase 2 directive signature): RPC-first — the ledger math
 * (payable-share balance check, redemption deductions, conversion rate,
 * currency) happens inside request_redemption(). The client never trusts its
 * own balance number: the server RAISEs on an overdraw.
 */
export function useRequestRedemption() {
  const qc = useQueryClient();

  return useMutation<
    z.infer<typeof requestRedemptionRpcSchema>,
    Error,
    {
      requestAmount: number;
      currencyCode?: string;
      payoutDetails?: PayoutDetails;
    }
  >({
    mutationFn: async ({ requestAmount, currencyCode, payoutDetails }) => {
      if (gatewayEnabled()) {
        if (!payoutDetails) {
          throw new Error("Add your payout details before requesting.");
        }
        // One key per logical request (this mutation call): a network retry
        // inside it replays instead of deducting twice.
        const raw = await gatewayRequest("/redemptions", {
          method: "POST",
          headers: { "Idempotency-Key": crypto.randomUUID() },
          body: {
            request_amount: requestAmount,
            ...(currencyCode ? { currency_code: currencyCode } : {}),
            payout_details: payoutBody(payoutDetails),
          },
        });
        const parsed = requestRedemptionRpcSchema.safeParse(raw);
        if (!parsed.success) {
          throw new Error(
            "Unexpected payout response. Contact an administrator.",
          );
        }
        return parsed.data;
      }
      const { data, error } = await supabase.rpc("request_redemption", {
        request_amount: requestAmount,
        currency_code: currencyCode ?? null,
        // Payout details ride the payout_details JSONB metadata for the
        // manual off-platform fulfillment. Exactly the collected fields —
        // never a client-derived balance.
        payout_details: (payoutDetails ?? null) as Record<
          string,
          unknown
        > | null,
      });
      if (error) {
        throw new Error(error.message || "Failed to request payout.");
      }
      const parsed = requestRedemptionRpcSchema.safeParse(data);
      if (!parsed.success) {
        throw new Error(
          "Unexpected payout response. Contact an administrator.",
        );
      }
      return parsed.data;
    },
    onSuccess: (result) => {
      toast.success("Redemption Requested", {
        description: `${result.points_deducted.toLocaleString()} pts converted to ${result.fiat_value.toLocaleString()} ${result.currency} (pending admin review).`,
      });
      qc.invalidateQueries({ queryKey: ["redemptions"] });
      qc.invalidateQueries({ queryKey: ["my-rewards"] });
    },
    onError: (err: Error) => {
      toast.error("Redemption Failed", {
        description: err.message || "Could not request payout.",
      });
    },
  });
}

const processRedemptionRpcSchema = z.object({
  success: z.literal(true),
  request_id: z.string().uuid(),
  status: z.string(),
  decided_by: z.string().uuid(),
});

/** Admin mutation for driving a redemption's lifecycle (Phase 2 payouts). */
export function useProcessRedemption() {
  const qc = useQueryClient();

  return useMutation<
    z.infer<typeof processRedemptionRpcSchema>,
    Error,
    {
      requestId: string;
      status: "processing" | "paid" | "rejected";
      reason?: string;
    }
  >({
    mutationFn: async ({ requestId, status, reason }) => {
      if (gatewayEnabled()) {
        const trimmed = reason?.trim();
        const raw = await gatewayRequest(
          `/redemptions/${seg(requestId)}/decision`,
          {
            method: "POST",
            body: trimmed ? { status, reason: trimmed } : { status },
          },
        );
        const parsed = processRedemptionRpcSchema.safeParse(raw);
        if (!parsed.success) {
          throw new Error(
            "Unexpected payout response. Contact an administrator.",
          );
        }
        return parsed.data;
      }
      const { data, error } = await supabase.rpc("process_redemption_request", {
        p_request_id: requestId,
        p_status: status,
        p_reason: reason ?? null,
      });
      if (error) {
        throw new Error(error.message || "Failed to update the payout.");
      }
      const parsed = processRedemptionRpcSchema.safeParse(data);
      if (!parsed.success) {
        throw new Error(
          "Unexpected payout response. Contact an administrator.",
        );
      }
      return parsed.data;
    },
    onSuccess: (result) => {
      toast.success(`Redemption marked ${result.status}.`);
      qc.invalidateQueries({ queryKey: ["redemptions"] });
      qc.invalidateQueries({ queryKey: ["my-rewards"] });
    },
    onError: (err: Error) => {
      toast.error(err.message || "Could not update the payout.");
    },
  });
}
