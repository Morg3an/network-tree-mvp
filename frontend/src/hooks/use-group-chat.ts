// frontend/src/hooks/use-group-chat.ts
//
// Group chat (AGENTS.md §5.3 "Groups"): one channel per group. The page polls
// the newest messages every 10 s while it is open and pages back with
// `before`. Posting rules and moderation live in the RPCs.

import {
  useInfiniteQuery,
  useMutation,
  useQuery,
  useQueryClient,
} from "@tanstack/react-query";
import { z } from "zod";
import { toast } from "sonner";
import { supabase } from "@/lib/supabase";
import { gatewayEnabled, gatewayRequest, seg } from "@/lib/api";
import { useAuth } from "@/hooks/use-auth";
import { useIsAdmin } from "@/hooks/use-member";

export const groupMessageSchema = z.object({
  id: z.string().uuid(),
  group_id: z.string().uuid(),
  author_id: z.string().uuid(),
  author_name: z.string().nullable(),
  is_own: z.boolean(),
  body: z.string().nullable(),
  created_at: z.string(),
  edited_at: z.string().nullable(),
  deleted: z.boolean(),
  hidden: z.boolean(),
  hidden_reason: z.string().nullable(),
  pinned: z.boolean(),
  open_reports: z.number().int().optional(),
});
export type GroupMessage = z.infer<typeof groupMessageSchema>;

const pageSchema = z.object({
  group_id: z.string().uuid(),
  can_moderate: z.boolean(),
  can_post: z.boolean(),
  messages: z.array(groupMessageSchema),
  pinned: z.array(groupMessageSchema),
});
export type GroupMessagePage = z.infer<typeof pageSchema>;

const PAGE = 50;

async function rpcOrThrow(
  fn: string,
  args: Record<string, unknown>,
  fallback: string,
) {
  const result = await supabase.rpc(fn as never, args as never);
  if (result.error) throw new Error(result.error.message || fallback);
  return result.data as unknown;
}

function parse<T>(schema: z.ZodType<T>, data: unknown): T {
  const parsed = schema.safeParse(data);
  if (!parsed.success)
    throw new Error("Unexpected response. Please try again.");
  return parsed.data;
}

/** Newest page first, older pages on demand; refreshed every 10 s. */
export function useGroupMessages(groupId: string, enabled: boolean) {
  const { user } = useAuth();
  return useInfiniteQuery<GroupMessagePage, Error>({
    queryKey: ["group-messages", groupId, user?.id],
    enabled: !!user && enabled,
    initialPageParam: null as string | null,
    queryFn: async ({ pageParam }) => {
      const before = pageParam as string | null;
      return parse(
        pageSchema,
        gatewayEnabled()
          ? await gatewayRequest(`/groups/${seg(groupId)}/messages`, {
              query: { limit: PAGE, before: before ?? undefined },
            })
          : await rpcOrThrow(
              "get_group_messages",
              { p_group_id: groupId, p_before: before, p_limit: PAGE },
              "Could not load the discussion.",
            ),
      );
    },
    getNextPageParam: (last) =>
      last.messages.length < PAGE
        ? undefined
        : last.messages[last.messages.length - 1]!.created_at,
    refetchInterval: 10_000,
    staleTime: 5_000,
  });
}

function useInvalidate() {
  const qc = useQueryClient();
  return () => {
    qc.invalidateQueries({ queryKey: ["group-messages"] });
    qc.invalidateQueries({ queryKey: ["group-message-reports"] });
  };
}

export function usePostGroupMessage() {
  const invalidate = useInvalidate();
  return useMutation<GroupMessage, Error, { groupId: string; body: string }>({
    mutationFn: async ({ groupId, body }) =>
      parse(
        groupMessageSchema,
        gatewayEnabled()
          ? await gatewayRequest(`/groups/${seg(groupId)}/messages`, {
              method: "POST",
              body: { body },
            })
          : await rpcOrThrow(
              "post_group_message",
              { p_group_id: groupId, p_body: body },
              "Could not post.",
            ),
      ),
    onSuccess: invalidate,
    onError: (err) =>
      toast.error("Could not post", { description: err.message }),
  });
}

