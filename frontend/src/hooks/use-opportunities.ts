// frontend/src/hooks/use-opportunities.ts
//
// Opportunity Tracker staging (AGENTS.md §3 / §5.6). Partners submit deal
// leads to the CRM pipeline; the immutable ledger is never touched here —
// value events arise exclusively from the erpnext-webhook once a deal is
// won, then require dual admin sign-off.

import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { z } from "zod";
import { toast } from "sonner";
import { supabase } from "@/lib/supabase";
import { useAuth } from "@/hooks/use-auth";
import {
  crmSubmissionResultSchema,
  gatewayEnabled,
  gatewayRequest,
  submitOpportunity,
  opportunityOptionSchema,
} from "@/lib/api";

/** Runtime contract of an opportunity_tracker row (AGENTS.md §5.6). */
const opportunityRowSchema = z.object({
  id: z.string().uuid(),
  member_id: z.string().uuid(),
  opportunity_type: opportunityOptionSchema,
  title: z.string(),
  estimated_value: z.number().nullable().optional(),
  currency: z.string().nullable().optional(),
  referred_by_contact_ids: z.array(z.string().uuid()).optional(),
  status: z.string(),
  crm_reference: z.string().nullable().optional(),
  // Populated by the webhook reconciliation path on the live migration.
  erpnext_lead_id: z.string().nullable().optional(),
  created_at: z.string(),
});

export type OpportunityRow = z.infer<typeof opportunityRowSchema>;

/**
 * Rows from opportunity_tracker visible to the caller (RLS: members read
 * their own staging rows, admins read all). Used by the Propose Event page's
 * inline pipeline list so partners never need another tab for status.
 */
export function useMyOpportunities() {
  const { user } = useAuth();

  return useQuery<{ rows: OpportunityRow[]; count: number }>({
    queryKey: ["my-opportunities", user?.id],
    enabled: !!user,
    queryFn: async () => {
      if (gatewayEnabled()) {
        // GET /v1/opportunities: own rows only (admins too), max 200.
        const page = await gatewayRequest<{ opportunities: unknown[] }>(
          "/opportunities",
          { query: { limit: 200 } },
        );
        const rows: OpportunityRow[] = [];
        for (const row of page.opportunities) {
          const parsed = opportunityRowSchema.safeParse(row);
          if (parsed.success) rows.push(parsed.data);
        }
        return { rows, count: rows.length };
      }
      const { data, error } = await supabase
        .from("opportunity_tracker")
        .select("*")
        .order("created_at", { ascending: false });

      if (error) {
        throw new Error(`Failed to load opportunities: ${error.message}`);
      }

      const rows: OpportunityRow[] = [];
      for (const row of data ?? []) {
        const parsed = opportunityRowSchema.safeParse(row);
        if (parsed.success) {
          rows.push(parsed.data);
        }
      }
      return { rows, count: rows.length };
    },
    staleTime: 1000 * 15,
  });
}

export interface SubmitOpportunityInput {
  opportunityType: "A" | "B" | "D" | "E";
  opportunityName: string;
  amount: number | null;
  currency: string | null;
  notes: string | null;
  referredBy: string[];
}

export function useSubmitOpportunity(memberId: string | undefined) {
  const qc = useQueryClient();

  return useMutation<
    z.infer<typeof crmSubmissionResultSchema> & CrmShape,
    Error,
    SubmitOpportunityInput
  >({
    mutationFn: async (input) => {
      // 1. Mutable staging row (AGENTS.md §5.6 — the ONLY freely updated
      //    deal table). The live migration may not be applied yet; a missing
      //    table is tolerated so the CRM passthrough (authoritative pipeline
      //    entry) is never blocked by staging infra.
      //    The gateway inserts the row itself (POST /v1/opportunities), so
      //    this step runs only on the Supabase path.
      if (!gatewayEnabled()) {
        try {
          const { error } = await supabase.from("opportunity_tracker").insert({
            member_id: memberId,
            opportunity_type: input.opportunityType,
            title: input.opportunityName.trim(),
            estimated_value: input.amount,
            currency: input.currency,
            notes: input.notes,
            referred_by_contact_ids: input.referredBy,
            status: "Submitted",
          });
          if (error) {
            console.warn(
              "opportunity_tracker staging row skipped:",
              error.message,
            );
          }
        } catch (stagingError) {
          console.warn(
            "opportunity_tracker staging row skipped:",
            stagingError,
          );
        }
      }

      // 2. CRM passthrough: the gateway, else the Edge Function relay.
      const result = await submitOpportunity({
        opportunity_type: input.opportunityType,
        opportunity_name: input.opportunityName,
        amount: input.amount ?? undefined,
        currency: input.currency ?? undefined,
        notes: input.notes ?? undefined,
        referred_by_contact_ids: input.referredBy.length
          ? input.referredBy
          : undefined,
      });
      return {
        ...result,
        crm_reference: result.crmReference,
        pipeline: result.pipeline,
        submitted_at: new Date().toISOString(),
        success: true as const,
      };
    },
    onSuccess: (result) => {
      // Standardized pipeline toast — deliberately NOT framed as a ledger
      // event (prompt directive 1).
      toast.success("Opportunity logged in CRM Pipeline.", {
        description: `Reference: ${result.crmReference ?? "pending sync"}. It becomes a ledger Value Event only after the deal is won in ERPNext and two admins sign off.`,
      });
      qc.invalidateQueries({ queryKey: ["my-opportunities"] });
    },
    onError: (err: Error) => {
      toast.error("Submission failed", {
        description:
          err.message || "Could not reach the CRM pipeline. Try again.",
      });
    },
  });
}

type CrmShape = {
  crm_reference: string | null | undefined;
  pipeline: string;
  submitted_at: string;
  success: true;
};
