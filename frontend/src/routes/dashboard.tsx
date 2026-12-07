// frontend/src/routes/dashboard.tsx

import { createFileRoute } from "@tanstack/react-router";
import {
  BadgeCheck,
  TrendingUp,
  Activity,
  Clock,
  ShieldAlert,
  Users,
  GitBranch,
} from "lucide-react";
import { requireAuth } from "@/lib/route-guards";
import { AppShell } from "@/components/layout/AppShell";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Skeleton } from "@/components/ui/skeleton";
import { Badge } from "@/components/ui/badge";
import { RedeemStandingPanel } from "@/components/redeem/RedeemStandingPanel";
import {
  useCurrentMember,
  useMyIdentitySignals,
  useIsAdmin,
  useActiveRules,
} from "@/hooks/use-member";
import { useActiveInviteeCounts } from "@/hooks/use-network";
import { useMyRewards } from "@/hooks/use-rewards";
import { useDashboardSummary } from "@/hooks/use-dashboard";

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
  const { data: rules } = useActiveRules();
  const currencyDefault = (rules?.["currency_default"] as string) ?? "KES";

  const status = (member?.status ?? "").toLowerCase();
  const label = status ? status.charAt(0).toUpperCase() + status.slice(1) : "—";
  // Admin-ness comes from the is_admin() RPC (member_role data, S1) —
  // never from member.metadata, where the role key is dead data now.
  const { data: isAdmin } = useIsAdmin();
  const { data: dashboardSummary } = useDashboardSummary();
  const displayedStanding =
    isAdmin && dashboardSummary?.global_confirmed_standing != null
      ? dashboardSummary.global_confirmed_standing
      : member?.standing_score;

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

      {status === "pending" && (
        <div className="flex items-start gap-3 rounded-lg border border-amber-500/30 bg-amber-500/5 p-4 text-sm">
          <ShieldAlert className="mt-0.5 h-4 w-4 shrink-0 text-amber-500" />
          <div className="space-y-1">
            <p className="font-medium">
              Your account has been created and is awaiting administrator review
              for activation.
            </p>
            <p className="text-muted-foreground">
              You can look around now. Submitting opportunities, inviting
              members and requesting payouts unlock once an administrator
              activates your account.
            </p>
          </div>
        </div>
      )}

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
              {isAdmin ? "Global standing" : "Standing Score"}
            </CardTitle>
            <TrendingUp className="h-4 w-4 text-primary" />
          </CardHeader>
          <CardContent>
            {isLoading ? (
              <Skeleton className="h-10 w-24" />
            ) : (
              <p className="text-4xl font-semibold tabular-nums">
                {displayedStanding != null
                  ? Number(displayedStanding).toLocaleString()
                  : "—"}{" "}
                <span className="text-base font-normal text-muted-foreground">
                  {currencyDefault}
                </span>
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

      {/* Network + standing composition stats (Phase 2 grid). */}
      <NetworkStatsGrid
        currency={currencyDefault}
        pendingForecast={
          isAdmin
            ? (dashboardSummary?.global_pending_forecast ?? 0)
            : (dashboardSummary?.personal_pending_forecast ?? 0)
        }
      />

      {/* Redeem Standing module (Phase 2): liquid standing → fiat payout. */}
      <RedeemStandingPanel />
    </div>
  );
}

/**
 * Stats grid: active invitees (L1) and the L1 vs L2 composition of the
 * caller's reward contributions, derived from the server-side network RPC
 * and the my_rewards view. In admin scope the network rows are global.
 */
function NetworkStatsGrid({
  currency,
  pendingForecast,
}: {
  currency: string;
  pendingForecast: number;
}) {
  const { data: rewards, isLoading: rewardsLoading } = useMyRewards();
  const {
    directCount,
    activeInvitees,
    downstreamCount,
    directInviteeNames,
    isLoading: networkLoading,
  } = useActiveInviteeCounts();

  const incoming = (rewards ?? []).filter((r) => r.incoming);
  const l1Total = incoming
    .filter((r) => r.level === 1)
    .reduce((acc, r) => acc + Number(r.amount), 0);
  const l2Total = incoming
    .filter((r) => r.level === 2)
    .reduce((acc, r) => acc + Number(r.amount), 0);

  return (
    <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-5">
      <Card>
        <CardHeader className="flex flex-row items-center justify-between pb-2">
          <CardTitle className="text-sm font-medium text-muted-foreground">
            Direct invitees
          </CardTitle>
          <Users className="h-4 w-4 text-primary" />
        </CardHeader>
        <CardContent>
          {networkLoading ? (
            <Skeleton className="h-8 w-16" />
          ) : (
            <p className="text-2xl font-semibold tabular-nums">{directCount}</p>
          )}
          <p className="text-xs text-muted-foreground">
            {directInviteeNames.length > 0
              ? directInviteeNames.join(", ")
              : `${activeInvitees} active`}
          </p>
        </CardContent>
      </Card>

      <Card>
        <CardHeader className="flex flex-row items-center justify-between pb-2">
          <CardTitle className="text-sm font-medium text-muted-foreground">
            Downstream (L2)
          </CardTitle>
          <GitBranch className="h-4 w-4 text-primary" />
        </CardHeader>
        <CardContent>
          {networkLoading ? (
            <Skeleton className="h-8 w-16" />
          ) : (
            <p className="text-2xl font-semibold tabular-nums">
              {downstreamCount}
            </p>
          )}
          <p className="text-xs text-muted-foreground">two levels deep</p>
        </CardContent>
      </Card>

      <Card>
        <CardHeader className="flex flex-row items-center justify-between pb-2">
          <CardTitle className="text-sm font-medium text-muted-foreground">
            L1 contributions
          </CardTitle>
          <Activity className="h-4 w-4 text-primary" />
        </CardHeader>
        <CardContent>
          {rewardsLoading ? (
            <Skeleton className="h-8 w-20" />
          ) : (
            <p className="text-2xl font-semibold tabular-nums">
              {Math.round(l1Total).toLocaleString()}{" "}
              <span className="text-xs font-normal text-muted-foreground">
                {currency}
              </span>
            </p>
          )}
        </CardContent>
      </Card>

      <Card>
        <CardHeader className="flex flex-row items-center justify-between pb-2">
          <CardTitle className="text-sm font-medium text-muted-foreground">
            L2 contributions
          </CardTitle>
          <Activity className="h-4 w-4 text-primary" />
        </CardHeader>
        <CardContent>
          {rewardsLoading ? (
            <Skeleton className="h-8 w-20" />
          ) : (
            <p className="text-2xl font-semibold tabular-nums">
              {Math.round(l2Total).toLocaleString()}{" "}
              <span className="text-xs font-normal text-muted-foreground">
                {currency}
              </span>
            </p>
          )}
        </CardContent>
      </Card>

      <Card>
        <CardHeader className="flex flex-row items-center justify-between pb-2">
          <CardTitle className="text-sm font-medium text-muted-foreground">
            Awaiting co-signer
          </CardTitle>
          <Clock className="h-4 w-4 text-amber-500" />
        </CardHeader>
        <CardContent>
          <p className="text-2xl font-semibold tabular-nums">
            {Math.round(pendingForecast).toLocaleString()}{" "}
            <span className="text-xs font-normal text-muted-foreground">
              {currency}
            </span>
          </p>
          <p className="text-xs text-muted-foreground">
            forecast · not counted
          </p>
        </CardContent>
      </Card>
    </div>
  );
}
