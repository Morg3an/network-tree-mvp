// frontend/src/components/groups/GroupDiscussion.tsx
//
// One group's discussion channel: pinned messages, a composer (when
// get_group_messages says the caller may post), the newest 50 messages with
// "Load older", and per-message actions: the author edits or deletes, other
// members report, leads and admins hide (with a reason the author sees),
// unhide, pin (at most 3) and dismiss reports. Polls every 10 s.

import { useState } from "react";
import { EyeOff, Flag, Loader2, Pin } from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Skeleton } from "@/components/ui/skeleton";
import {
  useDeleteGroupMessage,
  useEditGroupMessage,
  useGroupMessages,
  useModerateGroupMessage,
  usePostGroupMessage,
  useReportGroupMessage,
  type GroupMessage,
} from "@/hooks/use-group-chat";

const TEXTAREA_CLASS =
  "flex w-full rounded-md border border-input bg-transparent px-3 py-2 text-sm shadow-sm placeholder:text-muted-foreground focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring";

export function GroupDiscussion({
  groupId,
  blockedReason,
}: {
  groupId: string;
  /** Shown instead of the composer when posting is not possible. */
  blockedReason: string | null;
}) {
  const query = useGroupMessages(groupId, true);
  const post = usePostGroupMessage();
  const [draft, setDraft] = useState("");

  if (query.error) {
    return <p className="text-sm text-destructive">{query.error.message}</p>;
  }
  if (!query.data) return <Skeleton className="h-40 w-full" />;
  const pages = query.data.pages;
  const first = pages[0];
  const moderator = first?.can_moderate ?? false;
  const messages = pages.flatMap((p) => p.messages);
  const pinned = first?.pinned ?? [];

  return (
    <div className="space-y-4">
      {pinned.length > 0 && (
        <section className="space-y-2">
          <h3 className="flex items-center gap-1.5 text-sm font-medium">
            <Pin className="h-3.5 w-3.5" /> Pinned
          </h3>
          {pinned.map((m) => (
            <MessageRow key={`pin-${m.id}`} message={m} moderator={moderator} />
          ))}
        </section>
      )}

      {first?.can_post ? (
        <form
          className="space-y-2"
          onSubmit={(e) => {
            e.preventDefault();
            if (!draft.trim()) return;
            post.mutate(
              { groupId, body: draft },
              { onSuccess: () => setDraft("") },
            );
          }}
        >
          <textarea
            aria-label="New message"
            className={TEXTAREA_CLASS}
            rows={3}
            maxLength={2000}
            placeholder="Write to the group"
            value={draft}
            onChange={(e) => setDraft(e.target.value)}
          />
          <div className="flex items-center justify-between gap-2">
            <span className="text-xs text-muted-foreground">
              {draft.trim().length}/2000. Messages are kept for 12 months.
            </span>
            <Button
              type="submit"
              size="sm"
              disabled={post.isPending || draft.trim().length === 0}
            >
              {post.isPending && <Loader2 className="h-4 w-4 animate-spin" />}
              Post
            </Button>
          </div>
        </form>
      ) : (
        <p className="rounded-md bg-muted px-3 py-2 text-xs text-muted-foreground">
          {blockedReason ?? "You cannot post in this group."}
        </p>
      )}

      <section className="space-y-2">
        {messages.length === 0 ? (
          <p className="text-sm text-muted-foreground">No messages yet.</p>
        ) : (
          messages.map((m) => (
            <MessageRow key={m.id} message={m} moderator={moderator} />
          ))
        )}
        {query.hasNextPage && (
          <Button
            size="sm"
            variant="outline"
            disabled={query.isFetchingNextPage}
            onClick={() => query.fetchNextPage()}
          >
            {query.isFetchingNextPage && (
              <Loader2 className="h-4 w-4 animate-spin" />
            )}
            Load older messages
          </Button>
        )}
      </section>
    </div>
  );
}

type Mode = "view" | "edit" | "report" | "hide" | "delete";

