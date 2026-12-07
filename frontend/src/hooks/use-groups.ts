// frontend/src/hooks/use-groups.ts
//
// Groups (AGENTS.md §5.3 "Groups", §6.7): the catalogue, one group, the
// caller's own memberships, the roster, invitations, leads and the admin
// queue. Every write rides a SECURITY DEFINER RPC (request_to_join_group,
// leave_group, decide_group_membership, invite_to_group, set_group_lead,
// create_group, update_group); members never write a row directly. Events:
// use-group-events.ts; chat: use-group-chat.ts. Groups never touch the
// ledger: joining earns no reward points.

import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { z } from "zod";
import { toast } from "sonner";
import { supabase } from "@/lib/supabase";
import { ApiClientError, gatewayEnabled, gatewayRequest, seg } from "@/lib/api";
import { useAuth } from "@/hooks/use-auth";
import { useCurrentMember, useIsAdmin } from "@/hooks/use-member";

/** Runtime contract of a public.group row (+ the gateway's member_count). */
export const groupSchema = z.object({
  id: z.string().uuid(),
  name: z.string().min(1),
  description: z.string().nullable(),
  admin_only: z.boolean(),
  min_standing_score: z.number().nonnegative().nullable(),
  created_at: z.string(),
  archived_at: z.string().nullable(),
  join_policy: z.enum(["open", "request", "invite"]),
  capacity: z.number().int().nullable(),
  visibility: z.enum(["listed", "unlisted"]),
  posting_policy: z.enum(["members", "leads"]),
  conduct_text: z.string().nullable(),
  conduct_version: z.number().int(),
  /** Active members (gateway only; the mock has no count). */
  member_count: z.number().int().optional(),
});

export type Group = z.infer<typeof groupSchema>;

export const membershipStatusSchema = z.enum([
  "pending",
  "invited",
  "active",
  "rejected",
  "left",
  "removed",
]);
export type MembershipStatus = z.infer<typeof membershipStatusSchema>;

/** Runtime contract of a public.group_membership row. */
export const groupMembershipSchema = z.object({
  id: z.string().uuid(),
  group_id: z.string().uuid(),
  member_id: z.string().uuid(),
  status: membershipStatusSchema,
  created_at: z.string(),
  decided_at: z.string().nullable(),
  decided_by: z.string().uuid().nullable(),
  decided_reason: z.string().nullable(),
  role: z.enum(["member", "lead"]),
  conduct_version_accepted: z.number().int().nullable(),
  invited_by: z.string().uuid().nullable(),
});

export type GroupMembershipRow = z.infer<typeof groupMembershipSchema>;

const catalogueSchema = z.object({
  groups: z.array(groupSchema),
  memberships: z.array(groupMembershipSchema),
});
export type GroupCatalogue = z.infer<typeof catalogueSchema>;

function invalidateGroups(qc: ReturnType<typeof useQueryClient>) {
  qc.invalidateQueries({ queryKey: ["groups"] });
  qc.invalidateQueries({ queryKey: ["group"] });
  qc.invalidateQueries({ queryKey: ["group-roster"] });
  qc.invalidateQueries({ queryKey: ["group-messages"] });
  qc.invalidateQueries({ queryKey: ["pending-group-memberships"] });
}

async function rpcOrThrow(
  fn: string,
  args: Record<string, unknown>,
  fallback: string,
): Promise<unknown> {
  const result = await supabase.rpc(fn as never, args as never);
  if (result.error) throw new Error(result.error.message || fallback);
  return result.data;
}

/**
 * The catalogue plus the caller's own memberships (admins too). Archived and
 * unlisted groups are listed only for admins and for members with a
 * membership row (the gateway filters; the mock branch applies the same rule).
 */
