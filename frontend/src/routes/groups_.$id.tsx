// frontend/src/routes/groups_.$id.tsx
//
// One group (GET /v1/groups/:id): an Overview with its rules and code of
// conduct, join / accept / leave, and an invite form for leads and admins;
// plus Discussion, Events and Members tabs for admins and the group's active
// members (the RPCs refuse everyone else). Unlisted groups open by link.
// `groups_` keeps this page out of the /groups layout.

import { useState } from "react";
import { createFileRoute, Link } from "@tanstack/react-router";
import { ArrowLeft, Crown, Loader2, Mail, ShieldAlert } from "lucide-react";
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
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { ConductDialog } from "@/components/groups/ConductDialog";
import { GroupDiscussion } from "@/components/groups/GroupDiscussion";
import { GroupEvents } from "@/components/groups/GroupEvents";
import { GroupMembersTab } from "@/components/groups/GroupMembersTab";
import { useCurrentMember, useIsAdmin } from "@/hooks/use-member";
import {
  useGroup,
  useInviteToGroup,
  useLeaveGroup,
  useRequestToJoinGroup,
  type Group,
  type GroupMembershipRow,
} from "@/hooks/use-groups";

export const Route = createFileRoute("/groups_/$id")({
  beforeLoad: () => requireAuth(),
  head: () => ({ meta: [{ title: "Group — Network Tree" }] }),
  component: () => (
    <AppShell title="Groups">
      <GroupPage />
    </AppShell>
  ),
});

const JOIN_POLICY_TEXT: Record<Group["join_policy"], string> = {
  open: "Open: eligible members join at once.",
  request: "By request: a group lead or an administrator approves.",
  invite: "By invitation from a group lead or an administrator.",
};

function GroupPage() {
  const { id } = Route.useParams();
  const { data: isAdmin } = useIsAdmin();
  const { data: detail, error } = useGroup(id);

  const admin = isAdmin === true;
  const group = detail?.group;
  const membership = detail?.membership ?? null;
  const isMember = membership?.status === "active";
  const isLead = isMember && membership?.role === "lead";
  const canManage = admin || isLead;
  const insider = admin || isMember;
  const conductOk =
    !group ||
    group.conduct_text == null ||
    membership?.conduct_version_accepted === group.conduct_version;

  const postBlocked = !group
    ? null
    : !isMember
      ? "Join the group to post in its discussion."
      : group.archived_at
        ? "This group is archived; its discussion is read-only."
        : group.posting_policy === "leads" && !isLead && !admin
          ? "Only this group's leads can post here."
          : !conductOk
            ? "Accept the current code of conduct on the Overview tab to post."
            : null;
  const answerBlocked = !isMember
    ? "Only members of this group answer its events."
    : !conductOk
      ? "Accept the current code of conduct on the Overview tab to answer events."
      : null;

  return (
    <div className="max-w-3xl space-y-6">
      <Link
        to="/groups"
        className="inline-flex items-center gap-1 text-sm text-muted-foreground hover:text-foreground"
      >
        <ArrowLeft className="h-4 w-4" /> All groups
      </Link>

      {error ? (
        <p className="text-sm text-destructive">{error.message}</p>
      ) : detail === undefined ? (
        <Skeleton className="h-32 w-full" />
      ) : !group ? (
        <div className="flex items-center gap-2 rounded-lg border p-4 text-sm text-muted-foreground">
          <ShieldAlert className="h-4 w-4" />
          This group does not exist or is not visible to you.
        </div>
      ) : (
        <>
          <div className="space-y-2">
            <div className="flex flex-wrap items-center gap-2">
              <h1 className="text-2xl font-semibold tracking-tight">
                {group.name}
              </h1>
              {group.archived_at && <Badge variant="outline">Archived</Badge>}
              {group.admin_only && (
                <Badge variant="outline">Administrators only</Badge>
              )}
              {group.visibility === "unlisted" && (
                <Badge variant="outline">Unlisted</Badge>
              )}
              {isLead && (
                <Badge variant="outline" className="gap-1">
                  <Crown className="h-3 w-3" /> You lead this group
                </Badge>
              )}
            </div>
            {group.description && (
              <p className="text-sm text-muted-foreground">
                {group.description}
              </p>
            )}
          </div>

          <Tabs defaultValue="overview">
            <TabsList>
              <TabsTrigger value="overview">Overview</TabsTrigger>
              {insider && (
                <TabsTrigger value="discussion">Discussion</TabsTrigger>
              )}
              {insider && <TabsTrigger value="events">Events</TabsTrigger>}
              {insider && <TabsTrigger value="members">Members</TabsTrigger>}
            </TabsList>

            <TabsContent value="overview" className="space-y-4 pt-2">
              <Overview
                group={group}
                membership={membership}
                admin={admin}
                canManage={canManage}
              />
            </TabsContent>
            {insider && (
              <TabsContent value="discussion" className="pt-2">
                <GroupDiscussion
                  groupId={group.id}
                  blockedReason={postBlocked}
                />
              </TabsContent>
            )}
            {insider && (
              <TabsContent value="events" className="pt-2">
                <GroupEvents
                  groupId={group.id}
                  groupName={group.name}
                  canAnswer={answerBlocked === null}
                  answerBlockedReason={answerBlocked}
                />
              </TabsContent>
            )}
            {insider && (
              <TabsContent value="members" className="pt-2">
                <GroupMembersTab groupId={group.id} admin={admin} />
              </TabsContent>
            )}
          </Tabs>
        </>
      )}
    </div>
  );
}

