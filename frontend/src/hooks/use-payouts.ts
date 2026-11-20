// frontend/src/hooks/use-payouts.ts
//
// Payout setup (legal name + KRA PIN, one saved destination), the admin KYC
// queue and the monthly tax report (migration 20261118000000). Every rule
// (format checks, the 72 h freeze that admin verification ends early, maker-checker) is enforced by the RPCs;
// these hooks only carry the data and surface the RPC's messages.

import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { z } from "zod";
import { toast } from "sonner";
import { gatewayEnabled, gatewayRequest, seg } from "@/lib/api";
import { supabase } from "@/lib/supabase";
import { useAuth } from "@/hooks/use-auth";
import { useCurrentMember, useIsAdmin } from "@/hooks/use-member";
import {
  NAIROBI_OFFSET_MS,
  payoutDestinationHint,
  payoutFreezeEndsAt,
} from "@/lib/payout-format";

const kycStatus = z.enum(["pending", "verified", "rejected"]);
const method = z.enum(["mpesa", "bank"]);

const payoutSetupSchema = z.object({
  profile: z
    .object({
      legal_name: z.string(),
      kra_pin: z.string(),
      kyc_status: kycStatus,
      kyc_decided_at: z.string().nullable(),
      kyc_note: z.string().nullable(),
      updated_at: z.string(),
    })
    .nullable(),
  destination: z
    .object({
      method,
      phone: z.string().nullable(),
      bank_name: z.string().nullable(),
      account_number: z.string().nullable(),
      account_name: z.string().nullable(),
      destination_hint: z.string(),
      version: z.number().int(),
      changed_at: z.string(),
      payouts_available_at: z.string(),
    })
    .nullable(),
  controls: z
    .object({
      paused: z.boolean(),
      max_per_payout: z.number(),
      max_per_member_day: z.number(),
      destination_freeze_hours: z.number(),
    })
    .nullable(),
  tax: z
    .object({ withholding_rate: z.number(), threshold: z.number() })
    .nullable(),
});

export type PayoutSetup = z.infer<typeof payoutSetupSchema>;

async function mockTable(table: string): Promise<Record<string, unknown>[]> {
  const { data, error } = await supabase.from(table).select("*");
  if (error) throw new Error(`Failed to load ${table}: ${error.message}`);
  return (data ?? []) as Record<string, unknown>[];
}

/** Mock mode: compose what GET /v1/payout-profile composes in SQL. */
async function mockPayoutSetup(memberId: string): Promise<unknown> {
  const [profiles, destinations, rulesResult] = await Promise.all([
    mockTable("member_payout_profile"),
    mockTable("payout_destination"),
    supabase.rpc("get_active_rules"),
  ]);
  const rules = (rulesResult.data ?? {}) as Record<string, unknown>;
  const controls = rules["payout_controls"] as
    Record<string, unknown> | undefined;
  const tax = rules["payout_tax"] as Record<string, unknown> | undefined;
  const p = profiles.find((x) => x["member_id"] === memberId);
  const d = destinations.find((x) => x["member_id"] === memberId);
  const freezeHours = Number(controls?.["destination_freeze_hours"] ?? 72);
  return {
    profile: p
      ? {
          legal_name: p["legal_name"],
          kra_pin: p["kra_pin"],
          kyc_status: p["kyc_status"],
          kyc_decided_at: p["kyc_decided_at"],
          kyc_note: p["kyc_note"],
          updated_at: p["updated_at"],
        }
      : null,
    destination: d
      ? {
          method: d["method"],
          phone: d["phone"],
          bank_name: d["bank_name"],
          account_number: d["account_number"],
          account_name: d["account_name"],
          destination_hint: payoutDestinationHint(
            d["method"] as "mpesa" | "bank",
            d["phone"] as string | null,
            d["bank_name"] as string | null,
            d["account_number"] as string | null,
          ),
          version: d["version"],
          changed_at: d["changed_at"],
          payouts_available_at: payoutFreezeEndsAt(
            d["changed_at"] as string,
            freezeHours,
            p?.["kyc_status"] as string | undefined,
            p?.["kyc_decided_at"] as string | null | undefined,
          ).toISOString(),
        }
      : null,
    controls: controls
      ? {
          paused: controls["paused"],
          max_per_payout: controls["max_per_payout"],
          max_per_member_day: controls["max_per_member_day"],
          destination_freeze_hours: controls["destination_freeze_hours"],
        }
      : null,
    tax: tax
      ? {
          withholding_rate: tax["withholding_rate"],
          threshold: tax["threshold"],
        }
      : null,
  };
}