export function useGroupCatalogue() {
  const { user } = useAuth();
  const { data: member } = useCurrentMember();
  const { data: isAdmin } = useIsAdmin();
  const gateway = gatewayEnabled();

  return useQuery<GroupCatalogue>({
    queryKey: ["groups", user?.id, gateway ? null : (member?.id ?? null)],
    enabled: !!user && (gateway || !!member),
    queryFn: async () => {
      let data: unknown;
      if (gateway) {
        data = await gatewayRequest<unknown>("/groups");
      } else {
        const [groups, memberships] = await Promise.all([
          supabase
            .from("group")
            .select("*")
            .order("created_at", { ascending: true }),
          supabase
            .from("group_membership")
            .select("*")
            .order("created_at", { ascending: true }),
        ]);
        if (groups.error || memberships.error) {
          throw new Error("Failed to load groups. Please try again.");
        }
        const own = (
          (memberships.data ?? []) as Array<{
            member_id: string;
            group_id: string;
          }>
        ).filter((m) => m.member_id === member?.id);
        const ownGroups = new Set(own.map((m) => m.group_id));
        data = {
          groups: (
            (groups.data ?? []) as Array<{
              id: string;
              archived_at: string | null;
              visibility: string;
            }>
          ).filter(
            (g) =>
              (!g.archived_at && g.visibility === "listed") ||
              isAdmin === true ||
              ownGroups.has(g.id),
          ),
          memberships: own,
        };
      }
      const parsed = catalogueSchema.safeParse(data);
      if (!parsed.success) {
        throw new Error("Unexpected groups payload. Please try again.");
      }
      return parsed.data;
    },
    staleTime: 1000 * 15,
  });
}

const joinRpcSchema = z.object({
  success: z.literal(true),
  status: z.enum(["pending", "active"]),
  already_member: z.boolean().optional(),
  already_requested: z.boolean().optional(),
  accepted_invitation: z.boolean().optional(),
  conduct_version_accepted: z.number().int().optional(),
});

/**
 * Join, request to join, accept an invitation, or accept a changed code of
 * conduct (pass the version the member read). Eligibility, join policy and
 * capacity run inside request_to_join_group().
 */
export function useRequestToJoinGroup() {
  const qc = useQueryClient();

  return useMutation<
    z.infer<typeof joinRpcSchema>,
    Error,
    { groupId: string; conductVersion?: number | null }
  >({
    mutationFn: async ({ groupId, conductVersion }) => {
      const version = conductVersion ?? null;
      const data = gatewayEnabled()
        ? await gatewayRequest(`/groups/${seg(groupId)}/join-requests`, {
            method: "POST",
            body: version == null ? {} : { conduct_version: version },
          })
        : await rpcOrThrow(
            "request_to_join_group",
            { p_group_id: groupId, p_conduct_version: version },
            "Failed to submit the join request.",
          );
      const parsed = joinRpcSchema.safeParse(data);
      if (!parsed.success) {
        throw new Error("Unexpected join response. Contact an administrator.");
      }
      return parsed.data;
    },
    onSuccess: (result) => {
      toast.success(
        result.accepted_invitation
          ? "Invitation accepted. Welcome to the group."
          : result.already_member
            ? result.conduct_version_accepted != null
              ? "Code of conduct accepted."
              : "You are already a member of this group."
            : result.status === "active"
              ? "You joined the group."
              : result.already_requested
                ? "Your request is already waiting for review."
                : "Join request sent. A group lead or an administrator will review it.",
      );
      invalidateGroups(qc);
    },
    onError: (err: Error) => {
      toast.error("Join request failed", {
        description: err.message || "Could not join this group.",
      });
    },
  });
}

const leaveRpcSchema = z.object({
  success: z.literal(true),
  group_id: z.string().uuid(),
  status: z.literal("left"),
  previous_status: z.enum(["pending", "invited", "active"]),
});

