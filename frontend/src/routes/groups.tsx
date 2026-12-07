// frontend/src/routes/groups.tsx
//
// Groups (AGENTS.md §5.3 "Groups") + the positive-only network leaderboard.
// The catalogue rides GET /v1/groups; every eligibility rule (active status,
// net-positive standing, admin-only, minimum standing, archived, join policy,
// capacity, code of conduct) runs inside request_to_join_group, so the client
// only renders the resulting state. Invitations are accepted or declined here.
// Groups never touch the ledger: joining earns no reward points. Rankings
// show ONLY positive badges; raw peer standing scores are never rendered for
// partners. Group actions are disabled for members whose account is not
// active (leaving still works).

import { useState } from "react";
import { createFileRoute, Link } from "@tanstack/react-router";
import {
  Archive,
  Award,
  Check,
  Crown,
  Loader2,
  Lock,
  LockOpen,
  Mail,
  Pencil,
  Plus,
  ShieldAlert,
  ShieldCheck,
  Trophy,
  Users,
  X,
} from "lucide-react";
import { requireAuth } from "@/lib/route-guards";
import { AppShell } from "@/components/layout/AppShell";
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from "@/components/ui/card";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Skeleton } from "@/components/ui/skeleton";
import { GroupFormDialog } from "@/components/groups/GroupFormDialog";
import { ConductDialog } from "@/components/groups/ConductDialog";
import { ReportedMessagesCard } from "@/components/groups/ReportedMessagesCard";
import { useCurrentMember, useIsAdmin } from "@/hooks/use-member";
import { useNetwork } from "@/hooks/use-network";
import {
  useDecideGroupMembership,
  useGroupCatalogue,
  useLeaveGroup,
  usePendingGroupMemberships,
  useRequestToJoinGroup,
  type Group,
  type GroupMembershipRow,
} from "@/hooks/use-groups";

export const Route = createFileRoute("/groups")({
  beforeLoad: () => requireAuth(),
  head: () => ({
    meta: [
      { title: "Groups — Network Tree" },
      {
        name: "description",
        content: "Practice groups and the positive-only network leaderboard.",
      },
      { property: "og:title", content: "Groups — Network Tree" },
      {
        property: "og:description",
        content: "Practice groups and the positive-only network leaderboard.",
      },
      { property: "og:type", content: "website" },
      { name: "twitter:card", content: "summary_large_image" },
    ],
  }),
  component: () => (
    <AppShell title="Groups">
      <GroupsPage />
    </AppShell>
  ),
});

