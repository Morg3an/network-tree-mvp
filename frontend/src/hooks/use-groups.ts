// frontend/src/hooks/use-groups.ts
//
// Practice groups (AGENTS.md §6.7): the group catalogue and the
// caller's own memberships. All writes ride the request_to_join_group /
// decide_group_membership SECURITY DEFINER RPCs — members never write a row
// directly, per the fail-closed RLS setup.

import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { z } from "zod";
import { toast } from "sonner";
import { supabase } from "@/lib/supabase";
import { gatewayEnabled, gatewayRequest, seg } from "@/lib/api";
import { useAuth } from "@/hooks/use-auth";
import { useIsAdmin } from "@/hooks/use-member";

/** Runtime contract of a public.group row. */
export const groupSchema = z.object({
  id: z.string().uuid(),
  name: z.string().min(1),
  description: z.string().nullable(),
  admin_only: z.boolean(),
  min_standing_score: z.number().nonnegative().nullable(),
  created_at: z.string(),
});

export type Group = z.infer<typeof groupSchema>;

export type MembershipStatus = "pending" | "active" | "rejected";

/** Runtime contract of a public.group_membership row. */
export const groupMembershipSchema = z.object({
  id: z.string().uuid(),
  group_id: z.string().uuid(),
  member_id: z.string().uuid(),
  status: z.enum(["pending", "active", "rejected"]),
  created_at: z.string(),
  decided_at: z.string().nullable(),
  decided_by: z.string().uuid().nullable(),
  decided_reason: z.string().nullable(),
});

export type GroupMembershipRow = z.infer<typeof groupMembershipSchema>;

/**
 * The group catalogue. RLS returns the full catalogue to every authenticated
 * member (positive-only visibility applies — access is enforced in the join
 * RPC, not by hiding rows).
 */
export function useGroups() {
  const { user } = useAuth();

  return useQuery<Group[]>({
    queryKey: ["groups", user?.id],
    enabled: !!user,
    queryFn: async () => {
      let data: unknown;
      if (gatewayEnabled()) {
        data = (await gatewayRequest<{ groups: unknown }>("/groups")).groups;
      } else {
        const result = await supabase
          .from("group")
          .select("*")
          .order("created_at", { ascending: true });
        if (result.error) {
          throw new Error(`Failed to load groups: ${result.error.message}`);
        }
        data = result.data;
      }
      const parsed = z.array(groupSchema).safeParse(data ?? []);
      if (!parsed.success) {
        throw new Error("Unexpected groups payload. Please try again.");
      }
      return parsed.data;
    },
    staleTime: 1000 * 30,
  });
}

/**
 * The caller's own memberships (RLS-filtered server-side). On PostgREST
 * admins also get everyone's rows through their policy; GET /v1/groups
 * returns only the caller's own (admins too), so lookups joined locally by
 * member_id stay correct either way.
 */
export function useMyGroupMemberships() {
  const { user } = useAuth();

  return useQuery<GroupMembershipRow[]>({
    queryKey: ["group-memberships", user?.id],
    enabled: !!user,
    queryFn: async () => {
      let data: unknown;
      if (gatewayEnabled()) {
        data = (await gatewayRequest<{ memberships: unknown }>("/groups"))
          .memberships;
      } else {
        const result = await supabase
          .from("group_membership")
          .select("*")
          .order("created_at", { ascending: true });
        if (result.error) {
          throw new Error(
            `Failed to load group memberships: ${result.error.message}`,
          );
        }
        data = result.data;
      }
      const parsed = z.array(groupMembershipSchema).safeParse(data ?? []);
      if (!parsed.success) {
        throw new Error("Unexpected memberships payload. Please try again.");
      }
      return parsed.data;
    },
    staleTime: 1000 * 15,
  });
}

const joinRpcSchema = z.object({
  success: z.literal(true),
  status: z.enum(["pending", "active"]),
});

/**
 * "Request to Join" (Phase 1b): the eligibility checks (active status,
 * net-positive standing, group bar) run inside request_to_join_group().
 */
export function useRequestToJoinGroup() {
  const qc = useQueryClient();

  return useMutation<z.infer<typeof joinRpcSchema>, Error, { groupId: string }>(
    {
      mutationFn: async ({ groupId }) => {
        let data: unknown;
        if (gatewayEnabled()) {
          data = await gatewayRequest(`/groups/${seg(groupId)}/join-requests`, {
            method: "POST",
          });
        } else {
          const result = await supabase.rpc("request_to_join_group", {
            p_group_id: groupId,
          });
          if (result.error) {
            throw new Error(
              result.error.message || "Failed to submit the join request.",
            );
          }
          data = result.data;
        }
        const parsed = joinRpcSchema.safeParse(data);
        if (!parsed.success) {
          throw new Error(
            "Unexpected join response. Contact an administrator.",
          );
        }
        return parsed.data;
      },
      onSuccess: (result) => {
        toast.success(
          result.status === "active"
            ? "Already a member of this group."
            : "Join request submitted — an administrator will review it.",
        );
        qc.invalidateQueries({ queryKey: ["group-memberships"] });
        qc.invalidateQueries({ queryKey: ["pending-group-memberships"] });
      },
      onError: (err: Error) => {
        toast.error("Join request failed", {
          description: err.message || "Could not join this group.",
        });
      },
    },
  );
}

