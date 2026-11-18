// frontend/src/routes/rewards.tsx
//
// Phase 2 Rewards: the wallet (server-computed available balance), cash-out
// modal with payout details, and the redemption history with status badges.
// Admins additionally see the payout queue: ALL pending requests arrive via
// RLS (redemption_select_admin policy), and lifecycle moves ride the
// process_redemption_request admin RPC — payouts themselves are fulfilled
// manually off-platform; the app tracks the request and ledger status only.

import { createFileRoute } from "@tanstack/react-router";
import {
  BadgeCheck,
  Banknote,
  Gift,
  History,
  Loader2,
  ShieldAlert,
  TrendingUp,
  Wallet,
} from "lucide-react";
import { useState } from "react";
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
import { Skeleton } from "@/components/ui/skeleton";
import { RedeemModal } from "@/components/redeem/RedeemModal";
import {
  useLiquidStanding,
  useAdminRedemptions,
  useMyRedemptions,
  useProcessRedemption,
  type RedemptionRow,
} from "@/hooks/use-redemptions";
import { useIsAdmin, useActiveRules } from "@/hooks/use-member";
import { useAdminMembers } from "@/hooks/use-members";
import { useMyRewards, type RewardRow } from "@/hooks/use-rewards";

export const Route = createFileRoute("/rewards")({
  beforeLoad: () => requireAuth(),
  head: () => ({
    meta: [
      { title: "Rewards — Network Tree" },
      {
        name: "description",
        content: "Your reward shares and the value events that spawned them.",
      },
      { property: "og:title", content: "Rewards — Network Tree" },
      {
        property: "og:description",
        content: "Your reward shares and the value events that spawned them.",
      },
    ],
  }),
  component: () => (
    <AppShell title="Rewards">
      <Rewards />
    </AppShell>
  ),
});

type CashRedemptionRule = {
  conversion_rate?: number;
  min_points?: number;
};

function Rewards() {
  const { data: rewards, isLoading, error } = useMyRewards();
  const { data: isAdmin } = useIsAdmin();
  const { data: rules } = useActiveRules();
  const defaultCurrency = (rules?.["currency_default"] as string) ?? "KES";

  const incoming = (rewards ?? []).filter((r) => r.incoming);
  const acted = (rewards ?? []).filter((r) => !r.incoming);

  return (
    <div className="max-w-3xl space-y-4">
      <h1 className="text-2xl font-semibold tracking-tight">Rewards</h1>

      <WalletCard currency={defaultCurrency} />

      {(isAdmin ?? false) && (
        <>
          <AdminPayoutQueue />
          <AdminRedemptionExplorer />
        </>
      )}

      <Card>
        <CardHeader>
          <CardTitle className="flex items-center gap-2 text-base">
            <Gift className="h-4 w-4 text-primary" />
            Shares received ({incoming.length})
          </CardTitle>
          <CardDescription>
            Rewards that stepped up the backing chain to you. Shares on events
            still awaiting the second sign-off are labelled accordingly.
          </CardDescription>
        </CardHeader>
        <CardContent className="space-y-2">
          {error && (
            <div className="flex items-center gap-2 rounded-lg border border-destructive/20 bg-destructive/10 p-4 text-sm text-destructive">
              <ShieldAlert className="h-4 w-4" />
              <span>{error.message}</span>
            </div>
          )}
          {isLoading ? (
            <Skeleton className="h-16 w-full" />
          ) : !error && incoming.length === 0 ? (
            <p className="text-sm text-muted-foreground">
              No shares received yet. Back members to step into their event
              rewards.
            </p>
          ) : (
            (incoming ?? []).map((r) => (
              <RewardRowCard
                key={r.reward_id}
                row={r}
                defaultCurrency={defaultCurrency}
              />
            ))
          )}
        </CardContent>
      </Card>

      <Card>
        <CardHeader>
          <CardTitle className="flex items-center gap-2 text-base">
            <TrendingUp className="h-4 w-4 text-primary" />
            Events you triggered ({acted.length})
          </CardTitle>
          <CardDescription>
            Value events recorded against you as the actor, and the shares they
            paid out.
          </CardDescription>
        </CardHeader>
        <CardContent className="space-y-2">
          {isLoading ? (
            <Skeleton className="h-16 w-full" />
          ) : acted.length === 0 ? (
            <p className="text-sm text-muted-foreground">
              No value events recorded with you as the actor yet.
            </p>
          ) : (
            acted.map((r) => (
              <RewardRowCard
                key={r.reward_id}
                row={r}
                defaultCurrency={defaultCurrency}
              />
            ))
          )}
        </CardContent>
      </Card>
    </div>
  );
}

