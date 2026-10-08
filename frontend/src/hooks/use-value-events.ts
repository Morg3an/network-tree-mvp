import { useQuery, useMutation, useQueryClient } from "@tanstack/react-query";
import { z } from "zod";
import { toast } from "sonner";
import { supabase } from "@/lib/supabase";
import { useAuth } from "@/hooks/use-auth";
import type { ValueEvent, ConfirmValueEventRpcResult } from "@/types/database";

export interface UseValueEventsOptions {
  page?: number;
  pageSize?: number;
}

/**
 * Hook to retrieve paginated value events visible to the current member.
 */
export function useValueEvents({
  page = 0,
  pageSize = 10,
}: UseValueEventsOptions = {}) {
  const { user } = useAuth();

  return useQuery<{ rows: ValueEvent[]; count: number }>({
    queryKey: ["value-events", page, pageSize, user?.id],
    enabled: !!user,
    queryFn: async () => {
      const from = page * pageSize;
      const to = from + pageSize - 1;

      const { data, error, count } = await supabase
        .from("value_event")
        .select("*", { count: "exact" })
        .order("created_at", { ascending: false })
        .range(from, to);

      if (error) {
        throw new Error(`Failed to load value events: ${error.message}`);
      }

      return {
        rows: (data ?? []) as unknown as ValueEvent[],
        count: count ?? 0,
      };
    },
    staleTime: 1000 * 15,
  });
}

/**
 * Hook to retrieve a single value event by its UUID.
 */
export function useValueEvent(eventId: string | undefined) {
  const { user } = useAuth();

  return useQuery<ValueEvent | null>({
    queryKey: ["value-event", eventId],
    enabled: !!eventId && !!user,
    queryFn: async () => {
      if (!eventId) return null;

      const { data, error } = await supabase
        .from("value_event")
        .select("*")
        .eq("id", eventId)
        .maybeSingle();

      if (error) {
        throw new Error(`Failed to load value event: ${error.message}`);
      }

      return data as unknown as ValueEvent | null;
    },
  });
}

/** Runtime contract for the confirm_value_event RPC result (no silent drift). */
const confirmValueEventRpcSchema = z.object({
  success: z.boolean(),
  message: z.string(),
  event_id: z.string(),
  approved_as: z.enum(["approver_1_id", "approver_2_id"]).optional(),
  approved_by: z.string().optional(),
  already_approved: z.boolean().optional(),
  fully_confirmed: z.boolean().optional(),
  reward_shares_created: z.number().optional(),
});

/**
 * Hook to execute the dual sign-off approval on a pending value event via the database RPC.
 */
export function useConfirmValueEvent(eventId: string | undefined) {
  const qc = useQueryClient();

  return useMutation<ConfirmValueEventRpcResult, Error>({
    mutationFn: async () => {
      const id = eventId;
      if (!id) {
        throw new Error("Missing event ID for confirmation.");
      }

      const { data, error } = await supabase.rpc("confirm_value_event", {
        event_id: id,
      });

      if (error) {
        throw new Error(error.message || "Failed to confirm value event.");
      }

      const parsed = confirmValueEventRpcSchema.safeParse(data);
      if (!parsed.success) {
        throw new Error(
          "Unexpected response while confirming. Contact an administrator.",
        );
      }

      return parsed.data as ConfirmValueEventRpcResult;
    },
    onSuccess: (result) => {
      toast.success(result.message || "Value event confirmed successfully.");
      qc.invalidateQueries({ queryKey: ["value-event", eventId] });
      qc.invalidateQueries({ queryKey: ["value-events"] });
    },
    onError: (err) => {
      toast.error(err.message || "Could not confirm this event.");
    },
  });
}
