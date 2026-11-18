// frontend/src/hooks/use-members.ts

import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { z } from "zod";
import { toast } from "sonner";
import { supabase } from "@/lib/supabase";
import { gatewayEnabled, gatewayRequest, seg } from "@/lib/api";
import type { Member } from "@/types/database";

/** GET /v1/members page (admin only; non-admins get the unknown-route 404). */
type MemberDirectoryPage = {
  members: Member[];
  open_sanctions: unknown[];
  limit: number;
  offset: number;
};

const DIRECTORY_PAGE = 200;
const DIRECTORY_MAX_PAGES = 50;

/** Every member row (pages of 200) plus the open sanctions, via the gateway. */
async function fetchMemberDirectory(): Promise<{
  members: Member[];
  openSanctions: unknown[];
}> {
  const members: Member[] = [];
  let openSanctions: unknown[] = [];
  for (let page = 0; page < DIRECTORY_MAX_PAGES; page += 1) {
    const result = await gatewayRequest<MemberDirectoryPage>("/members", {
      query: { limit: DIRECTORY_PAGE, offset: page * DIRECTORY_PAGE },
    });
    members.push(...result.members);
    if (page === 0) openSanctions = result.open_sanctions;
    if (result.members.length < DIRECTORY_PAGE) break;
  }
  return { members, openSanctions };
}

/** Runtime contract of the open_sanctions() queue reader (E1). */
const openSanctionsSchema = z.object({
  sanction_id: z.string().uuid(),
  member_id: z.string().uuid(),
  state: z.literal("raised"),
  reason: z.string().min(1),
  raised_by: z.string().uuid(),
  raised_at: z.string(),
});

export type OpenSanction = {
  sanction_id: string;
  member_id: string;
  state: "raised";
  reason: string;
  raised_by: string;
  raised_at: string;
};

/**
 * Open sanctions queue (E1, admin console). The RPC is SECURITY DEFINER and
 * returns zero rows for non-admins — an empty result here means "no open
 * sanctions or not an admin", never a leak.
 */
export function useOpenSanctions() {
  return useQuery<OpenSanction[]>({
    queryKey: ["open-sanctions"],
    queryFn: async () => {
      let arr: unknown[];
      if (gatewayEnabled()) {
        // Only the first page: open sanctions ride along on every page.
        const page = await gatewayRequest<MemberDirectoryPage>("/members", {
          query: { limit: 1 },
        });
        arr = page.open_sanctions;
      } else {
        const { data, error } = await supabase.rpc("open_sanctions");
        if (error) {
          throw new Error(`Failed to load open sanctions: ${error.message}`);
        }
        arr = (data ?? []) as unknown[];
      }
      const parsed = z.array(openSanctionsSchema).safeParse(arr);
      if (!parsed.success) {
        throw new Error(
          "Unexpected sanctions payload. Contact an administrator.",
        );
      }
      return parsed.data;
    },
    staleTime: 1000 * 10,
  });
}

/**
 * Generic invoker for the E1 lifecycle RPCs (suspend/reactivate/revoke/decide).
 * Gateway: the matching POST route (AGENTS.md §6.7), whose data is the RPC
 * result; a maker-checker refusal is a 409 `maker_checker` with a message.
 */
async function callLifecycleRpc(
  rpc:
    | "suspend_member"
    | "reactivate_member"
    | "decide_sanction"
    | "revoke_member",
  args: Record<string, unknown>,
  gateway: { path: string; body: Record<string, unknown> },
): Promise<Record<string, unknown>> {
  let data: unknown;
  if (gatewayEnabled()) {
    data = await gatewayRequest(gateway.path, {
      method: "POST",
      body: gateway.body,
    });
  } else {
    const response = await supabase.rpc(rpc, args as never);
    if (response.error) {
      throw new Error(response.error.message || `Failed to ${rpc}.`);
    }
    data = response.data;
  }
  const result = data as Record<string, unknown> | null;
  if (!result || result["success"] !== true) {
    throw new Error(
      `Unexpected response from ${rpc}. Contact an administrator.`,
    );
  }
  return result;
}

export function useSuspendMember() {
  const queryClient = useQueryClient();

  return useMutation<
    Record<string, unknown>,
    Error,
    { memberId: string; reason: string }
  >({
    mutationFn: ({ memberId, reason }) =>
      callLifecycleRpc(
        "suspend_member",
        { p_member_id: memberId, p_reason: reason },
        { path: `/members/${seg(memberId)}/suspend`, body: { reason } },
      ),
    onSuccess: () => {
      toast.success(
        "Member suspended — their events and roles are inert until reactivation.",
      );
      queryClient.invalidateQueries({ queryKey: ["admin-members"] });
      queryClient.invalidateQueries({ queryKey: ["open-sanctions"] });
    },
    onError: (err: Error) => {
      toast.error(err.message || "Could not suspend the member.");
    },
  });
}

