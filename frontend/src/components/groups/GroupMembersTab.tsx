// frontend/src/components/groups/GroupMembersTab.tsx
//
// The roster of one group (get_group_roster). Managers (admins and the
// group's leads) also see pending requests and open invitations and decide
// requests; admins appoint leads and remove members. Nobody acts on their own
// membership (the RPCs refuse it; the buttons are hidden).

import { useState } from "react";
import { Check, Crown, UserMinus, X } from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Skeleton } from "@/components/ui/skeleton";
import {
  useDecideGroupMembership,
  useGroupRoster,
  useSetGroupRole,
  type GroupRoster,
} from "@/hooks/use-groups";

export function GroupMembersTab({
  groupId,
  admin,
}: {
  groupId: string;
  admin: boolean;
}) {
  const roster = useGroupRoster(groupId, true);

  if (roster.error) {
    return <p className="text-sm text-destructive">{roster.error.message}</p>;
  }
  if (!roster.data) return <Skeleton className="h-24 w-full" />;
  const data = roster.data;

  return (
    <div className="space-y-6">
      {data.can_manage && data.pending.length > 0 && (
        <section className="space-y-2">
          <h3 className="text-sm font-medium">Requests to join</h3>
          {data.pending.map((p) => (
            <PendingRow key={p.membership_id} entry={p} />
          ))}
        </section>
      )}

      {data.can_manage && data.invited.length > 0 && (
        <section className="space-y-2">
          <h3 className="text-sm font-medium">Invited, not yet answered</h3>
          {data.invited.map((i) => (
            <div
              key={i.membership_id}
              className="rounded-md border px-3 py-2 text-sm"
            >
              <p className="font-medium">{i.full_name || "Member"}</p>
              <p className="text-xs text-muted-foreground">
                invited {new Date(i.invited_at).toLocaleDateString()}
              </p>
            </div>
          ))}
        </section>
      )}

      <section className="space-y-2">
        <h3 className="text-sm font-medium">Members ({data.members.length})</h3>
        {data.members.length === 0 ? (
          <p className="text-sm text-muted-foreground">
            No active members yet.
          </p>
        ) : (
          data.members.map((m) => (
            <MemberRow key={m.member_id} entry={m} admin={admin} />
          ))
        )}
      </section>
    </div>
  );
}

function PendingRow({ entry }: { entry: GroupRoster["pending"][number] }) {
  const decide = useDecideGroupMembership();
  const [rejecting, setRejecting] = useState(false);
  const [reason, setReason] = useState("");

  return (
    <div className="space-y-2 rounded-md border px-3 py-2 text-sm">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div>
          <p className="font-medium">
            {entry.full_name || "Member"}
            {entry.is_self && (
              <span className="ml-1.5 text-xs text-muted-foreground">
                (you)
              </span>
            )}
          </p>
          <p className="text-xs text-muted-foreground">
            requested {new Date(entry.requested_at).toLocaleDateString()}
          </p>
        </div>
        {entry.is_self ? (
          <span className="text-xs text-muted-foreground">
            Someone else decides your own request.
          </span>
        ) : (
          !rejecting && (
            <div className="flex gap-1.5">
              <Button
                size="sm"
                variant="outline"
                disabled={decide.isPending}
                onClick={() =>
                  decide.mutate({
                    membershipId: entry.membership_id,
                    action: "approve",
                  })
                }
              >
                <Check className="h-3.5 w-3.5" /> Approve
              </Button>
              <Button
                size="sm"
                variant="outline"
                className="border-destructive/20 text-destructive hover:bg-destructive/10"
                onClick={() => setRejecting(true)}
              >
                <X className="h-3.5 w-3.5" /> Reject
              </Button>
            </div>
          )
        )}
      </div>
      {rejecting && (
        <div className="flex flex-wrap gap-1.5">
          <Input
            className="h-8 min-w-0 flex-1"
            placeholder="Reason shown to the member (optional)"
            maxLength={1000}
            value={reason}
            onChange={(e) => setReason(e.target.value)}
          />
          <Button
            size="sm"
            variant="outline"
            disabled={decide.isPending}
            className="border-destructive/20 text-destructive hover:bg-destructive/10"
            onClick={() =>
              decide.mutate({
                membershipId: entry.membership_id,
                action: "reject",
                reason,
              })
            }
          >
            Confirm reject
          </Button>
          <Button size="sm" variant="ghost" onClick={() => setRejecting(false)}>
            Cancel
          </Button>
        </div>
      )}
    </div>
  );
}

function MemberRow({
  entry,
  admin,
}: {
  entry: GroupRoster["members"][number];
  admin: boolean;
}) {
  const decide = useDecideGroupMembership();
  const setRole = useSetGroupRole();
  const [removing, setRemoving] = useState(false);
  const [reason, setReason] = useState("");
  const canAct = admin && !entry.is_self && entry.membership_id != null;

  return (
    <div className="space-y-2 rounded-md border px-3 py-2 text-sm">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="min-w-0">
          <p className="flex items-center gap-1.5 truncate font-medium">
            {entry.full_name || "Member"}
            {entry.role === "lead" && (
              <Badge variant="outline" className="gap-1 text-[10px]">
                <Crown className="h-3 w-3" /> Lead
              </Badge>
            )}
            {entry.is_self && (
              <span className="text-xs text-muted-foreground">(you)</span>
            )}
          </p>
          <p className="text-xs text-muted-foreground">
            joined {new Date(entry.joined_at).toLocaleDateString()}
          </p>
        </div>
        {canAct && !removing && (
          <div className="flex gap-1.5">
            <Button
              size="sm"
              variant="outline"
              disabled={setRole.isPending}
              onClick={() =>
                setRole.mutate({
                  membershipId: entry.membership_id!,
                  role: entry.role === "lead" ? "member" : "lead",
                })
              }
            >
              <Crown className="h-3.5 w-3.5" />
              {entry.role === "lead" ? "Stand down" : "Make lead"}
            </Button>
            <Button
              size="sm"
              variant="outline"
              className="border-destructive/20 text-destructive hover:bg-destructive/10"
              onClick={() => setRemoving(true)}
            >
              <UserMinus className="h-3.5 w-3.5" /> Remove
            </Button>
          </div>
        )}
      </div>
      {removing && entry.membership_id && (
        <div className="flex flex-wrap gap-1.5">
          <Input
            className="h-8 min-w-0 flex-1"
            placeholder="Reason shown to the member (optional)"
            maxLength={1000}
            value={reason}
            onChange={(e) => setReason(e.target.value)}
          />
          <Button
            size="sm"
            variant="outline"
            disabled={decide.isPending}
            className="border-destructive/20 text-destructive hover:bg-destructive/10"
            onClick={() =>
              decide.mutate({
                membershipId: entry.membership_id!,
                action: "remove",
                reason,
              })
            }
          >
            Confirm remove
          </Button>
          <Button size="sm" variant="ghost" onClick={() => setRemoving(false)}>
            Cancel
          </Button>
        </div>
      )}
    </div>
  );
}
