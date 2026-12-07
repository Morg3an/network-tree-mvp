// frontend/src/components/groups/ReportedMessagesCard.tsx
//
// Admin queue of group messages with open reports, across all groups
// (GET /v1/admin/group-message-reports). Hiding needs a reason the author
// sees; dismissing keeps the message. Leads moderate inside their group's
// discussion instead.

import { useState } from "react";
import { Link } from "@tanstack/react-router";
import { Flag } from "lucide-react";
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Skeleton } from "@/components/ui/skeleton";
import {
  useGroupMessageReports,
  useModerateGroupMessage,
  type ReportedGroupMessage,
} from "@/hooks/use-group-chat";

export function ReportedMessagesCard() {
  const { data, error } = useGroupMessageReports();

  return (
    <Card>
      <CardHeader>
        <CardTitle className="flex items-center gap-2 text-base">
          <Flag className="h-4 w-4 text-primary" />
          Reported messages
        </CardTitle>
        <CardDescription>
          Messages members reported in any group. Hide one with a reason the
          author sees, or dismiss the reports to keep it. Group leads can do the
          same inside their own group.
        </CardDescription>
      </CardHeader>
      <CardContent className="space-y-2">
        {error ? (
          <p className="text-sm text-destructive">{error.message}</p>
        ) : !data ? (
          <Skeleton className="h-16 w-full" />
        ) : data.length === 0 ? (
          <p className="text-xs text-muted-foreground">No open reports.</p>
        ) : (
          data.map((m) => <ReportedRow key={m.id} message={m} />)
        )}
      </CardContent>
    </Card>
  );
}

function ReportedRow({ message }: { message: ReportedGroupMessage }) {
  const moderate = useModerateGroupMessage();
  const [hiding, setHiding] = useState(false);
  const [reason, setReason] = useState("");

  return (
    <div className="space-y-2 rounded-md border px-3 py-2 text-sm">
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div className="min-w-0 space-y-1">
          <p className="text-xs text-muted-foreground">
            <Link
              to="/groups/$id"
              params={{ id: message.group_id }}
              className="font-medium text-foreground hover:underline"
            >
              {message.group_name}
            </Link>{" "}
            · {message.author_name || "Member"} ·{" "}
            {new Date(message.created_at).toLocaleString()}
          </p>
          <p className="whitespace-pre-wrap break-words">
            {message.body ?? "(deleted)"}
          </p>
          <ul className="space-y-0.5 text-xs text-muted-foreground">
            {message.reports.map((r, i) => (
              <li key={i}>
                Reported by {r.reporter_name || "a member"}: {r.reason}
              </li>
            ))}
          </ul>
        </div>
        {!hiding && (
          <div className="flex gap-1.5">
            <Button
              size="sm"
              variant="outline"
              disabled={moderate.isPending}
              onClick={() =>
                moderate.mutate({
                  messageId: message.id,
                  action: "dismiss_reports",
                })
              }
            >
              Dismiss
            </Button>
            <Button
              size="sm"
              variant="outline"
              className="border-destructive/20 text-destructive hover:bg-destructive/10"
              onClick={() => setHiding(true)}
            >
              Hide
            </Button>
          </div>
        )}
      </div>
      {hiding && (
        <div className="flex flex-wrap gap-1.5">
          <Input
            className="h-8 min-w-0 flex-1"
            placeholder="Reason shown to the author (3 to 500 characters)"
            maxLength={500}
            value={reason}
            onChange={(e) => setReason(e.target.value)}
          />
          <Button
            size="sm"
            variant="outline"
            disabled={moderate.isPending || reason.trim().length < 3}
            className="border-destructive/20 text-destructive hover:bg-destructive/10"
            onClick={() =>
              moderate.mutate(
                { messageId: message.id, action: "hide", reason },
                { onSuccess: () => setHiding(false) },
              )
            }
          >
            Confirm hide
          </Button>
          <Button size="sm" variant="ghost" onClick={() => setHiding(false)}>
            Cancel
          </Button>
        </div>
      )}
    </div>
  );
}