/** Withdraw a pending request or leave a group. */
export function useLeaveGroup() {
  const qc = useQueryClient();

  return useMutation<
    z.infer<typeof leaveRpcSchema>,
    Error,
    { groupId: string }
  >({
    mutationFn: async ({ groupId }) => {
      const data = gatewayEnabled()
        ? await gatewayRequest(`/groups/${seg(groupId)}/leave`, {
            method: "POST",
          })
        : await rpcOrThrow(
            "leave_group",
            { p_group_id: groupId },
            "Could not leave the group.",
          );
      const parsed = leaveRpcSchema.safeParse(data);
      if (!parsed.success) {
        throw new Error("Unexpected response. Please try again.");
      }
      return parsed.data;
    },
    onSuccess: (result) => {
      toast.success(
        result.previous_status === "pending"
          ? "Join request withdrawn."
          : result.previous_status === "invited"
            ? "Invitation declined."
            : "You left the group.",
      );
      invalidateGroups(qc);
    },
    onError: (err: Error) => {
      toast.error(err.message || "Could not leave the group.");
    },
  });
}

const rosterSchema = z.object({
  group_id: z.string().uuid(),
  is_lead: z.boolean(),
  /** Admin or lead of this group. */
  can_manage: z.boolean(),
  members: z.array(
    z.object({
      member_id: z.string().uuid(),
      full_name: z.string().nullable(),
      joined_at: z.string(),
      role: z.enum(["member", "lead"]),
      is_self: z.boolean(),
      membership_id: z.string().uuid().optional(),
    }),
  ),
  pending: z.array(
    z.object({
      membership_id: z.string().uuid(),
      member_id: z.string().uuid(),
      full_name: z.string().nullable(),
      requested_at: z.string(),
      is_self: z.boolean(),
    }),
  ),
  invited: z.array(
    z.object({
      membership_id: z.string().uuid(),
      member_id: z.string().uuid(),
      full_name: z.string().nullable(),
      invited_at: z.string(),
    }),
  ),
});
export type GroupRoster = z.infer<typeof rosterSchema>;

/**
 * Active members of one group. Readable by admins and by the group's own
 * active members; `enabled` must say whether the caller is one of them, or
 * the request ends in a 403.
 */
export function useGroupRoster(groupId: string, enabled: boolean) {
  const { user } = useAuth();

  return useQuery<GroupRoster>({
    queryKey: ["group-roster", groupId, user?.id],
    enabled: !!user && enabled,
    queryFn: async () => {
      const data = gatewayEnabled()
        ? await gatewayRequest(`/groups/${seg(groupId)}/members`)
        : await rpcOrThrow(
            "get_group_roster",
            { p_group_id: groupId },
            "Could not load the group's members.",
          );
      const parsed = rosterSchema.safeParse(data);
      if (!parsed.success) {
        throw new Error("Unexpected roster payload. Please try again.");
      }
      return parsed.data;
    },
    staleTime: 1000 * 15,
  });
}

export interface GroupInput {
  name: string;
  description: string | null;
  admin_only: boolean;
  min_standing_score: number | null;
  join_policy: "open" | "request" | "invite";
  capacity: number | null;
  visibility: "listed" | "unlisted";
  posting_policy: "members" | "leads";
  conduct_text: string | null;
}

/** GroupInput → the RPC's named arguments (mock branch). */
function groupRpcArgs(input: GroupInput) {
  return {
    p_name: input.name,
    p_description: input.description,
    p_admin_only: input.admin_only,
    p_min_standing_score: input.min_standing_score,
    p_join_policy: input.join_policy,
    p_capacity: input.capacity,
    p_visibility: input.visibility,
    p_posting_policy: input.posting_policy,
    p_conduct_text: input.conduct_text,
  };
}

const groupWriteSchema = z.object({
  success: z.literal(true),
  group_id: z.string().uuid(),
});