/** Wallet: available balance + Cash Out opener + redemption history table. */
function WalletCard({ currency }: { currency: string }) {
  const { liquidStanding, isLoading, totalAccrued, pointsDeducted } =
    useLiquidStanding();
  const { data: rules } = useActiveRules();
  const { data: redemptions } = useMyRedemptions();
  const [open, setOpen] = useState(false);

  const cash = (rules?.["cash_redemption"] ??
    null) as CashRedemptionRule | null;
  const conversionRate = cash?.conversion_rate ?? null;
  const minPoints = cash?.min_points ?? 0;

  return (
    <>
      <Card>
        <CardHeader className="flex flex-row items-center justify-between pb-2">
          <CardTitle className="flex items-center gap-2 text-base">
            <Wallet className="h-4 w-4 text-primary" />
            Wallet
          </CardTitle>
          <BadgeCheck className="h-4 w-4 text-muted-foreground" />
        </CardHeader>
        <CardContent className="space-y-4">
          <div className="flex flex-wrap items-end justify-between gap-3">
            <div>
              <p className="text-xs text-muted-foreground">Available balance</p>
              {isLoading ? (
                <Skeleton className="mt-1 h-9 w-40" />
              ) : (
                <p className="text-3xl font-semibold tabular-nums">
                  {Math.round(liquidStanding).toLocaleString()}{" "}
                  <span className="text-base font-normal text-muted-foreground">
                    pts
                  </span>
                </p>
              )}
              <p className="mt-1 text-xs text-muted-foreground">
                {Math.round(totalAccrued).toLocaleString()} earned ·{" "}
                {Math.round(pointsDeducted).toLocaleString()} redeemed ·
                server-computed (payable shares − open or paid payouts)
              </p>
            </div>
            <Button onClick={() => setOpen(true)} disabled={isLoading}>
              <Banknote className="h-4 w-4" />
              Redeem Shares
            </Button>
          </div>

          <RedemptionHistory loading={isLoading} rows={redemptions ?? []} />
        </CardContent>
      </Card>

      <RedeemModal
        open={open}
        onOpenChange={setOpen}
        availableBalance={liquidStanding}
        minPoints={minPoints}
        conversionRate={conversionRate}
        currency={
          typeof rules?.["currency_default"] === "string"
            ? (rules["currency_default"] as string)
            : currency
        }
      />
    </>
  );
}

