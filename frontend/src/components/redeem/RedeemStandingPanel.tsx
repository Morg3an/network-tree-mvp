// frontend/src/components/redeem/RedeemStandingPanel.tsx
//
// "Cash out" module. All numbers come from the server (my_rewards liquid
// columns + rule_config cash_redemption); the client only previews the
// conversion and calls request_redemption() via the shared RedeemModal, which
// pays to the destination saved on Settings. No client side ledger math, ever.

import { useState } from "react";
import { BanknoteIcon, Clock, Wallet } from "lucide-react";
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
import { useLiquidStanding, useMyRedemptions } from "@/hooks/use-redemptions";
import { useActiveRules } from "@/hooks/use-member";

type CashRedemptionRule = {
  conversion_rate?: number;
  min_points?: number;
};

export function RedeemStandingPanel() {
  const {
    totalAccrued,
    pointsDeducted,
    liquidStanding,
    maturingBalance,
    nextMaturity,
    isLoading,
    error,
  } = useLiquidStanding();
  const { data: rules } = useActiveRules();
  const { data: redemptions, isLoading: redemptionsLoading } =
    useMyRedemptions();
  const [open, setOpen] = useState(false);

  const cash = (rules?.["cash_redemption"] ??
    null) as CashRedemptionRule | null;
  const conversionRate = cash?.conversion_rate ?? null;
  const minPoints = cash?.min_points ?? 0;
  const currencyDefault = rules ? rules["currency_default"] : null;
  const currency = typeof currencyDefault === "string" ? currencyDefault : "—";
  const maturity = rules?.["reward_maturity"] as
    { business_days?: number } | undefined;
  const maturityDays = maturity?.business_days ?? 10;

  const statusBadgeVariant = (s: string) =>
    s === "paid"
      ? "bg-emerald-500/10 text-emerald-500 border-emerald-500/20"
      : s === "rejected"
        ? "bg-destructive/10 text-destructive border-destructive/20"
        : s === "processing"
          ? "bg-sky-500/10 text-sky-500 border-sky-500/20"
          : "bg-amber-500/10 text-amber-500 border-amber-500/20";

  return (
    <>
      <Card>
        <CardHeader>
          <CardTitle className="flex items-center gap-2 text-base">
            <Wallet className="h-4 w-4 text-primary" />
            Cash out
          </CardTitle>
          <CardDescription>
            Convert your available reward points into {currency} payouts. A
            second administrator approves each payout before it is sent.
          </CardDescription>
        </CardHeader>
        <CardContent className="space-y-4">
          {isLoading && <Skeleton className="h-16 w-full" />}

          {!isLoading && !error && (
            <>
              <div className="grid gap-3 sm:grid-cols-3 text-sm">
                <div className="rounded-lg border p-3">
                  <p className="text-xs text-muted-foreground">Total accrued</p>
                  <p className="text-xl font-semibold tabular-nums">
                    {Math.round(totalAccrued).toLocaleString()}
                  </p>
                </div>
                <div className="rounded-lg border p-3">
                  <p className="text-xs text-muted-foreground">Redeemed</p>
                  <p className="text-xl font-semibold tabular-nums">
                    {Math.round(pointsDeducted).toLocaleString()}
                  </p>
                </div>
                <div className="rounded-lg border border-primary/30 bg-primary/5 p-3">
                  <p className="text-xs text-muted-foreground">
                    Available to cash out
                  </p>
                  <p className="text-xl font-semibold tabular-nums text-primary">
                    {Math.round(liquidStanding).toLocaleString()}
                  </p>
                </div>
              </div>

              <div className="flex items-start gap-2 rounded-lg border border-amber-500/30 bg-amber-500/5 p-3 text-xs">
                <Clock className="mt-0.5 h-4 w-4 shrink-0 text-amber-500" />
                <p>
                  New reward points mature {maturityDays} Nairobi business days
                  after the value event is confirmed; only matured points can be
                  cashed out.{" "}
                  {maturingBalance > 0 ? (
                    <>
                      <span className="font-medium tabular-nums">
                        {Math.round(maturingBalance).toLocaleString()}
                      </span>{" "}
                      points are still maturing
                      {nextMaturity &&
                        `; the next become available ${new Date(nextMaturity).toLocaleString()}`}
                      .
                    </>
                  ) : (
                    "None of your points are waiting right now."
                  )}
                </p>
              </div>

              <div className="flex flex-wrap items-center justify-between gap-3">
                <p className="text-xs text-muted-foreground">
                  Conversion rate:{" "}
                  {conversionRate !== null
                    ? `1 point = ${conversionRate} ${currency}`
                    : "unconfigured (contact an administrator)"}
                </p>
                <Button onClick={() => setOpen(true)}>
                  <BanknoteIcon className="h-4 w-4" />
                  Request Payout
                </Button>
              </div>

              <div className="space-y-2">
                <p className="text-xs font-medium text-muted-foreground">
                  Recent payout requests
                </p>
                {redemptionsLoading && <Skeleton className="h-10 w-full" />}
                {!redemptionsLoading && (redemptions ?? []).length === 0 && (
                  <p className="text-xs text-muted-foreground">
                    No payout requests yet.
                  </p>
                )}
                {(redemptions ?? []).slice(0, 5).map((r) => (
                  <div
                    key={r.id}
                    className="flex items-center justify-between rounded-md border px-3 py-2 text-xs"
                  >
                    <span className="flex items-center gap-2 tabular-nums">
                      <Clock className="h-3 w-3 text-muted-foreground" />
                      {new Date(r.created_at).toLocaleDateString()} ·{" "}
                      {r.points_deducted.toLocaleString()} points →{" "}
                      {(r.net_amount ?? r.fiat_value).toLocaleString()}{" "}
                      {r.currency}
                      {r.destination_hint ? ` · ${r.destination_hint}` : ""}
                    </span>
                    <Badge
                      variant="outline"
                      className={`text-[10px] uppercase ${statusBadgeVariant(r.status)}`}
                    >
                      {r.status}
                    </Badge>
                  </div>
                ))}
              </div>
            </>
          )}
        </CardContent>
      </Card>

      <RedeemModal
        open={open}
        onOpenChange={setOpen}
        availableBalance={liquidStanding}
        minPoints={minPoints}
        conversionRate={conversionRate}
        currency={currency}
      />
    </>
  );
}
