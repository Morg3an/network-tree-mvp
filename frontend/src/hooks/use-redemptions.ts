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
  // Legacy rows carried payout details here; new rows (20261118000000) are {}.
  metadata: z.record(z.string(), z.unknown()).nullable().optional(),
  // Payout snapshot taken at request time; NULL on legacy rows, which an
  // admin can only reject.
  destination_method: z.enum(["mpesa", "bank"]).nullable().optional(),
  destination_hint: z.string().nullable().optional(),
  destination_version: z.number().int().nullable().optional(),
  gross_amount: z.number().nullable().optional(),
  tax_rate: z.number().nullable().optional(),
  tax_withheld: z.number().nullable().optional(),
  net_amount: z.number().nullable().optional(),
  approved_by: z.string().uuid().nullable().optional(),
  approved_at: z.string().nullable().optional(),
  payment_reference: z.string().nullable().optional(),
});

export type RedemptionRow = z.infer<typeof redemptionRowSchema>;

/** The member's CURRENT saved destination, as an admin sees it to pay. */
const adminDestinationSchema = z.object({
  method: z.enum(["mpesa", "bank"]),
  phone: z.string().nullable(),
  bank_name: z.string().nullable(),
  account_number: z.string().nullable(),
  account_name: z.string().nullable(),
  version: z.number().int(),
  changed_at: z.string(),
});

/** GET /v1/admin/redemptions row: the request plus KYC and destination. */
const adminRedemptionRowSchema = redemptionRowSchema.extend({
  member_name: z.string().nullable(),
  legal_name: z.string().nullable(),
  kra_pin: z.string().nullable(),
  kyc_status: z.enum(["pending", "verified", "rejected"]).nullable(),
  destination: adminDestinationSchema.nullable(),
  /** false when the member changed the destination after requesting. */
  destination_current: z.boolean().nullable(),
});

export type AdminRedemptionRow = z.infer<typeof adminRedemptionRowSchema>;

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

  return useQuery<AdminRedemptionRow[]>({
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
        data = await enrichMockAdminRows(data);
      }
      const parsed = z.array(adminRedemptionRowSchema).safeParse(data);
      if (!parsed.success) {
        throw new Error("Unexpected redemptions payload. Please try again.");
      }
      return parsed.data;
    },
    staleTime: 1000 * 15,
  });
}

/**
 * Mock mode: join what GET /v1/admin/redemptions joins in SQL (member name,
 * payout profile, current destination) from the mock tables.
 */
async function enrichMockAdminRows(rows: unknown[]): Promise<unknown[]> {
  const [members, profiles, destinations] = await Promise.all(
    ["member", "member_payout_profile", "payout_destination"].map(
      async (table) => {
        const { data, error } = await supabase.from(table).select("*");
        if (error) throw new Error(`Failed to load ${table}: ${error.message}`);
        return (data ?? []) as Record<string, unknown>[];
      },
    ),
  );
  return rows.map((raw) => {
    const r = raw as Record<string, unknown>;
    const m = members?.find((x) => x["id"] === r["member_id"]);
    const p = profiles?.find((x) => x["member_id"] === r["member_id"]);
    const d = destinations?.find((x) => x["member_id"] === r["member_id"]);
    const meta = (m?.["metadata"] ?? {}) as Record<string, unknown>;
    return {
      ...r,
      member_name: (meta["full_name"] as string | undefined) ?? null,
      legal_name: p?.["legal_name"] ?? null,
      kra_pin: p?.["kra_pin"] ?? null,
      kyc_status: p?.["kyc_status"] ?? null,
      destination: d
        ? {
            method: d["method"],
            phone: d["phone"],
            bank_name: d["bank_name"],
            account_number: d["account_number"],
            account_name: d["account_name"],
            version: d["version"],
            changed_at: d["changed_at"],
          }
        : null,
      destination_current:
        r["destination_version"] == null
          ? null
          : !!d && d["version"] === r["destination_version"],
    };
  });
}

const requestRedemptionRpcSchema = z.object({
  success: z.literal(true),
  request_id: z.string().uuid(),
  request_amount: z.number().optional(),
  points_deducted: z.number(),
  fiat_value: z.number(),
  currency: z.string(),
  status: z.literal("pending"),
  gross_amount: z.number().optional(),
  tax_withheld: z.number().optional(),
  net_amount: z.number().optional(),
  destination_hint: z.string().optional(),
});

/**
 * Request a payout to the member's saved destination (20261118000000). The
 * ledger math (balance gate, conversion, whole-KES rule, caps, freeze, tax
 * snapshot) happens inside request_redemption(); the client never trusts its
 * own balance number. The destination is never sent with the request: the
 * RPC snapshots the saved one (set on Settings).
 */
export function useRequestRedemption() {
  const qc = useQueryClient();

  return useMutation<
    z.infer<typeof requestRedemptionRpcSchema>,
    Error,
    {
      requestAmount: number;
      currencyCode?: string;
    }
  >({
    mutationFn: async ({ requestAmount, currencyCode }) => {
      if (gatewayEnabled()) {
        // One key per logical request (this mutation call): a network retry
        // inside it replays instead of deducting twice.
        const raw = await gatewayRequest("/redemptions", {
          method: "POST",
          headers: { "Idempotency-Key": crypto.randomUUID() },
          body: {
            request_amount: requestAmount,
            ...(currencyCode ? { currency_code: currencyCode } : {}),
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
      const to = result.destination_hint
        ? ` to ${result.destination_hint}`
        : "";
      toast.success("Payout requested", {
        description: `${result.points_deducted.toLocaleString()} reward points → ${(result.net_amount ?? result.fiat_value).toLocaleString()} ${result.currency}${to}, waiting for an administrator.`,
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
  payment_reference: z.string().optional(),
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
      /** M-Pesa / bank transaction code; required for `paid`. */
      paymentReference?: string;
    }
  >({
    mutationFn: async ({ requestId, status, reason, paymentReference }) => {
      const trimmed = reason?.trim();
      const reference = paymentReference?.trim();
      if (gatewayEnabled()) {
        const raw = await gatewayRequest(
          `/redemptions/${seg(requestId)}/decision`,
          {
            method: "POST",
            body: {
              status,
              ...(trimmed ? { reason: trimmed } : {}),
              ...(reference ? { payment_reference: reference } : {}),
            },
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
        p_reason: trimmed || null,
        p_payment_reference: reference || null,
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
      toast.success(
        result.status === "processing"
          ? "Payout approved. Send the money, then mark it paid."
          : result.status === "paid"
            ? `Payout marked paid (${result.payment_reference ?? "reference saved"}).`
            : "Payout request rejected; the points are back in the member's balance.",
      );
      qc.invalidateQueries({ queryKey: ["redemptions"] });
      qc.invalidateQueries({ queryKey: ["payouts"] });
      qc.invalidateQueries({ queryKey: ["my-rewards"] });
    },
    onError: (err: Error) => {
      toast.error(err.message || "Could not update the payout.");
    },
  });
}
