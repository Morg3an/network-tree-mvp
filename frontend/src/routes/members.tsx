// frontend/src/routes/members.tsx

import { createFileRoute } from "@tanstack/react-router";
import { Loader2, ShieldAlert, UserCheck, Users, Gavel } from "lucide-react";
import { toast } from "sonner";
import { requireAdmin } from "@/lib/route-guards";
import { AppShell } from "@/components/layout/AppShell";
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { Skeleton } from "@/components/ui/skeleton";
import {
  useAdminMembers,
  useActivateMember,
  useOpenSanctions,
  useSuspendMember,
  useReactivateMember,
  useDecideSanction,
  useRevokeMember,
} from "@/hooks/use-members";
import type { Member } from "@/types/database";

export const Route = createFileRoute("/members")({
  beforeLoad: () => requireAdmin(),
  head: () => ({
    meta: [
      { title: "Members — Network Tree" },
      {
        name: "description",
        content:
          "Review members: activations, open sanctions, and status lifecycle.",
      },
      { property: "og:title", content: "Members — Network Tree" },
      {
        property: "og:description",
        content:
          "Review members: activations, open sanctions, and status lifecycle.",
      },
    ],
  }),
  component: () => (
    <AppShell title="Members">
      <Members />
    </AppShell>
  ),
});

const statusBadge = (status: string) => {
  switch (status) {
    case "active":
      return {
        variant: "default" as const,
        className: "bg-emerald-500/10 text-emerald-500 border-emerald-500/20",
      };
    case "pending":
      return {
        variant: "secondary" as const,
        className: "bg-amber-500/10 text-amber-500 border-amber-500/20",
      };
    case "suspended":
      return {
        variant: "secondary" as const,
        className: "bg-red-500/10 text-red-500 border-red-500/20",
      };
    default:
      return { variant: "outline" as const, className: "" };
  }
};

/** Lifecycle reasons need substance; the RPCs enforce ≥10 characters too. */
const askReason = (prompt: string): string | null => {
  const input = window.prompt(prompt);
  if (input === null) return null;
  if (input.trim().length < 10) {
    toast.error("Please give a reason of at least 10 characters.");
    return null;
  }
  return input.trim();
};

function Members() {
  const { data: members, isLoading, error } = useAdminMembers();
  const { data: sanctions, isLoading: sanctionsLoading } = useOpenSanctions();

  if (error) {
    return (
      <div className="max-w-2xl">
        <div className="flex items-center gap-2 rounded-lg border border-destructive/20 bg-destructive/10 p-4 text-sm text-destructive">
          <ShieldAlert className="h-4 w-4" />
          <span>
            We couldn't load the member list. Please try again shortly.
          </span>
        </div>
      </div>
    );
  }

  const pending = (members ?? []).filter((m) => m.status === "pending");
  const others = (members ?? []).filter((m) => m.status !== "pending");
  const memberName = (id: string) => {
    const m = (members ?? []).find((mm) => mm.id === id);
    return (
      (m?.metadata?.full_name as string | undefined) ||
      (m?.metadata?.email as string | undefined) ||
      id.slice(0, 8)
    );
  };

  return (
    <div className="max-w-2xl space-y-4">
      <h1 className="text-2xl font-semibold tracking-tight">Members</h1>

      <Card>
        <CardHeader>
          <CardTitle className="flex items-center gap-2 text-base">
            <UserCheck className="h-4 w-4 text-primary" />
            Pending activation ({pending.length})
          </CardTitle>
          <CardDescription>
            Joined via invitation but not yet active — they cannot see value
            events, form backing, or be backed until activated.
          </CardDescription>
        </CardHeader>
        <CardContent className="space-y-2">
          {isLoading ? (
            <Skeleton className="h-16 w-full" />
          ) : pending.length === 0 ? (
            <p className="text-sm text-muted-foreground">No pending members.</p>
          ) : (
            pending.map((m) => <MemberRow key={m.id} member={m} />)
          )}
        </CardContent>
      </Card>

      <Card>
        <CardHeader>
          <CardTitle className="flex items-center gap-2 text-base">
            <Gavel className="h-4 w-4 text-amber-500" />
            Open sanctions ({sanctions?.length ?? 0})
          </CardTitle>
          <CardDescription>
            Raised by members against others. Maker-checker: the raiser cannot
            suspend on their own flag, and a second admin decides it.
          </CardDescription>
        </CardHeader>
        <CardContent className="space-y-2">
          {sanctionsLoading ? (
            <Skeleton className="h-16 w-full" />
          ) : !sanctions || sanctions.length === 0 ? (
            <p className="text-sm text-muted-foreground">No open sanctions.</p>
          ) : (
            sanctions.map((s) => (
              <SanctionRow
                key={s.sanction_id}
                sanction={s}
                memberName={memberName(s.member_id)}
              />
            ))
          )}
        </CardContent>
      </Card>

      <Card>
        <CardHeader>
          <CardTitle className="flex items-center gap-2 text-base">
            <Users className="h-4 w-4 text-primary" />
            All members ({others.length})
          </CardTitle>
          <CardDescription>
            Every network participant and their current status. Suspension and
            reactivation must come from different admins (maker-checker).
          </CardDescription>
        </CardHeader>
        <CardContent className="space-y-2">
          {isLoading ? (
            <Skeleton className="h-16 w-full" />
          ) : others.length === 0 ? (
            <p className="text-sm text-muted-foreground">No members yet.</p>
          ) : (
            others.map((m) => <MemberRow key={m.id} member={m} />)
          )}
        </CardContent>
      </Card>
    </div>
  );
}