function GroupsPage() {
  const { data: member, isLoading: memberLoading } = useCurrentMember();
  const { data: isAdmin } = useIsAdmin();
  const { data: catalogue, isLoading, error } = useGroupCatalogue();
  const [editing, setEditing] = useState<Group | "new" | null>(null);

  const admin = isAdmin === true;
  const ownScore = Number(member?.standing_score ?? 0);
  const accountActive = member?.status === "active";
  const groups = catalogue?.groups ?? [];
  const byGroup = new Map<string, GroupMembershipRow>();
  for (const m of catalogue?.memberships ?? []) byGroup.set(m.group_id, m);

  const mine = groups.filter((g) => {
    const status = byGroup.get(g.id)?.status;
    return status === "active" || status === "pending" || status === "invited";
  });
  const browse = groups.filter((g) => !mine.includes(g));

  return (
    <div className="max-w-5xl space-y-6">
      <div>
        <h1 className="text-2xl font-semibold tracking-tight">Groups</h1>
        <p className="text-sm text-muted-foreground">
          Groups bring together members who work in the same practice area. Some
          are open, some review requests (a group lead or an administrator
          decides) and some are by invitation. Inside a group you find its
          discussion, events and members. Groups earn no reward points and do
          not change your standing.
        </p>
      </div>

      {!memberLoading && member && !accountActive && (
        <div className="flex items-center gap-2 rounded-lg border border-amber-500/20 bg-amber-500/10 p-4 text-sm text-amber-600 dark:text-amber-400">
          <ShieldAlert className="h-4 w-4 shrink-0" />
          <span>
            Your account is not active, so you cannot join groups. You can still
            leave a group or withdraw a request. Contact a network administrator
            to restore active standing.
          </span>
        </div>
      )}

      {error && (
        <div className="flex items-center gap-2 rounded-lg border border-destructive/20 bg-destructive/10 p-4 text-sm text-destructive">
          <ShieldAlert className="h-4 w-4" />
          <span>{error.message}</span>
        </div>
      )}

      <Card>
        <CardHeader>
          <CardTitle className="flex items-center gap-2 text-base">
            <Check className="h-4 w-4 text-primary" />
            My groups
          </CardTitle>
          <CardDescription>
            Groups you belong to, invitations and requests waiting for review.
            Open a group for its discussion, events and members.
          </CardDescription>
        </CardHeader>
        <CardContent className="space-y-2">
          {isLoading ? (
            <Skeleton className="h-16 w-full" />
          ) : mine.length === 0 ? (
            <p className="text-sm text-muted-foreground">
              You are not in any group yet. Pick one below.
            </p>
          ) : (
            mine.map((group) => (
              <MyGroupRow
                key={group.id}
                group={group}
                membership={byGroup.get(group.id)!}
                accountActive={accountActive}
              />
            ))
          )}
        </CardContent>
      </Card>

      <Card>
        <CardHeader className="flex flex-row items-start justify-between gap-3 space-y-0">
          <div className="space-y-1.5">
            <CardTitle className="flex items-center gap-2 text-base">
              <Users className="h-4 w-4 text-primary" />
              Browse groups
            </CardTitle>
            <CardDescription>
              Some groups ask for a minimum standing or are for administrators
              only; the card says so.
            </CardDescription>
          </div>
          {admin && (
            <Button size="sm" onClick={() => setEditing("new")}>
              <Plus className="h-4 w-4" /> New group
            </Button>
          )}
        </CardHeader>
        <CardContent>
          {isLoading ? (
            <Skeleton className="h-40 w-full" />
          ) : browse.length === 0 ? (
            <p className="text-sm text-muted-foreground">
              {groups.length === 0
                ? "No groups have been set up yet."
                : "You are in every group that is open."}
            </p>
          ) : (
            <div className="grid gap-3 sm:grid-cols-2">
              {browse.map((group) => (
                <GroupCard
                  key={group.id}
                  group={group}
                  membership={byGroup.get(group.id) ?? null}
                  ownScore={ownScore}
                  isAdmin={admin}
                  accountActive={accountActive}
                  onEdit={() => setEditing(group)}
                />
              ))}
            </div>
          )}
        </CardContent>
      </Card>

      {admin && <PendingRequestsCard />}

      {admin && <ReportedMessagesCard />}

      <LeaderboardCard showScores={admin} isLoading={memberLoading} />

      <GroupFormDialog
        open={editing !== null}
        onOpenChange={(open) => {
          if (!open) setEditing(null);
        }}
        {...(editing && editing !== "new" ? { group: editing } : {})}
      />
    </div>
  );
}