/** Admin: create a group. */
export function useCreateGroup() {
  const qc = useQueryClient();

  return useMutation<z.infer<typeof groupWriteSchema>, Error, GroupInput>({
    mutationFn: async (input) => {
      const data = gatewayEnabled()
        ? await gatewayRequest("/groups", { method: "POST", body: input })
        : await rpcOrThrow(
            "create_group",
            groupRpcArgs(input),
            "Could not create the group.",
          );
      const parsed = groupWriteSchema.safeParse(data);
      if (!parsed.success) {
        throw new Error("Unexpected response. Please try again.");
      }
      return parsed.data;
    },
    onSuccess: () => {
      toast.success("Group created.");
      invalidateGroups(qc);
    },
    onError: (err: Error) => {
      toast.error("Could not create the group", {
        description: err.message,
      });
    },
  });
}

/** Admin: replace a group's settings (whole value, incl. archived). */
export function useUpdateGroup() {
  const qc = useQueryClient();

  return useMutation<
    z.infer<typeof groupWriteSchema>,
    Error,
    GroupInput & { groupId: string; archived: boolean }
  >({
    mutationFn: async ({ groupId, ...value }) => {
      const data = gatewayEnabled()
        ? await gatewayRequest(`/groups/${seg(groupId)}`, {
            method: "PUT",
            body: value,
          })
        : await rpcOrThrow(
            "update_group",
            {
              p_group_id: groupId,
              ...groupRpcArgs(value),
              p_archived: value.archived,
            },
            "Could not save the group.",
          );
      const parsed = groupWriteSchema.safeParse(data);
      if (!parsed.success) {
        throw new Error("Unexpected response. Please try again.");
      }
      return parsed.data;
    },
    onSuccess: () => {
      toast.success("Group saved.");
      invalidateGroups(qc);
    },
    onError: (err: Error) => {
      toast.error("Could not save the group", { description: err.message });
    },
  });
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

/** Admin queue of pending join requests, oldest first. */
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
        const group = row["group"] as { name?: string } | null;
        const member = row["member"] as {
          full_name?: string;
          email?: string;
        } | null;
        return {
          id: String(row["id"]),
          group_id: String(row["group_id"]),
          group_name: group?.name ?? null,
          member_id: String(row["member_id"]),
          requester_name: member?.full_name ?? null,
          requester_email: member?.email ?? null,
          status: "pending" as const,
          created_at: String(row["created_at"]),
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
  status: z.enum(["active", "rejected", "removed"]),
});

/**
 * Approve or reject a pending request (admins and the group's leads), or
 * remove an active member (admins).
 */
export function useDecideGroupMembership() {
  const qc = useQueryClient();

  return useMutation<
    z.infer<typeof decideRpcSchema>,
    Error,
    {
      membershipId: string;
      action: "approve" | "reject" | "remove";
      reason?: string;
    }
  >({
    mutationFn: async ({ membershipId, action, reason }) => {
      const trimmed = reason?.trim() || undefined;
      const data = gatewayEnabled()
        ? await gatewayRequest(
            `/group-memberships/${seg(membershipId)}/decision`,
            {
              method: "POST",
              body: trimmed ? { action, reason: trimmed } : { action },
            },
          )
        : await rpcOrThrow(
            "decide_group_membership",
            {
              p_membership_id: membershipId,
              p_action: action,
              p_reason: trimmed ?? null,
            },
            "Failed to update the membership.",
          );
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
          : result.status === "rejected"
            ? "Join request rejected."
            : "Member removed from the group.",
      );
      invalidateGroups(qc);
    },
    onError: (err: Error) => {
      toast.error(err.message || "Could not update the membership.");
    },
  });
}

const groupDetailSchema = z.object({
  group: groupSchema,
  membership: groupMembershipSchema.nullable(),
});
export type GroupDetail = z.infer<typeof groupDetailSchema>;

/**
 * One group by id (also unlisted groups, by link) and the caller's own row.
 * `null` when the group does not exist or is archived and the caller has no
 * row (the gateway answers 404).
 */