export function useEditGroupMessage() {
  const invalidate = useInvalidate();
  return useMutation<GroupMessage, Error, { messageId: string; body: string }>({
    mutationFn: async ({ messageId, body }) =>
      parse(
        groupMessageSchema,
        gatewayEnabled()
          ? await gatewayRequest(`/group-messages/${seg(messageId)}`, {
              method: "PUT",
              body: { body },
            })
          : await rpcOrThrow(
              "edit_group_message",
              { p_message_id: messageId, p_body: body },
              "Could not edit.",
            ),
      ),
    onSuccess: invalidate,
    onError: (err) =>
      toast.error("Could not edit", { description: err.message }),
  });
}

export function useDeleteGroupMessage() {
  const invalidate = useInvalidate();
  return useMutation<unknown, Error, { messageId: string }>({
    mutationFn: async ({ messageId }) =>
      gatewayEnabled()
        ? await gatewayRequest(`/group-messages/${seg(messageId)}`, {
            method: "DELETE",
          })
        : await rpcOrThrow(
            "delete_group_message",
            { p_message_id: messageId },
            "Could not delete.",
          ),
    onSuccess: () => {
      toast.success("Message deleted.");
      invalidate();
    },
    onError: (err) =>
      toast.error("Could not delete", { description: err.message }),
  });
}

export function useReportGroupMessage() {
  const invalidate = useInvalidate();
  return useMutation<unknown, Error, { messageId: string; reason: string }>({
    mutationFn: async ({ messageId, reason }) =>
      gatewayEnabled()
        ? await gatewayRequest(`/group-messages/${seg(messageId)}/reports`, {
            method: "POST",
            body: { reason: reason.trim() },
          })
        : await rpcOrThrow(
            "report_group_message",
            { p_message_id: messageId, p_reason: reason.trim() },
            "Could not report.",
          ),
    onSuccess: () => {
      toast.success("Reported. The group's moderators will look at it.");
      invalidate();
    },
    onError: (err) =>
      toast.error("Could not report", { description: err.message }),
  });
}

export type ModerationAction =
  "hide" | "unhide" | "pin" | "unpin" | "dismiss_reports";

/** Leads and admins. `hide` needs a reason the author sees. */
export function useModerateGroupMessage() {
  const invalidate = useInvalidate();
  return useMutation<
    unknown,
    Error,
    { messageId: string; action: ModerationAction; reason?: string }
  >({
    mutationFn: async ({ messageId, action, reason }) => {
      const clean = reason?.trim() || undefined;
      return gatewayEnabled()
        ? await gatewayRequest(`/group-messages/${seg(messageId)}/moderation`, {
            method: "POST",
            body: clean ? { action, reason: clean } : { action },
          })
        : await rpcOrThrow(
            "moderate_group_message",
            {
              p_message_id: messageId,
              p_action: action,
              p_reason: clean ?? null,
            },
            "Could not moderate the message.",
          );
    },
    onSuccess: invalidate,
    onError: (err) =>
      toast.error("Could not moderate", { description: err.message }),
  });
}

const reportQueueSchema = z.object({
  messages: z.array(
    groupMessageSchema.extend({
      group_name: z.string(),
      reports: z.array(
        z.object({
          reporter_name: z.string().nullable(),
          reason: z.string(),
          created_at: z.string(),
        }),
      ),
    }),
  ),
});
export type ReportedGroupMessage = z.infer<
  typeof reportQueueSchema
>["messages"][number];

/** Admin queue: messages with open reports across all groups. */
export function useGroupMessageReports() {
  const { user } = useAuth();
  const { data: isAdmin } = useIsAdmin();
  return useQuery<ReportedGroupMessage[]>({
    queryKey: ["group-message-reports", user?.id],
    enabled: !!user && isAdmin === true,
    queryFn: async () =>
      parse(
        reportQueueSchema,
        gatewayEnabled()
          ? await gatewayRequest("/admin/group-message-reports")
          : await rpcOrThrow(
              "get_group_message_reports",
              {},
              "Could not load reported messages.",
            ),
      ).messages,
    staleTime: 1000 * 15,
  });
}