function MessageRow({
  message,
  moderator,
}: {
  message: GroupMessage;
  moderator: boolean;
}) {
  const edit = useEditGroupMessage();
  const remove = useDeleteGroupMessage();
  const report = useReportGroupMessage();
  const moderate = useModerateGroupMessage();
  const [mode, setMode] = useState<Mode>("view");
  const [text, setText] = useState("");
  const busy =
    edit.isPending ||
    remove.isPending ||
    report.isPending ||
    moderate.isPending;
  const done = () => {
    setMode("view");
    setText("");
  };
  const live = !message.deleted && !message.hidden;

  return (
    <div className="space-y-1.5 rounded-md border px-3 py-2 text-sm">
      <div className="flex flex-wrap items-center gap-x-2 gap-y-1 text-xs text-muted-foreground">
        <span className="font-medium text-foreground">
          {message.author_name || "Member"}
        </span>
        <span>{new Date(message.created_at).toLocaleString()}</span>
        {message.edited_at && <span>(edited)</span>}
        {message.pinned && (
          <Badge variant="outline" className="gap-1 text-[10px]">
            <Pin className="h-3 w-3" /> Pinned
          </Badge>
        )}
        {message.hidden && (
          <Badge variant="outline" className="gap-1 text-[10px]">
            <EyeOff className="h-3 w-3" /> Hidden
          </Badge>
        )}
        {moderator && (message.open_reports ?? 0) > 0 && (
          <Badge
            variant="outline"
            className="gap-1 border-destructive/20 text-[10px] text-destructive"
          >
            <Flag className="h-3 w-3" /> {message.open_reports} report
            {message.open_reports === 1 ? "" : "s"}
          </Badge>
        )}
      </div>

      {message.deleted ? (
        <p className="italic text-muted-foreground">Deleted by the author.</p>
      ) : mode === "edit" ? null : message.body != null ? (
        <p className="whitespace-pre-wrap break-words">{message.body}</p>
      ) : (
        <p className="italic text-muted-foreground">Hidden by a moderator.</p>
      )}
      {message.hidden && message.hidden_reason && (
        <p className="text-xs text-muted-foreground">
          Reason: {message.hidden_reason}
        </p>
      )}

      {mode === "edit" && (
        <div className="space-y-1.5">
          <textarea
            aria-label="Edit message"
            className={TEXTAREA_CLASS}
            rows={3}
            maxLength={2000}
            value={text}
            onChange={(e) => setText(e.target.value)}
          />
          <div className="flex gap-1.5">
            <Button
              size="sm"
              disabled={busy || text.trim().length === 0}
              onClick={() =>
                edit.mutate(
                  { messageId: message.id, body: text },
                  { onSuccess: done },
                )
              }
            >
              Save
            </Button>
            <Button size="sm" variant="ghost" onClick={done}>
              Cancel
            </Button>
          </div>
        </div>
      )}

      {(mode === "report" || mode === "hide") && (
        <div className="flex flex-wrap gap-1.5">
          <Input
            className="h-8 min-w-0 flex-1"
            maxLength={500}
            placeholder={
              mode === "report"
                ? "What is wrong with this message? (3 to 500 characters)"
                : "Reason shown to the author (3 to 500 characters)"
            }
            value={text}
            onChange={(e) => setText(e.target.value)}
          />
          <Button
            size="sm"
            variant="outline"
            disabled={busy || text.trim().length < 3}
            onClick={() =>
              mode === "report"
                ? report.mutate(
                    { messageId: message.id, reason: text },
                    { onSuccess: done },
                  )
                : moderate.mutate(
                    { messageId: message.id, action: "hide", reason: text },
                    { onSuccess: done },
                  )
            }
          >
            {mode === "report" ? "Send report" : "Confirm hide"}
          </Button>
          <Button size="sm" variant="ghost" onClick={done}>
            Cancel
          </Button>
        </div>
      )}

      {mode === "delete" && (
        <div className="flex flex-wrap items-center gap-1.5">
          <span className="text-xs">Delete this message for everyone?</span>
          <Button
            size="sm"
            variant="outline"
            className="border-destructive/20 text-destructive hover:bg-destructive/10"
            disabled={busy}
            onClick={() =>
              remove.mutate({ messageId: message.id }, { onSuccess: done })
            }
          >
            Delete
          </Button>
          <Button size="sm" variant="ghost" onClick={done}>
            Cancel
          </Button>
        </div>
      )}

      {mode === "view" && !message.deleted && (
        <div className="flex flex-wrap gap-1">
          {message.is_own && live && (
            <Button
              size="sm"
              variant="ghost"
              className="h-7 px-2 text-xs"
              onClick={() => {
                setText(message.body ?? "");
                setMode("edit");
              }}
            >
              Edit
            </Button>
          )}
          {message.is_own && (
            <Button
              size="sm"
              variant="ghost"
              className="h-7 px-2 text-xs"
              onClick={() => setMode("delete")}
            >
              Delete
            </Button>
          )}
          {!message.is_own && live && (
            <Button
              size="sm"
              variant="ghost"
              className="h-7 px-2 text-xs"
              onClick={() => setMode("report")}
            >
              Report
            </Button>
          )}
          {moderator && (
            <>
              {live && (
                <Button
                  size="sm"
                  variant="ghost"
                  className="h-7 px-2 text-xs"
                  disabled={busy}
                  onClick={() =>
                    moderate.mutate({
                      messageId: message.id,
                      action: message.pinned ? "unpin" : "pin",
                    })
                  }
                >
                  {message.pinned ? "Unpin" : "Pin"}
                </Button>
              )}
              {message.hidden ? (
                <Button
                  size="sm"
                  variant="ghost"
                  className="h-7 px-2 text-xs"
                  disabled={busy}
                  onClick={() =>
                    moderate.mutate({ messageId: message.id, action: "unhide" })
                  }
                >
                  Unhide
                </Button>
              ) : (
                <Button
                  size="sm"
                  variant="ghost"
                  className="h-7 px-2 text-xs text-destructive"
                  onClick={() => setMode("hide")}
                >
                  Hide
                </Button>
              )}
              {(message.open_reports ?? 0) > 0 && (
                <Button
                  size="sm"
                  variant="ghost"
                  className="h-7 px-2 text-xs"
                  disabled={busy}
                  onClick={() =>
                    moderate.mutate({
                      messageId: message.id,
                      action: "dismiss_reports",
                    })
                  }
                >
                  Dismiss reports
                </Button>
              )}
            </>
          )}
        </div>
      )}
    </div>
  );
}
