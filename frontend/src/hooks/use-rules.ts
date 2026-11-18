// frontend/src/hooks/use-rules.ts

import { useMutation, useQueryClient } from "@tanstack/react-query";
import { z } from "zod";
import { toast } from "sonner";
import { supabase } from "@/lib/supabase";
import { gatewayEnabled, gatewayRequest, seg } from "@/lib/api";
import type { Json } from "@/types/database";

const updateRuleRpcSchema = z.object({
  success: z.literal(true),
  key: z.string(),
  value: z.unknown(),
});

export type RuleKey =
  | "reward_percentages"
  | "currency_default"
  | "score_decay"
  | "cash_redemption"
  | "payout_controls"
  | "payout_tax";

/**
 * Admin-only mutation persisting a new active version of one rule_config key
 * through the update_rule_config() SECURITY DEFINER RPC. Structural
 * validation is enforced server-side; the UI keeps its own light checks.
 */
export function useUpdateRuleConfig() {
  const qc = useQueryClient();

  return useMutation<
    z.infer<typeof updateRuleRpcSchema>,
    Error,
    { key: RuleKey; value: Json }
  >({
    mutationFn: async ({ key, value }) => {
      let data: unknown;
      if (gatewayEnabled()) {
        // PUT /v1/rules/:key; 22023 comes back as 422 with the RPC's message.
        data = await gatewayRequest(`/rules/${seg(key)}`, {
          method: "PUT",
          body: { value },
        });
      } else {
        const result = await supabase.rpc("update_rule_config", {
          p_key: key,
          p_value: value,
        });
        if (result.error) {
          throw new Error(result.error.message || "Failed to save the rule.");
        }
        data = result.data;
      }
      const parsed = updateRuleRpcSchema.safeParse(data);
      if (!parsed.success) {
        throw new Error("Unexpected rule response. Contact an administrator.");
      }
      return parsed.data;
    },
    onSuccess: (result) => {
      toast.success(
        `Rule "${result.key}" updated — now live for the whole network.`,
      );
      qc.invalidateQueries({ queryKey: ["active-rules"] });
    },
    onError: (err: Error) => {
      toast.error(err.message || "Could not save the rule.");
    },
  });
}