function MyGroupRow({
  group,
  membership,
  accountActive,
}: {
  group: Group;
  membership: GroupMembershipRow;
  accountActive: boolean;
}) {
  const leave = useLeaveGroup();
  const accept = useRequestToJoinGroup();
  const [confirming, setConfirming] = useState(false);
  const [reading, setReading] = useState(false);
  const active = membership.status === "active";
  const invited = membership.status === "invited";
  const conductStale =
    active &&
    group.conduct_text != null &&
    membership.conduct_version_accepted !== group.conduct_version;

  return (
    <div className="flex flex-wrap items-center justify-between gap-2 rounded-md border px-3 py-2 text-sm">
      <div className="min-w-0">
        <Link
          to="/groups/$id"
          params={{ id: group.id }}
          className="font-medium hover:underline"
        >
          {group.name}
        </Link>
        {membership.role === "lead" && (
          <Badge variant="outline" className="ml-2 gap-1 text-[10px]">
            <Crown className="h-3 w-3" /> Lead
          </Badge>
        )}
        <p className="text-xs text-muted-foreground">
          {active
            ? `Member since ${new Date(
                membership.decided_at ?? membership.created_at,
              ).toLocaleDateString()}`
            : invited
              ? `Invited ${new Date(membership.created_at).toLocaleDateString()}`
              : `Requested ${new Date(membership.created_at).toLocaleDateString()}`}
          {group.archived_at ? " · archived" : ""}
        </p>
        {conductStale && (
          <button
            type="button"
            className="text-xs text-amber-600 underline dark:text-amber-400"
            onClick={() => setReading(true)}
          >
            The code of conduct changed. Accept it to post and answer events.
          </button>
        )}
      </div>
      <div className="flex items-center gap-2">
        <StatusBadge status={membership.status} />
        {invited && !confirming && (
          <Button
            size="sm"
            disabled={!accountActive || accept.isPending}
            onClick={() =>
              group.conduct_text != null
                ? setReading(true)
                : accept.mutate({ groupId: group.id })
            }
          >
            {accept.isPending && <Loader2 className="h-4 w-4 animate-spin" />}
            Accept
          </Button>
        )}
        {confirming ? (
          <>
            <Button
              size="sm"
              variant="outline"
              className="border-destructive/20 text-destructive hover:bg-destructive/10"
              disabled={leave.isPending}
              onClick={() =>
                leave.mutate(
                  { groupId: group.id },
                  { onSettled: () => setConfirming(false) },
                )
              }
            >
              {leave.isPending && <Loader2 className="h-4 w-4 animate-spin" />}
              {active
                ? "Confirm leave"
                : invited
                  ? "Confirm decline"
                  : "Confirm withdraw"}
            </Button>
            <Button
              size="sm"
              variant="ghost"
              onClick={() => setConfirming(false)}
            >
              Cancel
            </Button>
          </>
        ) : (
          <Button
            size="sm"
            variant="outline"
            onClick={() => setConfirming(true)}
          >
            {active ? "Leave" : invited ? "Decline" : "Withdraw request"}
          </Button>
        )}
      </div>
      {group.conduct_text != null && (
        <ConductDialog
          group={group}
          open={reading}
          onOpenChange={setReading}
          actionLabel={invited ? "Accept and join" : "Accept"}
        />
      )}
    </div>
  );
}

function StatusBadge({ status }: { status: GroupMembershipRow["status"] }) {
  if (status === "active") {
    return (
      <Badge className="gap-1 border-emerald-500/20 bg-emerald-500/10 text-emerald-600 hover:bg-emerald-500/20 dark:text-emerald-400">
        <Award className="h-3 w-3" /> Member
      </Badge>
    );
  }
  if (status === "invited") {
    return (
      <Badge
        variant="outline"
        className="gap-1 border-sky-500/20 bg-sky-500/10 text-sky-600 dark:text-sky-400"
      >
        <Mail className="h-3 w-3" /> Invited
      </Badge>
    );
  }
  if (status === "pending") {
    return (
      <Badge
        variant="outline"
        className="gap-1 border-amber-500/20 bg-amber-500/10 text-amber-600 dark:text-amber-400"
      >
        <Loader2 className="h-3 w-3" /> Waiting for review
      </Badge>
    );
  }
  if (status === "rejected" || status === "removed") {
    return (
      <Badge
        variant="outline"
        className="gap-1 border-destructive/20 bg-destructive/10 text-destructive"
      >
        <Lock className="h-3 w-3" />
        {status === "rejected" ? "Request declined" : "Removed"}
      </Badge>
    );
  }
  return (
    <Badge variant="outline" className="gap-1 text-[10px]">
      <LockOpen className="h-3 w-3" /> Not a member
    </Badge>
  );
}