export function RedemptionHistory({
  loading,
  rows,
}: {
  loading: boolean;
  rows: NonNullable<ReturnType<typeof useMyRedemptions>["data"]>;
}) {
  if (loading) return <Skeleton className="h-10 w-full" />;

  if (rows.length === 0) {
    return (
      <p className="text-xs text-muted-foreground">
        No payout requests yet — the history of every redemption lands here.
      </p>
    );
  }

  return (
    <div className="space-y-2">
      <p className="text-xs font-medium text-muted-foreground">
        Redemption history
      </p>
      <div className="overflow-hidden rounded-lg border">
        <table className="w-full text-left text-xs">
          <thead className="bg-muted/50 text-muted-foreground">
            <tr>
              <th className="px-3 py-2 font-medium">Date</th>
              <th className="px-3 py-2 font-medium">Points</th>
              <th className="px-3 py-2 font-medium">Fiat value</th>
              <th className="px-3 py-2 font-medium">Payout to</th>
              <th className="px-3 py-2 text-right font-medium">Status</th>
            </tr>
          </thead>
          <tbody className="divide-y">
            {rows.map((r) => (
              <tr key={r.id}>
                <td className="px-3 py-2 whitespace-nowrap text-muted-foreground">
                  {new Date(r.created_at).toLocaleDateString()}
                </td>
                <td className="px-3 py-2 tabular-nums">
                  {r.points_deducted.toLocaleString()}
                </td>
                <td className="px-3 py-2 tabular-nums">
                  {r.fiat_value.toLocaleString(undefined, {
                    maximumFractionDigits: 4,
                  })}{" "}
                  {r.currency}
                </td>
                <td className="max-w-36 truncate px-3 py-2 text-muted-foreground">
                  {describePayout(r.metadata as Record<string, unknown>)}
                </td>
                <td className="px-3 py-2 text-right">
                  <StatusBadge status={r.status} />
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </div>
  );
}

function describePayout(metadata?: Record<string, unknown>): string {
  if (metadata?.method === "mpesa" && typeof metadata.phone === "string") {
    return `MPESA ${metadata.phone}`;
  }
  if (
    metadata?.method === "bank" &&
    typeof metadata.bank_name === "string" &&
    typeof metadata.account_number === "string"
  ) {
    return `${metadata.bank_name} · ${metadata.account_number}`;
  }
  return "— (details not provided)";
}

/** Status badge for the four lifecycle states (directive naming). */
export function StatusBadge({ status }: { status: string }) {
  const variant =
    status === "paid"
      ? "bg-emerald-500/10 text-emerald-500 border-emerald-500/20"
      : status === "rejected"
        ? "bg-destructive/10 text-destructive border-destructive/20"
        : status === "processing"
          ? "bg-sky-500/10 text-sky-500 border-sky-500/20"
          : "bg-amber-500/10 text-amber-500 border-amber-500/20";
  return (
    <Badge variant="outline" className={`text-[10px] uppercase ${variant}`}>
      {status}
    </Badge>
  );
}

/**
 * Admin payout queue: every pending redemption, with Mark paid / Rejected.
 * Scope arrives via RLS (admins read all rows); transitions ride the
 * admin-only process_redemption_request RPC.
 */
function AdminPayoutQueue() {
  const { data: redemptions, isLoading, error } = useAdminRedemptions();
  const processRedemption = useProcessRedemption();

  const pendingOrProcessing = (redemptions ?? []).filter(
    (r) => r.status === "pending" || r.status === "processing",
  );

  return (
    <Card>
      <CardHeader>
        <CardTitle className="flex items-center gap-2 text-base">
          <Banknote className="h-4 w-4 text-primary" />
          Payout queue (admin)
        </CardTitle>
        <CardDescription>
          Open redemption requests awaiting off-platform fulfillment. Marking
          paid finalizes the ledger entry; rejected releases the points back.
        </CardDescription>
      </CardHeader>
      <CardContent className="space-y-2">
        {error && (
          <div className="flex items-center gap-2 rounded-lg border border-destructive/20 bg-destructive/10 p-4 text-sm text-destructive">
            <ShieldAlert className="h-4 w-4" />
            <span>{error.message}</span>
          </div>
        )}
        {isLoading ? (
          <Skeleton className="h-16 w-full" />
        ) : pendingOrProcessing.length === 0 ? (
          <p className="text-xs text-muted-foreground">
            No open payout requests.
          </p>
        ) : (
          pendingOrProcessing.map((r) => (
            <div
              key={r.id}
              className="flex flex-wrap items-center justify-between gap-2 rounded-md border px-3 py-2 text-sm"
            >
              <div className="min-w-0">
                <p className="truncate font-medium tabular-nums">
                  {r.points_deducted.toLocaleString()} pts →{" "}
                  {r.fiat_value.toLocaleString(undefined, {
                    maximumFractionDigits: 4,
                  })}{" "}
                  {r.currency}
                </p>
                <p className="text-xs text-muted-foreground">
                  {describePayout(r.metadata as Record<string, unknown>)} ·
                  requested {new Date(r.created_at).toLocaleDateString()}
                  {r.status === "processing" ? " · in processing" : ""}
                </p>
              </div>
              <div className="flex gap-1.5">
                <Button
                  size="sm"
                  variant="outline"
                  disabled={processRedemption.isPending}
                  onClick={() =>
                    processRedemption.mutate({
                      requestId: r.id,
                      status: "paid",
                    })
                  }
                >
                  {processRedemption.isPending && (
                    <Loader2 className="h-3.5 w-3.5 animate-spin" />
                  )}
                  Mark paid
                </Button>
                <Button
                  size="sm"
                  variant="outline"
                  disabled={processRedemption.isPending}
                  className="border-destructive/20 text-destructive hover:bg-destructive/10"
                  onClick={() =>
                    processRedemption.mutate({
                      requestId: r.id,
                      status: "rejected",
                      reason: "Rejected from the admin payout queue",
                    })
                  }
                >
                  Reject
                </Button>
              </div>
            </div>
          ))
        )}
      </CardContent>
    </Card>
  );
}

/**
 * Admin Data Explorer: the FULL redemption ledger — every request in every
 * lifecycle state, with the requester resolved through the admin member read
 * (RLS keeps non-admins to their own row). Status filter chips scope the
 * view; nothing else is filtered server-side.
 */
const EXPLORER_FILTERS = [
  "all",
  "pending",
  "processing",
  "paid",
  "rejected",
] as const;

function AdminRedemptionExplorer() {
  const { data: redemptions, isLoading, error } = useAdminRedemptions();
  const { data: members, isLoading: membersLoading } = useAdminMembers();
  const [filter, setFilter] =
    useState<(typeof EXPLORER_FILTERS)[number]>("all");

  const memberNames = new Map<string, { name: string; email: string | null }>();
  for (const m of members ?? []) {
    memberNames.set(m.id, {
      name: m.metadata?.full_name ?? "Unnamed",
      email: m.metadata?.email ?? null,
    });
  }

  const rows = (redemptions ?? []).filter(
    (r) => filter === "all" || r.status === filter,
  );

  return (
    <Card>
      <CardHeader>
        <CardTitle className="flex items-center gap-2 text-base">
          <History className="h-4 w-4 text-primary" />
          Redemption data explorer (admin)
        </CardTitle>
        <CardDescription>
          The complete payout ledger across every member and lifecycle state —
          decided rows show who decided and when.
        </CardDescription>
      </CardHeader>
      <CardContent className="space-y-3">
        {error && (
          <div className="flex items-center gap-2 rounded-lg border border-destructive/20 bg-destructive/10 p-4 text-sm text-destructive">
            <ShieldAlert className="h-4 w-4" />
            <span>{error.message}</span>
          </div>
        )}
        <div className="flex flex-wrap gap-1.5">
          {EXPLORER_FILTERS.map((f) => (
            <Button
              key={f}
              size="sm"
              variant={filter === f ? "default" : "outline"}
              onClick={() => setFilter(f)}
            >
              {f === "all" ? "All" : f.charAt(0).toUpperCase() + f.slice(1)}
            </Button>
          ))}
        </div>
        {isLoading || membersLoading ? (
          <Skeleton className="h-24 w-full" />
        ) : rows.length === 0 ? (
          <p className="text-xs text-muted-foreground">
            No redemption requests match this filter.
          </p>
        ) : (
          <div className="overflow-x-auto rounded-lg border">
            <table className="w-full min-w-[680px] text-left text-xs">
              <thead className="bg-muted/50 text-muted-foreground">
                <tr>
                  <th className="px-3 py-2 font-medium">Requested</th>
                  <th className="px-3 py-2 font-medium">Member</th>
                  <th className="px-3 py-2 font-medium">Points</th>
                  <th className="px-3 py-2 font-medium">Fiat value</th>
                  <th className="px-3 py-2 font-medium">Payout to</th>
                  <th className="px-3 py-2 font-medium">Decided</th>
                  <th className="px-3 py-2 text-right font-medium">Status</th>
                </tr>
              </thead>
              <tbody className="divide-y">
                {rows.map((r) => (
                  <ExplorerRow key={r.id} row={r} names={memberNames} />
                ))}
              </tbody>
            </table>
          </div>
        )}
      </CardContent>
    </Card>
  );
}

function ExplorerRow({
  row,
  names,
}: {
  row: RedemptionRow;
  names: Map<string, { name: string; email: string | null }>;
}) {
  const member = names.get(row.member_id);
  return (
    <tr key={row.id}>
      <td className="px-3 py-2 whitespace-nowrap text-muted-foreground">
        {new Date(row.created_at).toLocaleDateString()}
      </td>
      <td className="px-3 py-2">
        <p className="truncate font-medium">
          {member?.name ?? `Member ${row.member_id.slice(0, 8)}`}
        </p>
        {member?.email && (
          <p className="truncate text-[10px] text-muted-foreground">
            {member.email}
          </p>
        )}
      </td>
      <td className="px-3 py-2 tabular-nums">
        {row.points_deducted.toLocaleString()}
      </td>
      <td className="px-3 py-2 tabular-nums">
        {row.fiat_value.toLocaleString(undefined, {
          maximumFractionDigits: 4,
        })}{" "}
        {row.currency}
      </td>
      <td className="max-w-40 truncate px-3 py-2 text-muted-foreground">
        {describePayout(row.metadata as Record<string, unknown>)}
      </td>
      <td className="max-w-44 truncate px-3 py-2 text-muted-foreground">
        {row.decided_at
          ? `${new Date(row.decided_at).toLocaleDateString()}${
              row.decided_reason ? ` · ${row.decided_reason}` : ""
            }`
          : "—"}
      </td>
      <td className="px-3 py-2 text-right">
        <StatusBadge status={row.status} />
      </td>
    </tr>
  );
}

function RewardRowCard({
  row,
  defaultCurrency,
}: {
  row: RewardRow;
  defaultCurrency: string;
}) {
  const pendingSignOff = row.event_status !== "confirmed";
  // Two-stage pending copy (Lovable parity), mirroring the value-events rows.
  const pendingLabel =
    row.approver_1_id == null
      ? "Awaiting first approver"
      : "Awaiting co-signer";
  const currency = row.currency || defaultCurrency;

  return (
    <div className="rounded-md border px-3 py-2 text-sm">
      <div className="flex items-start justify-between gap-3">
        <div className="min-w-0">
          <p className="truncate font-medium">
            Level {row.level} · {Number(row.amount).toLocaleString()} {currency}
          </p>
          <p className="mt-0.5 text-xs text-muted-foreground">
            {row.event_description || row.event_reference || "Value event"} ·
            event total {Number(row.event_amount).toLocaleString()} {currency} ·{" "}
            {new Date(row.event_created_at).toLocaleDateString()}
          </p>
        </div>
        <Badge
          variant={pendingSignOff ? "secondary" : "default"}
          className={
            pendingSignOff
              ? "bg-amber-500/10 text-amber-500 border-amber-500/20"
              : "bg-emerald-500/10 text-emerald-500 border-emerald-500/20"
          }
        >
          {pendingSignOff ? pendingLabel : "Confirmed"}
        </Badge>
      </div>
    </div>
  );
}