function SanctionRow({
  sanction,
  memberName,
}: {
  sanction: {
    sanction_id: string;
    reason: string;
    raised_by: string;
    raised_at: string;
  };
  memberName: string;
}) {
  const decide = useDecideSanction();

  return (
    <div className="rounded-md border border-amber-500/30 bg-amber-500/5 px-3 py-2 text-sm">
      <div className="flex items-start justify-between gap-3">
        <div className="min-w-0">
          <p className="truncate font-medium">Against: {memberName}</p>
          <p className="mt-0.5 text-xs text-muted-foreground">
            {sanction.reason}{" "}
            <span className="whitespace-nowrap">
              · raised {new Date(sanction.raised_at).toLocaleDateString()}
            </span>
          </p>
        </div>
        <div className="flex shrink-0 items-center gap-2">
          <Button
            size="sm"
            variant="outline"
            disabled={decide.isPending}
            onClick={() =>
              decide.mutate({ sanctionId: sanction.sanction_id, uphold: true })
            }
          >
            Uphold
          </Button>
          <Button
            size="sm"
            variant="ghost"
            disabled={decide.isPending}
            onClick={() =>
              decide.mutate({
                sanctionId: sanction.sanction_id,
                uphold: false,
              })
            }
          >
            Dismiss
          </Button>
        </div>
      </div>
    </div>
  );
}

function MemberRow({ member }: { member: Member }) {
  const activate = useActivateMember();
  const suspend = useSuspendMember();
  const reactivate = useReactivateMember();
  const revoke = useRevokeMember();
  const busy =
    activate.isPending ||
    suspend.isPending ||
    reactivate.isPending ||
    revoke.isPending;
  const badge = statusBadge(member.status);
  const name =
    (member.metadata?.full_name as string | undefined) ||
    (member.metadata?.email as string | undefined) ||
    member.id.slice(0, 8);

  const onSuspend = () => {
    const reason = askReason(
      `Reason for suspending ${name} (maker-checker applies if you raised their open sanction):`,
    );
    if (reason) suspend.mutate({ memberId: member.id, reason });
  };
  const onReactivate = () => {
    const note = askReason(`Note for reactivating ${name} (min 10 chars):`);
    if (!note) return;
    const reinstateShares = window.confirm(
      `Reinstate the reward points voided by ${name}'s latest suspension? OK = reinstate, Cancel = leave them voided.`,
    );
    reactivate.mutate({ memberId: member.id, note, reinstateShares });
  };
  const onRevoke = () => {
    if (
      !window.confirm(
        `Revoke ${name} permanently? This is terminal and cannot be undone.`,
      )
    ) {
      return;
    }
    const reason = askReason(`Reason for revoking ${name}:`);
    if (reason) revoke.mutate({ memberId: member.id, reason });
  };

  return (
    <div className="flex items-center justify-between gap-3 rounded-md border px-3 py-2 text-sm">
      <div className="min-w-0">
        <p className="truncate font-medium">{name}</p>
        <p className="text-xs text-muted-foreground">
          joined {new Date(member.created_at).toLocaleDateString()}
          {" · "}
          standing {Number(member.standing_score).toLocaleString()}
        </p>
      </div>
      <div className="flex items-center gap-2">
        <Badge variant={badge.variant} className={badge.className}>
          {member.status}
        </Badge>
        {member.status === "pending" && (
          <Button
            size="sm"
            variant="outline"
            disabled={busy}
            onClick={() =>
              activate.mutate(member.id, {
                onError: (err: Error) =>
                  toast.error(err.message || "Activation failed."),
              })
            }
          >
            {activate.isPending ? (
              <Loader2 className="h-3.5 w-3.5 animate-spin" />
            ) : null}
            Activate
          </Button>
        )}
        {member.status === "active" && (
          <Button
            size="sm"
            variant="outline"
            disabled={busy}
            onClick={onSuspend}
            title="Suspension requires an admin other than a sanction raiser"
          >
            Suspend
          </Button>
        )}
        {member.status === "suspended" && (
          <>
            <Button
              size="sm"
              variant="outline"
              disabled={busy}
              onClick={onReactivate}
              title="Reactivation requires an admin other than the suspender"
            >
              Reactivate
            </Button>
            <Button
              size="sm"
              variant="ghost"
              className="text-destructive"
              disabled={busy}
              onClick={onRevoke}
            >
              Revoke
            </Button>
          </>
        )}
      </div>
    </div>
  );
}
