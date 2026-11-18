import { useQuery, useMutation, useQueryClient } from "@tanstack/react-query";
import { z } from "zod";
import { toast } from "sonner";
import { ApiClientError, gatewayEnabled, gatewayRequest, seg } from "@/lib/api";
import { supabase } from "@/lib/supabase";
import { loadMyRewardRows } from "@/hooks/use-rewards";
import { useAuth } from "@/hooks/use-auth";
import { useCurrentMember, useIsAdmin } from "@/hooks/use-member";
import type { ValueEvent, ConfirmValueEventRpcResult } from "@/types/database";

/** A value event surfaced via the my_rewards view for the current member. */
export interface MyValueEventRow {
  /** Synthetic unique key: reward_id (from reward_share) */
  reward_id: string;
  value_event_id: string;
  recipient_id: string;
  level: number;
  amount: number;
  event_amount: number;
  currency: string;
  event_status: string;
  actor_id: string;
  event_created_at: string;
  event_reference: string | null;
  event_description: string | null;
  /** Approver slots (my_rewards projection, additive): null = not signed yet.
   *  Lets the UI show the two-stage pending label — "Awaiting first approver"
   *  vs "Awaiting co-signer" — exactly as the co-signing state changes. */
  approver_1_id: string | null | undefined;
  approver_2_id: string | null | undefined;
  incoming: boolean;
}

const myValueEventRowSchema = z.object({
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
  approver_1_id: z.string().uuid().nullable().optional(),
  approver_2_id: z.string().uuid().nullable().optional(),
  incoming: z.boolean(),
});

export interface UseValueEventsOptions {
  page?: number;
  pageSize?: number;
}

/**
 * Hook to retrieve value events visible to the current member via the
 * my_rewards view. This surfaces events where the member is either a reward
 * recipient (Level 1 / Level 2 via backing chain) or the actor — matching
 * the same server-side row filter as the Rewards page.
 *
 * Grouped by value_event_id for the UI so each event card is shown once,
 * with its shares listed underneath.
 */
export function useValueEvents({
  page = 0,
  pageSize = 10,
}: UseValueEventsOptions = {}) {
  const { user } = useAuth();

  return useQuery<{ rows: MyValueEventRow[]; count: number }>({
    queryKey: ["value-events", page, pageSize, user?.id],
    enabled: !!user,
    queryFn: async () => {
      const data = await loadMyRewardRows("value events");
      const parsed = z.array(myValueEventRowSchema).safeParse(data);
      if (!parsed.success) {
        throw new Error("Unexpected value events payload. Please try again.");
      }

      // Deduplicate by value_event_id — keep the Level 1 (incoming) row when
      // both L1 and L2 exist, so we show one card per event.
      const seen = new Map<string, MyValueEventRow>();
      for (const row of parsed.data) {
        const existing = seen.get(row.value_event_id);
        // Prefer the row where the user is the direct recipient (incoming=true, lower level)
        if (!existing || (row.incoming && row.level < (existing.level ?? 99))) {
          seen.set(row.value_event_id, row);
        }
      }
      const deduped = Array.from(seen.values());

      // Client-side pagination on the deduped list
      const from = page * pageSize;
      const paged = deduped.slice(from, from + pageSize);

      return {
        rows: paged,
        count: deduped.length,
      };
    },
    staleTime: 1000 * 15,
  });
}

/**
 * Admin-only system ledger reader. The value_event RLS policy grants an active
 * admin full SELECT; non-admins never enable this query.
 */
