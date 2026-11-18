// frontend/src/components/redeem/RedeemModal.tsx
//
// Phase 2 cash-out modal (directive §3): amount + payout details
// (MPESA number or bank details, stored server-side in the redemption's
// metadata for manual off-platform fulfillment). The available balance shown
// here is the server-computed liquid standing — the client never derives it.

import { useState } from "react";
import { Banknote, Loader2, Smartphone, Wallet } from "lucide-react";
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
import {
  useRequestRedemption,
  type PayoutMethod,
} from "@/hooks/use-redemptions";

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

export function RedeemModal({
  open,
  onOpenChange,
  availableBalance,
  minPoints,
  conversionRate,
  currency,
}: RedeemModalProps) {
  const requestPayout = useRequestRedemption();

  const [amountInput, setAmountInput] = useState<string>("");
  const [method, setMethod] = useState<PayoutMethod>("mpesa");
  const [phone, setPhone] = useState<string>("");
  const [bankName, setBankName] = useState<string>("");
  const [accountNumber, setAccountNumber] = useState<string>("");
  const [accountName, setAccountName] = useState<string>("");

  const amount = Number(amountInput) || 0;
  const fiatPreview =
    amount > 0 && conversionRate !== null ? amount * conversionRate : null;
  const belowMinimum = amount > 0 && amount < minPoints;
  const exceedsBalance = amount > availableBalance;

  const phoneValid =
    method === "bank" || /^\+?[0-9()\s-]{9,20}$/.test(phone.trim());
  const bankValid =
    method === "mpesa" ||
    (bankName.trim().length > 0 &&
      accountNumber.trim().length > 0 &&
      accountName.trim().length > 0);
  const detailsValid = phoneValid && bankValid;

  const canSubmit =
    amount > 0 &&
    conversionRate !== null &&
    !belowMinimum &&
    !exceedsBalance &&
    detailsValid &&
    !requestPayout.isPending;

  const submit = () => {
    const payoutDetails =
      method === "mpesa"
        ? { method, phone: phone.trim() }
        : {
            method,
            bank_name: bankName.trim(),
            account_number: accountNumber.trim(),
            account_name: accountName.trim(),
          };

    requestPayout.mutate(
      { requestAmount: amount, payoutDetails },
      {
        onSuccess: () => {
          setAmountInput("");
          setPhone("");
          setBankName("");
          setAccountNumber("");
          setAccountName("");
          onOpenChange(false);
        },
      },
    );
  };

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-w-md">
        <DialogHeader>
          <DialogTitle className="flex items-center gap-2">
            <Wallet className="h-5 w-5 text-primary" />
            Cash Out
          </DialogTitle>
          <DialogDescription>
            Available balance:{" "}
            <span className="font-medium text-foreground tabular-nums">
              {availableBalance.toLocaleString()} pts
            </span>
            . Payouts are fulfilled manually off-platform by Cygnite after
            review — details below go to the payout administrator.
          </DialogDescription>
        </DialogHeader>

        <div className="space-y-4">
          <div className="space-y-2">
            <Label htmlFor="redeem-amount">Amount (points)</Label>
            <Input
              id="redeem-amount"
              type="number"
              min={minPoints}
              max={availableBalance}
              placeholder={`min ${minPoints.toLocaleString()}`}
              value={amountInput}
              onChange={(e) => setAmountInput(e.target.value)}
            />
            <p className="text-xs text-muted-foreground">
              {conversionRate !== null
                ? `1 pt = ${conversionRate} ${currency}`
                : "Conversion rate unconfigured — contact an administrator"}
              {belowMinimum &&
                ` · below the ${minPoints.toLocaleString()} pt minimum`}
              {exceedsBalance && " · exceeds your available balance"}
              {fiatPreview !== null &&
                ` → ≈ ${fiatPreview.toLocaleString()} ${currency}`}
            </p>
          </div>

          <div className="space-y-2">
            <Label>Payout method</Label>
            <div className="grid grid-cols-2 gap-2">
              <Button
                type="button"
                size="sm"
                variant={method === "mpesa" ? "default" : "outline"}
                onClick={() => setMethod("mpesa")}
              >
                <Smartphone className="h-4 w-4" /> MPESA
              </Button>
              <Button
                type="button"
                size="sm"
                variant={method === "bank" ? "default" : "outline"}
                onClick={() => setMethod("bank")}
              >
                <Banknote className="h-4 w-4" /> Bank
              </Button>
            </div>
          </div>

          {method === "mpesa" ? (
            <div className="space-y-2">
              <Label htmlFor="payout-phone">MPESA number</Label>
              <Input
                id="payout-phone"
                placeholder="+254 7XX XXX XXX"
                value={phone}
                onChange={(e) => setPhone(e.target.value)}
              />
              {!phoneValid && phone.length > 0 && (
                <p className="text-xs text-destructive">
                  Enter a valid phone number.
                </p>
              )}
            </div>
          ) : (
            <div className="space-y-2">
              <Label htmlFor="payout-bank">Bank name</Label>
              <Input
                id="payout-bank"
                placeholder="e.g. Equity Bank"
                value={bankName}
                onChange={(e) => setBankName(e.target.value)}
              />
              <Label htmlFor="payout-account-number">Account number</Label>
              <Input
                id="payout-account-number"
                placeholder="Account number"
                value={accountNumber}
                onChange={(e) => setAccountNumber(e.target.value)}
              />
              <Label htmlFor="payout-account-name">Account holder name</Label>
              <Input
                id="payout-account-name"
                placeholder="Name on the account"
                value={accountName}
                onChange={(e) => setAccountName(e.target.value)}
              />
            </div>
          )}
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
