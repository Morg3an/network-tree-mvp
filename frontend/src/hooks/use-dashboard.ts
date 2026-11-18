import { useQuery } from "@tanstack/react-query";
import { z } from "zod";
import { supabase } from "@/lib/supabase";
import { gatewayEnabled, gatewayRequest } from "@/lib/api";
import { useAuth } from "@/hooks/use-auth";

const dashboardSummarySchema = z.object({
  is_admin: z.boolean(),
  personal_pending_forecast: z.number(),
  global_confirmed_standing: z.number().nullable(),
  global_pending_forecast: z.number().nullable(),
});

export type DashboardSummary = z.infer<typeof dashboardSummarySchema>;

/**
 * Server-calculated dashboard projections. Pending figures are forecasts only:
 * they are never reward shares and never included in liquid standing.
 */
export function useDashboardSummary() {
  const { user } = useAuth();

  return useQuery<DashboardSummary>({
    queryKey: ["dashboard-summary", user?.id],
    enabled: !!user,
    queryFn: async () => {
      let data: unknown;
      if (gatewayEnabled()) {
        data = await gatewayRequest("/dashboard");
      } else {
        const result = await supabase.rpc("get_dashboard_summary");
        if (result.error) {
          throw new Error(
            `Failed to load dashboard summary: ${result.error.message}`,
          );
        }
        data = result.data;
      }
      const parsed = dashboardSummarySchema.safeParse(data);
      if (!parsed.success) {
        throw new Error("Unexpected dashboard summary. Please try again.");
      }
      return parsed.data;
    },
    staleTime: 1000 * 15,
  });
}