function Overview({
  group,
  membership,
  admin,
  canManage,
}: {
  group: Group;
  membership: GroupMembershipRow | null;
  admin: boolean;
  canManage: boolean;
}) {
  const { data: member } = useCurrentMember();
  const join = useRequestToJoinGroup();
  const leave = useLeaveGroup();
  const [reading, setReading] = useState(false);
  const [confirmLeave, setConfirmLeave] = useState(false);
  const status = membership?.status ?? null;
  const active = status === "active";
  const invited = status === "invited";
  const pending = status === "pending";
  const accountActive = member?.status === "active";
  const full =
    group.capacity != null &&
    group.member_count != null &&
    group.member_count >= group.capacity;
  const conductStale =
    active &&
    group.conduct_text != null &&
    membership?.conduct_version_accepted !== group.conduct_version;
  const canJoin =
    accountActive &&
    !active &&
    !pending &&
    !group.archived_at &&
    (invited || group.join_policy !== "invite") &&
    (!group.admin_only || admin);
  const joinsAtOnce =
    invited || (group.join_policy === "open" && !full && status !== "removed");

  const onJoin = () =>
    group.conduct_text != null
      ? setReading(true)
      : join.mutate({ groupId: group.id });

  return (
    <>
      <Card>
        <CardHeader>
          <CardTitle className="text-base">Rules</CardTitle>
          <CardDescription>
            Set by administrators. Groups earn no reward points and do not
            change your standing.
          </CardDescription>
        </CardHeader>
        <CardContent className="space-y-1 text-sm">
          <p>{JOIN_POLICY_TEXT[group.join_policy]}</p>
          <p>
            {group.member_count != null &&
              `${group.member_count} member${group.member_count === 1 ? "" : "s"}`}
            {group.capacity != null && ` of at most ${group.capacity}`}
            {full && " (full: new requests wait for a place)"}
          </p>
          <p>
            {group.min_standing_score == null
              ? "No standing requirement."
              : `Needs standing ${group.min_standing_score.toLocaleString()} to join.`}
          </p>
          <p>
            {group.posting_policy === "members"
              ? "Every member may post in the discussion."
              : "Only leads and administrators post; members read and report."}
          </p>
        </CardContent>
      </Card>

      {group.conduct_text != null && (
        <Card>
          <CardHeader>
            <CardTitle className="text-base">Code of conduct</CardTitle>
            <CardDescription>
              Version {group.conduct_version}
              {active &&
                (conductStale
                  ? ". It changed since you accepted it."
                  : ". You accepted this version.")}
            </CardDescription>
          </CardHeader>
          <CardContent className="space-y-3">
            <p className="whitespace-pre-wrap text-sm">{group.conduct_text}</p>
            {conductStale && (
              <Button size="sm" onClick={() => setReading(true)}>
                Accept the new version
              </Button>
            )}
          </CardContent>
        </Card>
      )}

      <div className="flex flex-wrap items-center gap-2">
        {canJoin && (
          <Button size="sm" disabled={join.isPending} onClick={onJoin}>
            {join.isPending && <Loader2 className="h-4 w-4 animate-spin" />}
            {invited
              ? "Accept invitation"
              : joinsAtOnce
                ? "Join"
                : "Request to join"}
          </Button>
        )}
        {pending && (
          <span className="text-sm text-muted-foreground">
            Your request is waiting for a lead or an administrator.
          </span>
        )}
        {(active || pending || invited) &&
          (confirmLeave ? (
            <>
              <Button
                size="sm"
                variant="outline"
                className="border-destructive/20 text-destructive hover:bg-destructive/10"
                disabled={leave.isPending}
                onClick={() =>
                  leave.mutate(
                    { groupId: group.id },
                    { onSettled: () => setConfirmLeave(false) },
                  )
                }
              >
                Confirm
              </Button>
              <Button
                size="sm"
                variant="ghost"
                onClick={() => setConfirmLeave(false)}
              >
                Cancel
              </Button>
            </>
          ) : (
            <Button
              size="sm"
              variant="outline"
              onClick={() => setConfirmLeave(true)}
            >
              {active
                ? "Leave group"
                : invited
                  ? "Decline invitation"
                  : "Withdraw request"}
            </Button>
          ))}
        {(status === "rejected" || status === "removed") &&
          membership?.decided_reason && (
            <span className="text-xs text-muted-foreground">
              Reason: {membership.decided_reason}
            </span>
          )}
      </div>

      {canManage && !group.archived_at && <InviteCard groupId={group.id} />}

      {group.conduct_text != null && (
        <ConductDialog
          group={group}
          open={reading}
          onOpenChange={setReading}
          actionLabel={
            active
              ? "Accept"
              : joinsAtOnce
                ? "Accept and join"
                : "Accept and request"
          }
        />
      )}
    </>
  );
}

function InviteCard({ groupId }: { groupId: string }) {
  const invite = useInviteToGroup();
  const [email, setEmail] = useState("");

  return (
    <Card>
      <CardHeader>
        <CardTitle className="flex items-center gap-2 text-base">
          <Mail className="h-4 w-4 text-primary" />
          Invite a member
        </CardTitle>
        <CardDescription>
          Enter the e-mail address of an active member. They accept or decline
          on their Groups page. An invitation counts as your approval.
        </CardDescription>
      </CardHeader>
      <CardContent>
        <form
          className="flex flex-wrap gap-2"
          onSubmit={(e) => {
            e.preventDefault();
            if (!email.trim()) return;
            invite.mutate(
              { groupId, email },
              { onSuccess: () => setEmail("") },
            );
          }}
        >
          <Input
            type="email"
            aria-label="Member e-mail"
            className="min-w-0 flex-1"
            maxLength={254}
            value={email}
            onChange={(e) => setEmail(e.target.value)}
          />
          <Button
            type="submit"
            size="sm"
            disabled={invite.isPending || email.trim() === ""}
          >
            {invite.isPending && <Loader2 className="h-4 w-4 animate-spin" />}
            Invite
          </Button>
        </form>
      </CardContent>
    </Card>
  );
}
