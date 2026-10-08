// frontend/src/routes/dashboard.tsx

import { createFileRoute } from "@tanstack/react-router";
import { BadgeCheck, TrendingUp, Activity, ShieldAlert } from "lucide-react";
import { requireAuth } from "@/lib/route-guards";
import { AppShell } from "@/components/layout/AppShell";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Skeleton } from "@/components/ui/skeleton";
import { Badge } from "@/components/ui/badge";
import { useCurrentMember, useMyIdentitySignals } from "@/hooks/use-member";

export const Route = createFileRoute("/dashboard")({
  beforeLoad: () => requireAuth(),
  head: () => ({
    meta: [
      { title: "Overview — Network Tree" },
      {
        name: "description",
        content: "Your Network Tree standing score and account status.",
      },
      { property: "og:title", content: "Overview — Network Tree" },
      {
        property: "og:description",
        content: "Your Network Tree standing score and account status.",
      },
    ],
  }),
  component: () => (
    <AppShell title="Overview">
      <Overview />
    </AppShell>
  ),
});

function Overview() {
  const { data: member, isLoading, error } = useCurrentMember();
  const { data: signals } = useMyIdentitySignals();

  const status = (member?.status ?? "").toLowerCase();
  const label = status ? status.charAt(0).toUpperCase() + status.slice(1) : "—";
  const isAdmin = member?.metadata?.role === "admin";

  // "Verified" is now evidence-based (audit §4.3): the member has proven
  // email ownership AND has a mapped ERPNext contact — not just status text.
  const has = (s: string) => signals?.some((sig) => sig.signal === s) ?? false;
  const verified = has("email_verified") && has("erpnext_contact_mapped");

  return (
    <div className="max-w-4xl space-y-6">
      <div className="flex flex-wrap items-center gap-3">
        <h1 className="text-2xl font-semibold tracking-tight">Overview</h1>
        {status === "active" && verified && (
          <Badge className="gap-1 bg-emerald-500/10 text-emerald-500 hover:bg-emerald-500/20 border-emerald-500/20">
            <BadgeCheck className="h-3.5 w-3.5" /> Active Member · Verified
          </Badge>
        )}
        {status === "active" && !verified && (
          <Badge className="gap-1 bg-sky-500/10 text-sky-500 hover:bg-sky-500/20 border-sky-500/20">
            <BadgeCheck className="h-3.5 w-3.5" /> Active Member
          </Badge>
        )}
        {status === "pending" && (
          <Badge className="gap-1 bg-amber-500/10 text-amber-500 hover:bg-amber-500/20 border-amber-500/20">
            <ShieldAlert className="h-3.5 w-3.5" /> Pending Activation
          </Badge>
        )}
        {isAdmin && (
          <Badge
            variant="outline"
            className="gap-1 border-primary/30 text-primary"
          >
            Approver Role
          </Badge>
        )}
      </div>

      {error && (
        <div className="flex items-center gap-2 rounded-lg border border-destructive/20 bg-destructive/10 p-4 text-sm text-destructive">
          <ShieldAlert className="h-4 w-4" />
          <span>
            We couldn't load your member record. Please try again shortly.
          </span>
        </div>
      )}

      {!isLoading && !error && !member && (
        <p className="text-sm text-muted-foreground">
          No member record is linked to this account yet.
        </p>
      )}

      <div className="grid gap-4 sm:grid-cols-2">
        <Card>
          <CardHeader className="flex flex-row items-center justify-between pb-2">
            <CardTitle className="text-sm font-medium text-muted-foreground">
              Standing Score
            </CardTitle>
            <TrendingUp className="h-4 w-4 text-primary" />
          </CardHeader>
          <CardContent>
            {isLoading ? (
              <Skeleton className="h-10 w-24" />
            ) : (
              <p className="text-4xl font-semibold tabular-nums">
                {member?.standing_score != null
                  ? Number(member.standing_score).toLocaleString()
                  : "—"}
              </p>
            )}
          </CardContent>
        </Card>

        <Card>
          <CardHeader className="flex flex-row items-center justify-between pb-2">
            <CardTitle className="text-sm font-medium text-muted-foreground">
              Account Status
            </CardTitle>
            <Activity className="h-4 w-4 text-primary" />
          </CardHeader>
          <CardContent>
            {isLoading ? (
              <Skeleton className="h-10 w-28" />
            ) : (
              <p className="text-4xl font-semibold">{label}</p>
            )}
          </CardContent>
        </Card>
      </div>
    </div>
  );
}