function GroupCard({
  group,
  membership,
  ownScore,
  isAdmin,
  accountActive,
  onEdit,
}: {
  group: Group;
  membership: GroupMembershipRow | null;
  ownScore: number;
  isAdmin: boolean;
  accountActive: boolean;
  onEdit: () => void;
}) {
  const joinRequest = useRequestToJoinGroup();
  const [reading, setReading] = useState(false);
  const status = membership?.status ?? null;
  const archived = group.archived_at != null;
  const adminOnly = group.admin_only && !isAdmin;
  const inviteOnly = group.join_policy === "invite";
  const meetsBar =
    group.min_standing_score == null || ownScore >= group.min_standing_score;
  const locked =
    archived || adminOnly || inviteOnly || !accountActive || !meetsBar;
  const declined = status === "rejected" || status === "removed";
  const full =
    group.capacity != null &&
    group.member_count != null &&
    group.member_count >= group.capacity;
  const joinsAtOnce =
    group.join_policy === "open" && !full && status !== "removed";
  const join = () =>
    group.conduct_text != null
      ? setReading(true)
      : joinRequest.mutate({ groupId: group.id });

  return (
    <div className="flex flex-col rounded-lg border p-4 text-sm">
      <div className="flex items-start justify-between gap-2">
        <div className="min-w-0">
          <Link
            to="/groups/$id"
            params={{ id: group.id }}
            className="font-medium hover:underline"
          >
            {group.name}
          </Link>
          <div className="mt-1 flex flex-wrap gap-1">
            {archived && (
              <Badge variant="outline" className="gap-1 text-[10px]">
                <Archive className="h-3 w-3" /> Archived
              </Badge>
            )}
            {group.admin_only && (
              <Badge variant="outline" className="gap-1 text-[10px]">
                <ShieldCheck className="h-3 w-3" /> Administrators only
              </Badge>
            )}
            <Badge variant="outline" className="text-[10px]">
              {group.join_policy === "open"
                ? "Open"
                : group.join_policy === "request"
                  ? "By request"
                  : "Invitation only"}
            </Badge>
            {group.visibility === "unlisted" && (
              <Badge variant="outline" className="text-[10px]">
                Unlisted
              </Badge>
            )}
            {full && (
              <Badge variant="outline" className="text-[10px]">
                Full
              </Badge>
            )}
          </div>
        </div>
        <div className="flex shrink-0 items-center gap-1">
          {isAdmin && (
            <Button
              size="icon"
              variant="ghost"
              className="h-7 w-7"
              aria-label={`Edit ${group.name}`}
              onClick={onEdit}
            >
              <Pencil className="h-3.5 w-3.5" />
            </Button>
          )}
          <StatusBadge status={status ?? "left"} />
        </div>
      </div>
      {group.description && (
        <p className="mt-2 text-xs text-muted-foreground">
          {group.description}
        </p>
      )}
      <p className="mt-2 text-xs text-muted-foreground">
        {group.member_count != null &&
          `${group.member_count}${
            group.capacity != null ? ` of ${group.capacity}` : ""
          } member${group.member_count === 1 ? "" : "s"}`}
        {group.member_count != null && " · "}
        {group.min_standing_score == null
          ? "No standing requirement"
          : `Needs standing ${group.min_standing_score.toLocaleString()}${
              meetsBar ? " (you meet it)" : " (not met yet)"
            }`}
      </p>
      {declined && membership?.decided_reason && (
        <p className="mt-2 rounded-md bg-muted px-2 py-1 text-xs">
          Reason: {membership.decided_reason}
        </p>
      )}
      <div className="mt-auto pt-3">
        <Button
          size="sm"
          variant="outline"
          className="w-full"
          disabled={locked || joinRequest.isPending}
          onClick={join}
        >
          {joinRequest.isPending ? (
            <Loader2 className="h-4 w-4 animate-spin" />
          ) : locked ? (
            <Lock className="h-4 w-4" />
          ) : null}
          {archived
            ? "Not taking new members"
            : adminOnly
              ? "Administrators only"
              : !accountActive
                ? "Locked: account not active"
                : !meetsBar
                  ? "Standing requirement not met"
                  : inviteOnly
                    ? "By invitation only"
                    : joinsAtOnce
                      ? "Join"
                      : declined || status === "left"
                        ? "Request to join again"
                        : full
                          ? "Full: request a place"
                          : "Request to join"}
        </Button>
      </div>
      {group.conduct_text != null && (
        <ConductDialog
          group={group}
          open={reading}
          onOpenChange={setReading}
          actionLabel={joinsAtOnce ? "Accept and join" : "Accept and request"}
        />
      )}
    </div>
  );
}