/** Admin view row: a pending join request plus requester + group context. */
const pendingMembershipRowSchema = z.object({
  id: z.string().uuid(),
  group_id: z.string().uuid(),
  group_name: z.string().nullable(),
  member_id: z.string().uuid(),
  requester_name: z.string().nullable(),
  requester_email: z.string().nullable(),
  status: z.enum(["pending"]),
  created_at: z.string(),
});

export type PendingGroupMembershipRow = z.infer<
  typeof pendingMembershipRowSchema
>;

/**
 * Admin queue of pending join requests. The embedding select joins the group
 * catalogue (readable to all) and member names (readable to admins via RLS);
 * the RPC authorization for deciding lives in decide_group_membership.
 */
export function usePendingGroupMemberships() {
  const { user } = useAuth();
  const { data: isAdmin } = useIsAdmin();

  return useQuery<PendingGroupMembershipRow[]>({
    queryKey: ["pending-group-memberships", user?.id],
    // `=== true`: while useIsAdmin loads, `isAdmin` is undefined and
    // TanStack Query treats `enabled: undefined` as enabled (a member's
    // browser then called the admin-only route and got the masked 404).
    enabled: !!user && isAdmin === true,
    queryFn: async () => {
      if (gatewayEnabled()) {
        // GET /v1/admin/group-memberships (oldest first, ≤ 200 per page).
        const rows: unknown[] = [];
        for (let offset = 0; offset < 10_000; offset += 200) {
          const page = await gatewayRequest<{
            memberships: Array<Record<string, unknown>>;
            total: number;
          }>("/admin/group-memberships", {
            query: { status: "pending", limit: 200, offset },
          });
          for (const row of page.memberships) {
            rows.push({
              id: row["id"],
              group_id: row["group_id"],
              group_name: row["group_name"] ?? null,
              member_id: row["member_id"],
              requester_name: row["member_full_name"] ?? null,
              requester_email: row["member_email"] ?? null,
              status: row["status"],
              created_at: row["created_at"],
            });
          }
          if (offset + 200 >= page.total) break;
        }
        const parsed = z.array(pendingMembershipRowSchema).safeParse(rows);
        if (!parsed.success) {
          throw new Error(
            "Unexpected join requests payload. Please try again.",
          );
        }
        return parsed.data;
      }
      const { data, error } = await supabase
        .from("group_membership")
        .select(
          `id, group_id, member_id, status, created_at,
           group:group_id ( name ),
           member:member_id ( metadata->full_name, metadata->email )`,
        )
        .eq("status", "pending")
        .order("created_at", { ascending: true });

      if (error) {
        throw new Error(
          `Failed to load pending join requests: ${error.message}`,
        );
      }

      const rows = (data ?? []).map((row: Record<string, unknown>) => {
        const group = row.group as { name?: string } | null;
        const member = row.member as {
          full_name?: string;
          email?: string;
        } | null;
        return {
          id: String(row.id),
          group_id: String(row.group_id),
          group_name: group?.name ?? null,
          member_id: String(row.member_id),
          requester_name: member?.full_name ?? null,
          requester_email: member?.email ?? null,
          status: "pending" as const,
          created_at: String(row.created_at),
        };
      });

      const parsed = z.array(pendingMembershipRowSchema).safeParse(rows);
      if (!parsed.success) {
        throw new Error("Unexpected join requests payload. Please try again.");
      }
      return parsed.data;
    },
    staleTime: 1000 * 15,
  });
}

const decideRpcSchema = z.object({
  success: z.literal(true),
  membership_id: z.string().uuid(),
  status: z.enum(["active", "rejected"]),
});

/** Admin mutation for approving / rejecting a pending join request. */
export function useDecideGroupMembership() {
  const qc = useQueryClient();

  return useMutation<
    z.infer<typeof decideRpcSchema>,
    Error,
    { membershipId: string; action: "approve" | "reject"; reason?: string }
  >({
    mutationFn: async ({ membershipId, action, reason }) => {
      let data: unknown;
      if (gatewayEnabled()) {
        const trimmed = reason?.trim();
        data = await gatewayRequest(
          `/group-memberships/${seg(membershipId)}/decision`,
          {
            method: "POST",
            body: trimmed ? { action, reason: trimmed } : { action },
          },
        );
      } else {
        const result = await supabase.rpc("decide_group_membership", {
          p_membership_id: membershipId,
          p_action: action,
          p_reason: reason ?? null,
        });
        if (result.error) {
          throw new Error(
            result.error.message || "Failed to update the membership.",
          );
        }
        data = result.data;
      }
      const parsed = decideRpcSchema.safeParse(data);
      if (!parsed.success) {
        throw new Error(
          "Unexpected decision response. Contact an administrator.",
        );
      }
      return parsed.data;
    },
    onSuccess: (result) => {
      toast.success(
        result.status === "active"
          ? "Join request approved."
          : "Join request rejected.",
      );
      qc.invalidateQueries({ queryKey: ["group-memberships"] });
      qc.invalidateQueries({ queryKey: ["pending-group-memberships"] });
    },
    onError: (err: Error) => {
      toast.error(err.message || "Could not update the membership.");
    },
  });
}
