// frontend/src/components/redeem/RedeemModal.tsx
//
// Cash-out modal: the member picks an amount; the payout goes to the ONE
// destination saved on Settings (migration 20261118000000). Every number and
// every refusal (balance, whole-KES rule, caps, the 72 h freeze, pause,
// missing profile) comes from request_redemption(); this modal only previews
// them so the member is not surprised.

import { useState } from "react";
import { Link } from "@tanstack/react-router";
import { AlertTriangle, Loader2, Wallet } from "lucide-react";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Skeleton } from "@/components/ui/skeleton";
import { useRequestRedemption } from "@/hooks/use-redemptions";
import { usePayoutSetup } from "@/hooks/use-payouts";

export interface RedeemModalProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /** Server-computed liquid standing (available balance). */
  availableBalance: number;
  /** Points floor from the cash_redemption rule (0 when unconfigured). */
  minPoints: number;
  /** Conversion preview (null when the rule is unconfigured). */
  conversionRate: number | null;
  /** Display currency from currency_default. */
  currency: string;
}

/** Why a payout cannot be requested right now, before the RPC says so. */
function blockingReason(
  setup: ReturnType<typeof usePayoutSetup>["data"],
): string | null {
  if (!setup) return null;
  if (!setup.controls || !setup.tax)
    return "Payouts are not configured yet. Please try again later.";
  if (setup.controls.paused)
    return "Payouts are paused at the moment. Your balance is safe; please try again later.";
  if (!setup.profile)
    return "Add your legal name and KRA PIN before requesting a payout.";
  if (!setup.destination)
    return "Add a payout destination before requesting a payout.";
  if (new Date(setup.destination.payouts_available_at).getTime() > Date.now())
    return `Your payout destination changed recently. Payouts resume when an administrator verifies your payout details, or at the latest ${new Date(setup.destination.payouts_available_at).toLocaleString()}.`;
  return null;
}

export function RedeemModal({
  open,
  onOpenChange,
  availableBalance,
  minPoints,
  conversionRate,
  currency,
}: RedeemModalProps) {
  const requestPayout = useRequestRedemption();
  const { data: setup, isLoading: setupLoading } = usePayoutSetup();
  const [amountInput, setAmountInput] = useState<string>("");

  const amount = Number(amountInput) || 0;
  const gross =
    amount > 0 && conversionRate !== null
      ? Math.round(amount * conversionRate * 10000) / 10000
      : null;
  const rate = setup?.tax?.withholding_rate ?? 0;
  const tax =
    gross !== null && gross > (setup?.tax?.threshold ?? 0)
      ? Math.ceil(gross * rate)
      : 0;
  const belowMinimum = amount > 0 && amount < minPoints;
  const exceedsBalance = amount > availableBalance;
  const notWhole = gross !== null && !Number.isInteger(gross);
  const overCap =
    gross !== null &&
    setup?.controls != null &&
    gross > setup.controls.max_per_payout;
  const blocked = blockingReason(setup);

  const canSubmit =
    amount > 0 &&
    conversionRate !== null &&
    !belowMinimum &&
    !exceedsBalance &&
    !notWhole &&
    !overCap &&
    !blocked &&
    !setupLoading &&
    !requestPayout.isPending;

  const submit = () => {
    requestPayout.mutate(
      { requestAmount: amount },
      {
        onSuccess: () => {
          setAmountInput("");
          onOpenChange(false);
        },
      },
    );
  };

  const profile = setup?.profile;
  const destination = setup?.destination;

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-w-md">
        <DialogHeader>
          <DialogTitle className="flex items-center gap-2">
            <Wallet className="h-5 w-5 text-primary" />
            Cash out reward points
          </DialogTitle>
          <DialogDescription>
            Available balance:{" "}
            <span className="font-medium text-foreground tabular-nums">
              {availableBalance.toLocaleString()} points
            </span>
            . A second administrator approves every payout and sends it to your
            saved destination.
          </DialogDescription>
        </DialogHeader>

        <div className="space-y-4">
          <div className="rounded-md border p-3 text-sm">
            {setupLoading ? (
              <Skeleton className="h-10 w-full" />
            ) : (
              <div className="space-y-1">
                <div className="flex justify-between gap-2">
                  <span className="text-muted-foreground">Pay to</span>
                  <span className="font-medium tabular-nums">
                    {destination
                      ? `${destination.method === "mpesa" ? "M-Pesa" : "Bank"} ${destination.destination_hint}`
                      : "not set"}
                  </span>
                </div>
                <div className="flex justify-between gap-2">
                  <span className="text-muted-foreground">
                    Legal name and KRA PIN
                  </span>
                  <span>
                    {profile
                      ? profile.kyc_status === "verified"
                        ? "verified"
                        : profile.kyc_status === "pending"
                          ? "waiting for verification"
                          : "rejected: please correct them"
                      : "not set"}
                  </span>
                </div>
                <Link
                  to="/settings"
                  hash="payouts"
                  className="text-xs text-primary underline-offset-2 hover:underline"
                  onClick={() => onOpenChange(false)}
                >
                  Change payout settings
                </Link>
              </div>
            )}
          </div>

          {blocked && (
            <p className="flex items-start gap-2 text-xs text-amber-600 dark:text-amber-400">
              <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0" />
              {blocked}
            </p>
          )}
          {profile && profile.kyc_status !== "verified" && !blocked && (
            <p className="text-xs text-muted-foreground">
              You can request now; an administrator pays only after your name
              and KRA PIN are verified.
            </p>
          )}

          <div className="space-y-2">
            <Label htmlFor="redeem-amount">Amount (reward points)</Label>
            <Input
              id="redeem-amount"
              type="number"
              min={minPoints}
              max={availableBalance}
              step={1}
              placeholder={`min ${minPoints.toLocaleString()}`}
              value={amountInput}
              onChange={(e) => setAmountInput(e.target.value)}
            />
            <p className="text-xs text-muted-foreground">
              {conversionRate !== null
                ? `1 point = ${conversionRate} ${currency}`
                : "Conversion rate unconfigured. Contact an administrator."}
              {belowMinimum &&
                ` · below the ${minPoints.toLocaleString()} point minimum`}
              {exceedsBalance && " · exceeds your available balance"}
              {notWhole && ` · payouts are made in whole ${currency} amounts`}
              {overCap &&
                ` · a single payout is limited to ${setup?.controls?.max_per_payout.toLocaleString()} ${currency}`}
            </p>
            {gross !== null && !notWhole && (
              <div className="rounded-md bg-muted/50 p-2 text-xs tabular-nums">
                <div className="flex justify-between">
                  <span>Gross</span>
                  <span>
                    {gross.toLocaleString()} {currency}
                  </span>
                </div>
                <div className="flex justify-between">
                  <span>Tax withheld</span>
                  <span>
                    {tax.toLocaleString()} {currency}
                  </span>
                </div>
                <div className="flex justify-between font-medium">
                  <span>You receive</span>
                  <span>
                    {(gross - tax).toLocaleString()} {currency}
                  </span>
                </div>
                <p className="mt-1 text-muted-foreground">
                  Transfer fees are paid by Cygnite.
                </p>
              </div>
            )}
          </div>
        </div>

        <DialogFooter>
          <Button
            variant="outline"
            onClick={() => onOpenChange(false)}
            disabled={requestPayout.isPending}
          >
            Cancel
          </Button>
          <Button onClick={submit} disabled={!canSubmit}>
            {requestPayout.isPending && (
              <Loader2 className="h-4 w-4 animate-spin" />
            )}
            Request payout
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
