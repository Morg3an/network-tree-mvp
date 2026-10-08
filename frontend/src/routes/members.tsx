// frontend/src/routes/members.tsx

import { createFileRoute } from "@tanstack/react-router";
import { Loader2, ShieldAlert, UserCheck, Users } from "lucide-react";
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
import { useAdminMembers, useActivateMember } from "@/hooks/use-members";
import type { Member } from "@/types/database";

export const Route = createFileRoute("/members")({
  beforeLoad: () => requireAdmin(),
  head: () => ({
    meta: [
      { title: "Members — Network Tree" },
      {
        name: "description",
        content: "Review pending members and activate network participants.",
      },
      { property: "og:title", content: "Members — Network Tree" },
      {
        property: "og:description",
        content: "Review pending members and activate network participants.",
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

function Members() {
  const { data: members, isLoading, error } = useAdminMembers();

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
            <Users className="h-4 w-4 text-primary" />
            All members ({others.length})
          </CardTitle>
          <CardDescription>
            Every network participant and their current status.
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

function MemberRow({ member }: { member: Member }) {
  const activate = useActivateMember();
  const badge = statusBadge(member.status);
  const name =
    (member.metadata?.full_name as string | undefined) ||
    (member.metadata?.email as string | undefined) ||
    member.id.slice(0, 8);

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
            disabled={activate.isPending}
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
      </div>
    </div>
  );
}