/** Admin queue of pending join requests (approve, or reject with a reason). */
function PendingRequestsCard() {
  const { data: pending, isLoading } = usePendingGroupMemberships();

  return (
    <Card>
      <CardHeader>
        <CardTitle className="flex items-center gap-2 text-base">
          <Users className="h-4 w-4 text-primary" />
          Join requests awaiting review
        </CardTitle>
        <CardDescription>
          Requests in every group. Group leads decide their own group's requests
          on the group page. Someone else must decide your own request. A
          rejection reason is shown to the member.
        </CardDescription>
      </CardHeader>
      <CardContent className="space-y-2">
        {isLoading ? (
          <Skeleton className="h-16 w-full" />
        ) : (pending ?? []).length === 0 ? (
          <p className="text-xs text-muted-foreground">
            No pending join requests.
          </p>
        ) : (
          (pending ?? []).map((p) => <PendingRow key={p.id} row={p} />)
        )}
      </CardContent>
    </Card>
  );
}

function PendingRow({
  row,
}: {
  row: NonNullable<
    ReturnType<typeof usePendingGroupMemberships>["data"]
  >[number];
}) {
  const decide = useDecideGroupMembership();
  const [rejecting, setRejecting] = useState(false);
  const [reason, setReason] = useState("");

  return (
    <div className="space-y-2 rounded-md border px-3 py-2 text-sm">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="min-w-0">
          <p className="truncate font-medium">
            {row.requester_name || row.requester_email || "Member"} →{" "}
            {row.group_name || "Group"}
          </p>
          <p className="text-xs text-muted-foreground">
            requested {new Date(row.created_at).toLocaleDateString()}
          </p>
        </div>
        {!rejecting && (
          <div className="flex gap-1.5">
            <Button
              size="sm"
              variant="outline"
              disabled={decide.isPending}
              onClick={() =>
                decide.mutate({ membershipId: row.id, action: "approve" })
              }
            >
              <Check className="h-3.5 w-3.5" /> Approve
            </Button>
            <Button
              size="sm"
              variant="outline"
              disabled={decide.isPending}
              className="border-destructive/20 text-destructive hover:bg-destructive/10"
              onClick={() => setRejecting(true)}
            >
              <X className="h-3.5 w-3.5" /> Reject
            </Button>
          </div>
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
                membershipId: row.id,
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

/** Positive-only ranking: peer rows show names + badges; scores stay private. */
function LeaderboardCard({
  showScores,
  isLoading,
}: {
  showScores: boolean;
  isLoading: boolean;
}) {
  const { data: member } = useCurrentMember();
  const { data: network } = useNetwork();

  const rows = [...(network ?? [])]
    .sort((a, b) => Number(b.standing_score) - Number(a.standing_score))
    .slice(0, 10);

  return (
    <Card>
      <CardHeader>
        <CardTitle className="flex items-center gap-2 text-base">
          <Trophy className="h-4 w-4 text-primary" />
          Network leaderboard
        </CardTitle>
      </CardHeader>
      <CardContent>
        {isLoading ? (
          <Skeleton className="h-40 w-full" />
        ) : rows.length === 0 ? (
          <p className="text-sm text-muted-foreground">
            No network members are visible yet.
          </p>
        ) : (
          <ol className="divide-y">
            {rows.map((row, index) => {
              const isSelf = member?.id === row.member_id;
              const trusted = row.standing_score > 0;
              return (
                <li
                  key={row.member_id}
                  className="flex items-center justify-between gap-3 py-2.5 text-sm"
                >
                  <span className="flex min-w-0 items-center gap-3">
                    <span className="w-6 text-right tabular-nums text-muted-foreground">
                      {index + 1}
                    </span>
                    {index === 0 && (
                      <Crown className="h-4 w-4 shrink-0 text-amber-500" />
                    )}
                    <span className="truncate font-medium">
                      {row.full_name || row.email || "Member"}
                      {isSelf && (
                        <span className="ml-1.5 text-xs text-muted-foreground">
                          (you)
                        </span>
                      )}
                    </span>
                  </span>
                  <span className="flex shrink-0 items-center gap-2">
                    <Badge
                      variant="outline"
                      className={`text-[10px] ${
                        trusted
                          ? "bg-emerald-500/10 text-emerald-500"
                          : "bg-sky-500/10 text-sky-500"
                      }`}
                    >
                      {trusted ? "Trusted" : "Active"}
                    </Badge>
                    {(showScores || isSelf) && (
                      <span className="tabular-nums text-xs text-muted-foreground">
                        {Number(row.standing_score).toLocaleString()}
                      </span>
                    )}
                  </span>
                </li>
              );
            })}
          </ol>
        )}
      </CardContent>
    </Card>
  );
}
