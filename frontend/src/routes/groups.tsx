// frontend/src/routes/groups.tsx
//
// Practice groups + positive-only network leaderboard (AGENTS.md §8.1/§8.2).
// Group access is table-backed (Phase 1b): the catalogue rides public.group,
// join state rides public.group_membership, and eligibility (active status,
// net-positive standing, per-group bar) is enforced server-side by the
// request_to_join_group RPC — the client only renders the resulting state.
// Rankings show ONLY positive badges — raw peer standing scores are never
// rendered for partners (§8.2). Group content is disabled for members whose
// account is not active.

import { createFileRoute } from "@tanstack/react-router";
import {
  Award,
  Check,
  Crown,
  Loader2,
  Lock,
  LockOpen,
  ShieldAlert,
  Trophy,
  Users,
  X,
} from "lucide-react";
import { requireAuth } from "@/lib/route-guards";
import { AppShell } from "@/components/layout/AppShell";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Skeleton } from "@/components/ui/skeleton";
import { useCurrentMember, useIsAdmin } from "@/hooks/use-member";
import { useNetwork } from "@/hooks/use-network";
import {
  useDecideGroupMembership,
  useGroups,
  useMyGroupMemberships,
  usePendingGroupMemberships,
  useRequestToJoinGroup,
  type Group,
  type MembershipStatus,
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
  const { data: groups, isLoading: groupsLoading, error } = useGroups();
  const { data: memberships, isLoading: membershipsLoading } =
    useMyGroupMemberships();

  const ownScore = Number(member?.standing_score ?? 0);
  // Account gate (AGENTS.md §8.1): group content is disabled unless the
  // member record is active. Standing still shows; actions do not.
  const accountActive = member?.status === "active";

  const membershipsByGroup = new Map<string, MembershipStatus>();
  for (const m of memberships ?? []) {
    // Non-admin members only ever see their own rows (RLS). Admins may see
    // duplicates for the same group from other members — prefer their own.
    if (member && m.member_id === member.id) {
      membershipsByGroup.set(m.group_id, m.status);
    }
  }

  const activeMemberships = [...membershipsByGroup.entries()].filter(
    ([, status]) => status === "active",
  );

  return (
    <div className="max-w-5xl space-y-6">
      <div>
        <h1 className="text-2xl font-semibold tracking-tight">Groups</h1>
        <p className="text-sm text-muted-foreground">
          Practice areas defined by network administrators — request to join and
          see which squads you already ride with.
        </p>
      </div>

      {!memberLoading && !accountActive && (
        <div className="flex items-center gap-2 rounded-lg border border-amber-500/20 bg-amber-500/10 p-4 text-sm text-amber-600 dark:text-amber-400">
          <ShieldAlert className="h-4 w-4 shrink-0" />
          <span>
            Your account is not active, so groups are locked. Contact a network
            administrator to restore active standing.
          </span>
        </div>
      )}

      <Card className={accountActive ? undefined : "opacity-60"}>
        <CardHeader>
          <CardTitle className="flex items-center gap-2 text-base">
            <Users className="h-4 w-4 text-primary" />
            Practice areas
          </CardTitle>
        </CardHeader>
        <CardContent className="space-y-3">
          {error && (
            <div className="flex items-center gap-2 rounded-lg border border-destructive/20 bg-destructive/10 p-4 text-sm text-destructive">
              <ShieldAlert className="h-4 w-4" />
              <span>{error.message}</span>
            </div>
          )}
          {groupsLoading || membershipsLoading ? (
            <Skeleton className="h-40 w-full" />
          ) : (groups ?? []).length === 0 ? (
            <p className="text-sm text-muted-foreground">
              Practice groups are being set up by network administrators — they
              will appear here once published.
            </p>
          ) : (
            <div className="grid gap-3 sm:grid-cols-2">
              {(groups ?? []).map((group) => (
                <GroupCard
                  key={group.id}
                  group={group}
                  membershipStatus={membershipsByGroup.get(group.id) ?? null}
                  ownScore={ownScore}
                  isAdmin={isAdmin === true}
                  accountActive={accountActive}
                />
              ))}
            </div>
          )}
        </CardContent>
      </Card>

      {activeMemberships.length > 0 && (
        <Card>
          <CardHeader>
            <CardTitle className="flex items-center gap-2 text-base">
              <Check className="h-4 w-4 text-primary" />
              My groups ({activeMemberships.length})
            </CardTitle>
          </CardHeader>
          <CardContent className="space-y-2">
            {activeMemberships.map(([groupId]) => {
              const group = (groups ?? []).find((g) => g.id === groupId);
              if (!group) return null;
              return (
                <div
                  key={groupId}
                  className="flex items-center justify-between rounded-md border px-3 py-2 text-sm"
                >
                  <span className="font-medium">{group.name}</span>
                  <Badge className="border-emerald-500/20 bg-emerald-500/10 text-emerald-600 hover:bg-emerald-500/20 dark:text-emerald-400">
                    <Award className="h-3 w-3" /> Member
                  </Badge>
                </div>
              );
            })}
          </CardContent>
        </Card>
      )}

      <PendingRequestsCard isAdmin={isAdmin === true} />

      <LeaderboardCard
        showScores={isAdmin === true}
        isLoading={memberLoading}
      />
    </div>
  );
}