export function useReactivateMember() {
  const queryClient = useQueryClient();

  return useMutation<
    Record<string, unknown>,
    Error,
    { memberId: string; note: string; reinstateShares?: boolean }
  >({
    mutationFn: ({ memberId, note, reinstateShares = false }) =>
      callLifecycleRpc(
        "reactivate_member",
        {
          p_member_id: memberId,
          p_note: note,
          p_reinstate_shares: reinstateShares,
        },
        {
          path: `/members/${seg(memberId)}/reactivate`,
          body: { note, reinstate_shares: reinstateShares },
        },
      ),
    onSuccess: (result) => {
      const reinstated = Number(result["reinstated_shares"] ?? 0);
      toast.success(
        reinstated > 0
          ? `Member reactivated; ${reinstated} voided share(s) reinstated.`
          : "Member reactivated.",
      );
      queryClient.invalidateQueries({ queryKey: ["admin-members"] });
    },
    onError: (err: Error) => {
      toast.error(err.message || "Could not reactivate the member.");
    },
  });
}

export function useDecideSanction() {
  const queryClient = useQueryClient();

  return useMutation<
    Record<string, unknown>,
    Error,
    { sanctionId: string; uphold: boolean }
  >({
    mutationFn: ({ sanctionId, uphold }) =>
      callLifecycleRpc(
        "decide_sanction",
        { p_sanction_id: sanctionId, p_uphold: uphold },
        { path: `/sanctions/${seg(sanctionId)}/decision`, body: { uphold } },
      ),
    onSuccess: (result) => {
      toast.success(
        result["state"] === "upheld"
          ? "Sanction upheld."
          : "Sanction dismissed.",
      );
      queryClient.invalidateQueries({ queryKey: ["open-sanctions"] });
    },
    onError: (err: Error) => {
      toast.error(err.message || "Could not decide the sanction.");
    },
  });
}

export function useRevokeMember() {
  const queryClient = useQueryClient();

  return useMutation<
    Record<string, unknown>,
    Error,
    { memberId: string; reason: string }
  >({
    mutationFn: ({ memberId, reason }) =>
      callLifecycleRpc(
        "revoke_member",
        { p_member_id: memberId, p_reason: reason },
        { path: `/members/${seg(memberId)}/revoke`, body: { reason } },
      ),
    onSuccess: () => {
      toast.success("Membership revoked (terminal).");
      queryClient.invalidateQueries({ queryKey: ["admin-members"] });
    },
    onError: (err: Error) => {
      toast.error(err.message || "Could not revoke the member.");
    },
  });
}

/** Runtime contract for the activate_member RPC result (week-3/4 flow). */
const activateMemberRpcSchema = z.object({
  success: z.literal(true),
  member_id: z.string().uuid(),
  status: z.literal("active"),
  activated_by: z.string().uuid(),
});

export type ActivateMemberRpcResult = z.infer<typeof activateMemberRpcSchema>;

/**
 * Lists member records as an admin. Visibility is enforced server-side:
 * `member_select_admin` returns every record for admins, while
 * `member_select_own` keeps non-admins to their own row — so a caller
 * seeing more than one row here IS an admin.
 */
export function useAdminMembers() {
  return useQuery<Member[]>({
    queryKey: ["admin-members"],
    queryFn: async () => {
      if (gatewayEnabled()) {
        return (await fetchMemberDirectory()).members;
      }
      const { data, error } = await supabase
        .from("member")
        .select("*")
        .order("created_at", { ascending: false });

      if (error) {
        throw new Error(`Failed to load members: ${error.message}`);
      }
      return (data ?? []) as unknown as Member[];
    },
    staleTime: 1000 * 15,
  });
}

/**
 * Activates a pending member (admin-only SECURITY DEFINER RPC).
 * The response is zod-validated so a contract change in the RPC
 * surfaces as an explicit error, not a silently broken UI.
 */
export function useActivateMember() {
  const queryClient = useQueryClient();

  return useMutation<ActivateMemberRpcResult, Error, string>({
    mutationFn: async (memberId: string) => {
      let data: unknown;
      if (gatewayEnabled()) {
        data = await gatewayRequest(`/members/${seg(memberId)}/activate`, {
          method: "POST",
        });
      } else {
        const result = await supabase.rpc("activate_member", {
          p_member_id: memberId,
        });
        if (result.error) {
          throw new Error(
            result.error.message || "Failed to activate the member.",
          );
        }
        data = result.data;
      }

      const parsed = activateMemberRpcSchema.safeParse(data);
      if (!parsed.success) {
        throw new Error(
          "Unexpected response while activating the member. Contact an administrator.",
        );
      }
      return parsed.data;
    },
    onSuccess: () => {
      toast.success(
        "Member activated — they can now receive and sign off events.",
      );
      queryClient.invalidateQueries({ queryKey: ["admin-members"] });
      queryClient.invalidateQueries({ queryKey: ["invitations"] });
    },
    onError: (err: Error) => {
      toast.error(err.message || "Could not activate the member.");
    },
  });
}