export function useGroup(groupId: string) {
  const { user } = useAuth();
  const { data: member } = useCurrentMember();
  const { data: isAdmin } = useIsAdmin();
  const gateway = gatewayEnabled();

  return useQuery<GroupDetail | null>({
    queryKey: [
      "group",
      groupId,
      user?.id,
      gateway ? null : (member?.id ?? null),
    ],
    enabled: !!user && (gateway || !!member),
    queryFn: async () => {
      let data: unknown;
      if (gateway) {
        try {
          data = await gatewayRequest(`/groups/${seg(groupId)}`);
        } catch (err) {
          if (err instanceof ApiClientError && err.status === 404) return null;
          throw err;
        }
      } else {
        const [groups, memberships] = await Promise.all([
          supabase.from("group").select("*").eq("id", groupId),
          supabase.from("group_membership").select("*").eq("group_id", groupId),
        ]);
        if (groups.error || memberships.error) {
          throw new Error("Failed to load the group. Please try again.");
        }
        const group = (
          (groups.data ?? []) as Array<{ archived_at: string | null }>
        )[0];
        const own =
          ((memberships.data ?? []) as Array<{ member_id: string }>).find(
            (m) => m.member_id === member?.id,
          ) ?? null;
        if (!group || (group.archived_at && isAdmin !== true && !own))
          return null;
        data = { group, membership: own };
      }
      const parsed = groupDetailSchema.safeParse(data);
      if (!parsed.success) {
        throw new Error("Unexpected group payload. Please try again.");
      }
      return parsed.data;
    },
    staleTime: 1000 * 15,
  });
}

const inviteSchema = z.object({
  success: z.literal(true),
  membership_id: z.string().uuid(),
  status: z.enum(["invited", "active"]),
  already_member: z.boolean().optional(),
  already_invited: z.boolean().optional(),
});

/** Admins and the group's leads: invite an active member by e-mail. */
export function useInviteToGroup() {
  const qc = useQueryClient();

  return useMutation<
    z.infer<typeof inviteSchema>,
    Error,
    { groupId: string; email: string }
  >({
    mutationFn: async ({ groupId, email }) => {
      const data = gatewayEnabled()
        ? await gatewayRequest(`/groups/${seg(groupId)}/invitations`, {
            method: "POST",
            body: { email: email.trim() },
          })
        : await rpcOrThrow(
            "invite_to_group",
            { p_group_id: groupId, p_email: email.trim() },
            "Could not send the invitation.",
          );
      const parsed = inviteSchema.safeParse(data);
      if (!parsed.success) {
        throw new Error("Unexpected response. Please try again.");
      }
      return parsed.data;
    },
    onSuccess: (result) => {
      toast.success(
        result.already_member
          ? "That member is already in the group."
          : result.already_invited
            ? "That member already has an invitation."
            : "Invitation sent. The member accepts it on the Groups page.",
      );
      invalidateGroups(qc);
    },
    onError: (err: Error) => {
      toast.error("Could not invite", { description: err.message });
    },
  });
}

const roleSchema = z.object({
  success: z.literal(true),
  membership_id: z.string().uuid(),
  role: z.enum(["member", "lead"]),
});

/** Admin: appoint a group lead or stand one down. */
export function useSetGroupRole() {
  const qc = useQueryClient();

  return useMutation<
    z.infer<typeof roleSchema>,
    Error,
    { membershipId: string; role: "member" | "lead" }
  >({
    mutationFn: async ({ membershipId, role }) => {
      const data = gatewayEnabled()
        ? await gatewayRequest(`/group-memberships/${seg(membershipId)}/role`, {
            method: "POST",
            body: { role },
          })
        : await rpcOrThrow(
            "set_group_lead",
            { p_membership_id: membershipId, p_lead: role === "lead" },
            "Could not change the role.",
          );
      const parsed = roleSchema.safeParse(data);
      if (!parsed.success) {
        throw new Error("Unexpected response. Please try again.");
      }
      return parsed.data;
    },
    onSuccess: (result) => {
      toast.success(
        result.role === "lead" ? "Lead appointed." : "Lead stood down.",
      );
      invalidateGroups(qc);
    },
    onError: (err: Error) => {
      toast.error(err.message || "Could not change the role.");
    },
  });
}