export function useAdminSignedOffEvents({
  page = 0,
  pageSize = 10,
}: UseValueEventsOptions = {}) {
  const { user } = useAuth();
  const { data: member } = useCurrentMember();
  const { data: isAdmin } = useIsAdmin();

  return useQuery<{ rows: ValueEvent[]; count: number }>({
    queryKey: ["admin-system-events", page, pageSize, member?.id],
    enabled: !!user && !!member && isAdmin === true,
    queryFn: async () => {
      if (!member) {
        return { rows: [], count: 0 };
      }

      if (gatewayEnabled()) {
        // GET /v1/value-events: the sign-off queue (admins see all).
        const result = await gatewayRequest<{
          value_events: ValueEvent[];
          total: number;
        }>("/value-events", {
          query: { limit: Math.min(pageSize, 200), offset: page * pageSize },
        });
        return { rows: result.value_events, count: result.total };
      }

      const { data, error, count } = await supabase
        .from("value_event")
        .select("*", { count: "exact" })
        .order("created_at", { ascending: false })
        .range(page * pageSize, page * pageSize + pageSize - 1);

      if (error) {
        throw new Error(`Failed to load system events: ${error.message}`);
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

      if (gatewayEnabled()) {
        // No row-level read of value_event on /v1: the detail route carries
        // the event. Invisible (403) and unknown (404) read as "no row",
        // like an RLS-filtered PostgREST select.
        try {
          const detail = await gatewayRequest<{ event: ValueEvent }>(
            `/value-events/${seg(eventId)}`,
          );
          return detail.event;
        } catch (err) {
          if (
            err instanceof ApiClientError &&
            (err.status === 403 || err.status === 404)
          ) {
            return null;
          }
          throw err;
        }
      }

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

/** Runtime contract of get_value_event_detail() output (read-only detail). */
const eventDetailSchema = z.object({
  event: z.object({
    id: z.string().uuid(),
    actor_id: z.string().uuid(),
    amount: z.number(),
    currency: z.string(),
    status: z.string(),
    approver_1_id: z.string().uuid().nullable(),
    approver_2_id: z.string().uuid().nullable(),
    metadata: z.record(z.unknown()),
    created_at: z.string(),
  }),
  actor_name: z.string().nullable(),
  actor_email: z.string().nullable().optional(),
  approver_1_name: z.string().nullable(),
  approver_2_name: z.string().nullable(),
  approvals: z
    .array(
      z.object({
        id: z.string().uuid(),
        approver_id: z.string().uuid(),
        approver_name: z.string().nullable(),
        approval_slot: z.string(),
        approval_type: z.string(),
        created_at: z.string(),
      }),
    )
    .optional(),
  shares: z.array(
    z.object({
      reward_id: z.string().uuid(),
      recipient_id: z.string().uuid(),
      recipient_name: z.string().nullable(),
      level: z.union([z.literal(1), z.literal(2)]),
      amount: z.number(),
    }),
  ),
});

export type EventDetail = z.infer<typeof eventDetailSchema>;

/**
 * RPC-first read-only detail for one value event. Visibility is enforced
 * inside get_value_event_detail(): admins see all events; members must be
 * the actor, a designated approver, or a reward recipient (their L1/L2
 * downstream chain) — the database decides, not the UI.
 */
export function useValueEventDetail(eventId: string | undefined) {
  const { user } = useAuth();

  return useQuery<EventDetail | null>({
    queryKey: ["value-event-detail", eventId, user?.id],
    enabled: !!eventId && !!user,
    retry: false,
    queryFn: async () => {
      if (!eventId) return null;

      let data: unknown;
      if (gatewayEnabled()) {
        data = await gatewayRequest(`/value-events/${seg(eventId)}`);
      } else {
        const result = await supabase.rpc("get_value_event_detail", {
          p_event_id: eventId,
        });
        if (result.error) {
          throw new Error(result.error.message || "Failed to load the event.");
        }
        data = result.data;
      }

      const parsed = eventDetailSchema.safeParse(data);
      if (!parsed.success) {
        throw new Error("Unexpected event detail payload. Please try again.");
      }
      return parsed.data;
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

      let data: unknown;
      if (gatewayEnabled()) {
        data = await gatewayRequest(`/value-events/${seg(id)}/approvals`, {
          method: "POST",
        });
      } else {
        const result = await supabase.rpc("confirm_value_event", {
          event_id: id,
        });
        if (result.error) {
          throw new Error(
            result.error.message || "Failed to confirm value event.",
          );
        }
        data = result.data;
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
      qc.invalidateQueries({ queryKey: ["value-event-detail", eventId] });
      qc.invalidateQueries({ queryKey: ["value-events"] });
      qc.invalidateQueries({ queryKey: ["admin-system-events"] });
      qc.invalidateQueries({ queryKey: ["my-rewards"] });
    },
    onError: (err) => {
      toast.error(err.message || "Could not confirm this event.");
    },
  });
}