function GroupCard({
  group,
  membershipStatus,
  ownScore,
  isAdmin,
  accountActive,
}: {
  group: Group;
  membershipStatus: MembershipStatus | null;
  ownScore: number;
  isAdmin: boolean;
  accountActive: boolean;
}) {
  const joinRequest = useRequestToJoinGroup();
  const isMember = membershipStatus === "active";
  const isPending = membershipStatus === "pending";
  const isRejected = membershipStatus === "rejected";
  const adminOnly = group.admin_only && !isAdmin;
  const meetsBar =
    group.min_standing_score == null || ownScore >= group.min_standing_score;
  const locked = adminOnly || !accountActive || !meetsBar;

  return (
    <div className="rounded-lg border p-4 text-sm">
      <div className="flex items-start justify-between gap-2">
        <p className="font-medium">{group.name}</p>
        {isMember ? (
          <Badge className="gap-1 border-emerald-500/20 bg-emerald-500/10 text-emerald-600 hover:bg-emerald-500/20 dark:text-emerald-400">
            <Award className="h-3 w-3" /> Member
          </Badge>
        ) : isPending ? (
          <Badge
            variant="outline"
            className="gap-1 border-amber-500/20 bg-amber-500/10 text-amber-600 dark:text-amber-400"
          >
            <Loader2 className="h-3 w-3" /> Waiting for review
          </Badge>
        ) : isRejected ? (
          <Badge
            variant="outline"
            className="gap-1 border-destructive/20 bg-destructive/10 text-destructive"
          >
            <Lock className="h-3 w-3" /> Request declined
          </Badge>
        ) : (
          <Badge variant="outline" className="gap-1 text-[10px]">
            <LockOpen className="h-3 w-3" /> Not a member
          </Badge>
        )}
      </div>
      {group.description && (
        <p className="mt-1 text-xs text-muted-foreground">
          {group.description}
        </p>
      )}
      {group.min_standing_score != null && (
        <p className="mt-1 text-xs text-muted-foreground">
          Standing bar: {group.min_standing_score.toLocaleString()}
          {meetsBar ? " · you meet it" : " · not met yet"}
        </p>
      )}
      {!isMember && !isPending && (
        <Button
          size="sm"
          variant="outline"
          className="mt-3 w-full"
          disabled={locked || joinRequest.isPending}
          onClick={() =>
            joinRequest.mutate({
              groupId: group.id,
            })
          }
        >
          {joinRequest.isPending ? (
            <Loader2 className="h-4 w-4 animate-spin" />
          ) : locked ? (
            <Lock className="h-4 w-4" />
          ) : null}
          {adminOnly
            ? "Admins only"
            : !accountActive
              ? "Locked — account not active"
              : !meetsBar
                ? "Standing bar not met"
                : isRejected
                  ? "Request to Join again"
                  : "Request to Join"}
        </Button>
      )}
    </div>
  );
}

/** Admin-only queue of pending join requests (approve / reject). */
function PendingRequestsCard({ isAdmin }: { isAdmin: boolean }) {
  const { data: pending, isLoading } = usePendingGroupMemberships();
  const decide = useDecideGroupMembership();

  if (!isAdmin) return null;

  return (
    <Card>
      <CardHeader>
        <CardTitle className="flex items-center gap-2 text-base">
          <Users className="h-4 w-4 text-primary" />
          Join requests awaiting review
        </CardTitle>
      </CardHeader>
      <CardContent className="space-y-2">
        {isLoading ? (
          <Skeleton className="h-16 w-full" />
        ) : (pending ?? []).length === 0 ? (
          <p className="text-xs text-muted-foreground">
            No pending join requests.
          </p>
        ) : (
          (pending ?? []).map((p) => (
            <div
              key={p.id}
              className="flex flex-wrap items-center justify-between gap-2 rounded-md border px-3 py-2 text-sm"
            >
              <div className="min-w-0">
                <p className="truncate font-medium">
                  {p.requester_name || p.requester_email || "Member"} →{" "}
                  {p.group_name || "Group"}
                </p>
                <p className="text-xs text-muted-foreground">
                  requested {new Date(p.created_at).toLocaleDateString()}
                </p>
              </div>
              <div className="flex gap-1.5">
                <Button
                  size="sm"
                  variant="outline"
                  disabled={decide.isPending}
                  onClick={() =>
                    decide.mutate({
                      membershipId: p.id,
                      action: "approve",
                    })
                  }
                >
                  <Check className="h-3.5 w-3.5" /> Approve
                </Button>
                <Button
                  size="sm"
                  variant="outline"
                  disabled={decide.isPending}
                  className="border-destructive/20 text-destructive hover:bg-destructive/10"
                  onClick={() =>
                    decide.mutate({
                      membershipId: p.id,
                      action: "reject",
                    })
                  }
                >
                  <X className="h-3.5 w-3.5" /> Reject
                </Button>
              </div>
            </div>
          ))
        )}
      </CardContent>
    </Card>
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