/** The caller's payout profile, saved destination and the payout rules. */
export function usePayoutSetup() {
  const { user } = useAuth();
  const { data: member } = useCurrentMember();

  return useQuery<PayoutSetup>({
    queryKey: ["payouts", "setup", user?.id, member?.id],
    enabled: !!user && (gatewayEnabled() || !!member),
    queryFn: async () => {
      const raw = gatewayEnabled()
        ? await gatewayRequest("/payout-profile")
        : await mockPayoutSetup(member?.id ?? "");
      const parsed = payoutSetupSchema.safeParse(raw);
      if (!parsed.success) {
        throw new Error(
          "Unexpected payout settings payload. Please try again.",
        );
      }
      return parsed.data;
    },
    staleTime: 1000 * 15,
  });
}

async function callMockRpc(
  name: string,
  args: Record<string, unknown>,
  fallback: string,
): Promise<unknown> {
  // The live client is auth-only; this path runs only in mock mode, where
  // the mock client accepts any RPC name with a plain argument object.
  const rpc = supabase.rpc as unknown as (
    fn: string,
    params: Record<string, unknown>,
  ) => Promise<{ data: unknown; error: { message?: string } | null }>;
  const { data, error } = await rpc(name, args);
  if (error) throw new Error(error.message || fallback);
  return data;
}

const profileResultSchema = z.object({
  status: z.enum(["saved", "unchanged"]),
  kyc_status: kycStatus,
});

export function useSavePayoutProfile() {
  const qc = useQueryClient();
  return useMutation<
    z.infer<typeof profileResultSchema>,
    Error,
    { legalName: string; kraPin: string }
  >({
    mutationFn: async ({ legalName, kraPin }) => {
      const raw = gatewayEnabled()
        ? await gatewayRequest("/payout-profile", {
            method: "PUT",
            body: { legal_name: legalName.trim(), kra_pin: kraPin.trim() },
          })
        : await callMockRpc(
            "set_payout_profile",
            { p_legal_name: legalName, p_kra_pin: kraPin },
            "Failed to save your payout profile.",
          );
      const parsed = profileResultSchema.safeParse(raw);
      if (!parsed.success) {
        throw new Error("Unexpected response. Contact an administrator.");
      }
      return parsed.data;
    },
    onSuccess: (result) => {
      toast.success(
        result.status === "unchanged"
          ? "Nothing changed."
          : "Saved. An administrator will verify your name and KRA PIN.",
      );
      qc.invalidateQueries({ queryKey: ["payouts"] });
    },
    onError: (err) => {
      toast.error(err.message || "Could not save your payout profile.");
    },
  });
}

const destinationResultSchema = z.object({
  status: z.enum(["saved", "unchanged"]),
  method,
  destination_hint: z.string(),
  version: z.number().int(),
  changed_at: z.string(),
  payouts_available_at: z.string(),
  open_requests_affected: z.number().int(),
});

export type DestinationInput =
  | { method: "mpesa"; phone: string }
  | {
      method: "bank";
      bankName: string;
      accountNumber: string;
      accountName: string;
    };

export function useSavePayoutDestination() {
  const qc = useQueryClient();
  return useMutation<
    z.infer<typeof destinationResultSchema>,
    Error,
    DestinationInput
  >({
    mutationFn: async (input) => {
      let raw: unknown;
      if (gatewayEnabled()) {
        // Exactly the fields the gateway's strict schema accepts.
        raw = await gatewayRequest("/payout-destination", {
          method: "PUT",
          body:
            input.method === "mpesa"
              ? { method: "mpesa", phone: input.phone.trim() }
              : {
                  method: "bank",
                  bank_name: input.bankName.trim(),
                  account_number: input.accountNumber.trim(),
                  account_name: input.accountName.trim(),
                },
        });
      } else {
        raw = await callMockRpc(
          "set_payout_destination",
          input.method === "mpesa"
            ? { p_method: "mpesa", p_phone: input.phone }
            : {
                p_method: "bank",
                p_bank_name: input.bankName,
                p_account_number: input.accountNumber,
                p_account_name: input.accountName,
              },
          "Failed to save your payout destination.",
        );
      }
      const parsed = destinationResultSchema.safeParse(raw);
      if (!parsed.success) {
        throw new Error("Unexpected response. Contact an administrator.");
      }
      return parsed.data;
    },
    onSuccess: (result) => {
      if (result.status === "unchanged") {
        toast.success("Nothing changed.");
      } else {
        const affected =
          result.open_requests_affected > 0
            ? ` ${result.open_requests_affected} open request(s) used the old destination and can no longer be approved; an administrator will reject them and you can request again.`
            : "";
        toast.success(`Payout destination saved: ${result.destination_hint}`, {
          description: `For your security, payouts resume ${new Date(result.payouts_available_at).toLocaleString()}. We sent you an e-mail about this change.${affected}`,
        });
      }
      qc.invalidateQueries({ queryKey: ["payouts"] });
      qc.invalidateQueries({ queryKey: ["redemptions"] });
    },
    onError: (err) => {
      toast.error(err.message || "Could not save your payout destination.");
    },
  });
}

/* -------------------------------------------------------------------------- */
/* Admin: KYC queue                                                            */
/* -------------------------------------------------------------------------- */

const adminProfileSchema = z.object({
  member_id: z.string().uuid(),
  member_name: z.string().nullable(),
  member_email: z.string().nullable(),
  legal_name: z.string(),
  kra_pin: z.string(),
  kyc_status: kycStatus,
  kyc_decided_by: z.string().uuid().nullable(),
  kyc_decided_at: z.string().nullable(),
  kyc_note: z.string().nullable(),
  updated_at: z.string(),
  /** Other members whose profile carries the same KRA PIN. */
  pin_shared_with: z.number().int(),
});

export type AdminPayoutProfile = z.infer<typeof adminProfileSchema>;

export function useAdminPayoutProfiles(
  status: "pending" | "verified" | "rejected" = "pending",
) {
  const { user } = useAuth();
  const { data: isAdmin } = useIsAdmin();

  return useQuery<AdminPayoutProfile[]>({
    queryKey: ["payouts", "admin-profiles", status, user?.id],
    enabled: !!user && isAdmin === true,
    queryFn: async () => {
      let rows: unknown[] = [];
      if (gatewayEnabled()) {
        for (let offset = 0; offset < 100_000; offset += 200) {
          const page = await gatewayRequest<{
            profiles: unknown[];
            total: number;
          }>("/admin/payout-profiles", {
            query: { status, limit: 200, offset },
          });
          rows.push(...page.profiles);
          if (offset + 200 >= page.total) break;
        }
      } else {
        const [profiles, members] = await Promise.all([
          mockTable("member_payout_profile"),
          mockTable("member"),
        ]);
        rows = profiles
          .filter((p) => p["kyc_status"] === status)
          .sort((a, b) =>
            String(a["updated_at"]).localeCompare(String(b["updated_at"])),
          )
          .map((p) => {
            const m = members.find((x) => x["id"] === p["member_id"]);
            const meta = (m?.["metadata"] ?? {}) as Record<string, unknown>;
            return {
              ...p,
              member_name: (meta["full_name"] as string | undefined) ?? null,
              member_email: (meta["email"] as string | undefined) ?? null,
              pin_shared_with: profiles.filter(
                (o) =>
                  o["kra_pin"] === p["kra_pin"] &&
                  o["member_id"] !== p["member_id"],
              ).length,
            };
          });
      }
      const parsed = z.array(adminProfileSchema).safeParse(rows);
      if (!parsed.success) {
        throw new Error(
          "Unexpected payout profiles payload. Please try again.",
        );
      }
      return parsed.data;
    },
    staleTime: 1000 * 15,
  });
}

const verificationResultSchema = z.object({
  success: z.literal(true),
  member_id: z.string().uuid(),
  kyc_status: z.enum(["verified", "rejected"]),
  decided_by: z.string().uuid(),
});

export function useVerifyPayoutProfile() {
  const qc = useQueryClient();
  return useMutation<
    z.infer<typeof verificationResultSchema>,
    Error,
    { memberId: string; decision: "verified" | "rejected"; note?: string }
  >({
    mutationFn: async ({ memberId, decision, note }) => {
      const trimmed = note?.trim();
      const raw = gatewayEnabled()
        ? await gatewayRequest(
            `/payout-profiles/${seg(memberId)}/verification`,
            {
              method: "POST",
              body: { decision, ...(trimmed ? { note: trimmed } : {}) },
            },
          )
        : await callMockRpc(
            "verify_payout_profile",
            {
              p_member_id: memberId,
              p_decision: decision,
              p_note: trimmed || null,
            },
            "Failed to record the decision.",
          );
      const parsed = verificationResultSchema.safeParse(raw);
      if (!parsed.success) {
        throw new Error("Unexpected response. Contact an administrator.");
      }
      return parsed.data;
    },
    onSuccess: (result) => {
      toast.success(
        result.kyc_status === "verified"
          ? "Legal name and KRA PIN verified."
          : "Payout profile rejected; the member must correct it.",
      );
      qc.invalidateQueries({ queryKey: ["payouts"] });
      qc.invalidateQueries({ queryKey: ["redemptions"] });
    },
    onError: (err) => {
      toast.error(err.message || "Could not record the decision.");
    },
  });
}

/* -------------------------------------------------------------------------- */
/* Admin: monthly tax report                                                   */
/* -------------------------------------------------------------------------- */

const taxRecordSchema = z.object({
  request_id: z.string().uuid(),
  member_id: z.string().uuid(),
  legal_name: z.string(),
  kra_pin: z.string(),
  currency: z.string(),
  gross_amount: z.number(),
  tax_rate: z.number(),
  tax_withheld: z.number(),
  net_amount: z.number(),
  destination_method: method,
  destination_hint: z.string(),
  payment_reference: z.string(),
  approved_by: z.string().uuid(),
  paid_by: z.string().uuid(),
  paid_at: z.string(),
});

const taxReportSchema = z.object({
  month: z.string(),
  time_zone: z.literal("Africa/Nairobi"),
  records: z.array(taxRecordSchema),
  totals: z.array(
    z.object({
      currency: z.string(),
      count: z.number().int(),
      gross_amount: z.number(),
      tax_withheld: z.number(),
      net_amount: z.number(),
    }),
  ),
});

export type TaxReport = z.infer<typeof taxReportSchema>;

/** Mock mode: the same month window (East Africa Time) and per-currency totals. */
async function mockTaxReport(month: string): Promise<unknown> {
  const [y, m] = month.split("-").map(Number) as [number, number];
  const lo = Date.UTC(y, m - 1, 1) - NAIROBI_OFFSET_MS;
  const hi = Date.UTC(y, m, 1) - NAIROBI_OFFSET_MS;
  const records = (await mockTable("payout_tax_record"))
    .filter((r) => {
      const t = new Date(r["paid_at"] as string).getTime();
      return t >= lo && t < hi;
    })
    .sort((a, b) => String(a["paid_at"]).localeCompare(String(b["paid_at"])));
  const totals = new Map<
    string,
    {
      currency: string;
      count: number;
      gross_amount: number;
      tax_withheld: number;
      net_amount: number;
    }
  >();
  for (const r of records) {
    const c = String(r["currency"]);
    const t = totals.get(c) ?? {
      currency: c,
      count: 0,
      gross_amount: 0,
      tax_withheld: 0,
      net_amount: 0,
    };
    t.count += 1;
    t.gross_amount += Number(r["gross_amount"]);
    t.tax_withheld += Number(r["tax_withheld"]);
    t.net_amount += Number(r["net_amount"]);
    totals.set(c, t);
  }
  return {
    month,
    time_zone: "Africa/Nairobi",
    records,
    totals: [...totals.values()].sort((a, b) =>
      a.currency.localeCompare(b.currency),
    ),
  };
}

export function useTaxReport(month: string) {
  const { user } = useAuth();
  const { data: isAdmin } = useIsAdmin();
  const valid = /^20[0-9]{2}-(0[1-9]|1[0-2])$/.test(month);

  return useQuery<TaxReport>({
    queryKey: ["payouts", "tax-report", month, user?.id],
    enabled: !!user && isAdmin === true && valid,
    queryFn: async () => {
      const raw = gatewayEnabled()
        ? await gatewayRequest("/admin/payouts/tax-report", {
            query: { month },
          })
        : await mockTaxReport(month);
      const parsed = taxReportSchema.safeParse(raw);
      if (!parsed.success) {
        throw new Error("Unexpected tax report payload. Please try again.");
      }
      return parsed.data;
    },
    staleTime: 1000 * 30,
  });
}
