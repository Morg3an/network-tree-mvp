// frontend/src/routes/rewards.tsx
//
// Rewards: the wallet (server-computed available balance), the cash-out modal
// (pays to the destination saved on Settings) and the payout history.
// Admins also see the payout queue (approve → send the money off-platform →
// mark paid with the transaction code), the KYC queue and the monthly tax
// report. Every rule lives in the RPCs (migration 20261118000000); payouts are
// sent manually and the app records the ledger state only.
//
// Wording: members see "reward points"; tables and API fields keep the
// reward_share / redemption names.

import { createFileRoute, Link } from "@tanstack/react-router";
import {
  AlertTriangle,
  BadgeCheck,
  Banknote,
  Gift,
  History,
  Loader2,
  Send,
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
import { Input } from "@/components/ui/input";
import { Skeleton } from "@/components/ui/skeleton";
import { RedeemModal } from "@/components/redeem/RedeemModal";
import {
  AdminKycQueue,
  AdminTaxReport,
} from "@/components/redeem/AdminPayoutPanels";
import {
  useLiquidStanding,
  useAdminRedemptions,
  useMyRedemptions,
  useDispatchPayout,
  usePayoutDispatchInfo,
  useProcessRedemption,
  useResolvePayoutAttempt,
  type AdminRedemptionRow,
  type PayoutAttemptSummary,
  type PayoutDispatchInfo,
  type RedemptionRow,
} from "@/hooks/use-redemptions";
import { PAYMENT_REFERENCE_PATTERN } from "@/lib/payout-format";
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
        content: "Your reward points and the value events that earned them.",
      },
      { property: "og:title", content: "Rewards — Network Tree" },
      {
        property: "og:description",
        content: "Your reward points and the value events that earned them.",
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
          <AdminKycQueue />
          <AdminTaxReport />
          <AdminRedemptionExplorer />
        </>
      )}

      <Card>
        <CardHeader>
          <CardTitle className="flex items-center gap-2 text-base">
            <Gift className="h-4 w-4 text-primary" />
            Rewards received ({incoming.length})
          </CardTitle>
          <CardDescription>
            Reward points that came up the backing chain to you. Points from
            events still awaiting the second sign-off are labelled accordingly.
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
              No reward points received yet. Back members to share in the
              rewards of their events.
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
            Value events recorded with you as the actor, and the reward points
            they paid out.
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
                    points
                  </span>
                </p>
              )}
              <p className="mt-1 text-xs text-muted-foreground">
                {Math.round(totalAccrued).toLocaleString()} earned ·{" "}
                {Math.round(pointsDeducted).toLocaleString()} cashed out ·
                computed by the server (matured points − open or paid payouts)
              </p>
            </div>
            <Button onClick={() => setOpen(true)} disabled={isLoading}>
              <Banknote className="h-4 w-4" />
              Cash out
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
        No payout requests yet. Every payout you request is listed here.
      </p>
    );
  }

  return (
    <div className="space-y-2">
      <p className="text-xs font-medium text-muted-foreground">
        Payout history
      </p>
      <div className="overflow-hidden rounded-lg border">
        <table className="w-full text-left text-xs">
          <thead className="bg-muted/50 text-muted-foreground">
            <tr>
              <th className="px-3 py-2 font-medium">Date</th>
              <th className="px-3 py-2 font-medium">Points</th>
              <th className="px-3 py-2 font-medium">You receive</th>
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
                  {(r.net_amount ?? r.fiat_value).toLocaleString(undefined, {
                    maximumFractionDigits: 4,
                  })}{" "}
                  {r.currency}
                  {r.tax_withheld ? (
                    <span className="block text-[10px] text-muted-foreground">
                      {r.tax_withheld.toLocaleString()} tax withheld
                    </span>
                  ) : null}
                </td>
                <td className="max-w-36 truncate px-3 py-2 text-muted-foreground">
                  {describePayout(r)}
                  {r.payment_reference ? (
                    <span className="block text-[10px]">
                      ref {r.payment_reference}
                    </span>
                  ) : null}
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

/**
 * Where a payout goes, as stored on the request: the masked snapshot taken by
 * request_redemption(). Requests from before 20261118000000 carried the
 * details in metadata; they are shown masked and can only be rejected.
 */
function describePayout(row: RedemptionRow): string {
  if (row.destination_hint) {
    return `${row.destination_method === "bank" ? "Bank" : "M-Pesa"} ${row.destination_hint}`;
  }
  const metadata = (row.metadata ?? {}) as Record<string, unknown>;
  const last4 = (v: unknown) =>
    typeof v === "string" && v.length > 0 ? `****${v.slice(-4)}` : "";
  if (metadata["method"] === "mpesa") {
    return `M-Pesa ${last4(metadata["phone"])} (old request)`;
  }
  if (metadata["method"] === "bank") {
    return `Bank ${last4(metadata["account_number"])} (old request)`;
  }
  return "Not recorded";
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
 * Admin payout queue: every open request, in two steps that two different
 * people may take. Approve (pending → processing) re-checks KYC, the
 * destination, the freeze and the global daily cap; then the admin sends the
 * money off-platform and marks the request paid with the M-Pesa or bank
 * transaction code, which writes the 7-year tax record. The requester can
 * never decide their own request (409 maker_checker). Stage 2: an approved
 * request can instead be sent through IntaSend (a payout_attempt); while that
 * attempt is live, Mark paid and Reject are hidden and Resolve records it.
 */
function AdminPayoutQueue() {
  const { data: redemptions, isLoading, error } = useAdminRedemptions();
  const { data: dispatch } = usePayoutDispatchInfo();

  const open = (redemptions ?? []).filter(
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
          Approve a request, then send it through IntaSend (when enabled) or
          send the money yourself and mark it paid with the transaction code.
          Rejecting returns the points to the member.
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
        ) : open.length === 0 ? (
          <p className="text-xs text-muted-foreground">
            No open payout requests.
          </p>
        ) : (
          open.map((r) => (
            <PayoutQueueRow key={r.id} row={r} dispatch={dispatch} />
          ))
        )}
      </CardContent>
    </Card>
  );
}

function sendTo(row: AdminRedemptionRow): string {
  const d = row.destination;
  if (!d) return "No saved destination";
  return d.method === "mpesa"
    ? `M-Pesa ${d.phone ?? ""}`
    : `${d.bank_name ?? ""} · ${d.account_number ?? ""} · ${d.account_name ?? ""}`;
}

function PayoutQueueRow({
  row,
  dispatch,
}: {
  row: AdminRedemptionRow;
  dispatch: PayoutDispatchInfo | undefined;
}) {
  const processRedemption = useProcessRedemption();
  const [reference, setReference] = useState("");
  const [rejecting, setRejecting] = useState(false);
  const [reason, setReason] = useState("");

  const attempt = row.latest_attempt ?? null;
  // A live attempt (anything but failed) owns the request: the database
  // refuses a manual paid/rejected decision until it is resolved.
  const liveAttempt = attempt && attempt.status !== "failed" ? attempt : null;

  const normalizedRef = reference.trim().toUpperCase();
  const refValid = PAYMENT_REFERENCE_PATTERN.test(normalizedRef);
  const legacy = row.gross_amount == null;
  const stale = row.destination_current === false;
  const kycOk = row.kyc_status === "verified";
  const busy = processRedemption.isPending;

  const problems: string[] = [];
  if (legacy)
    problems.push(
      "This request predates payout profiles. Reject it and ask the member to request again.",
    );
  if (!legacy && !kycOk)
    problems.push(
      row.kyc_status
        ? `Legal name and KRA PIN are ${row.kyc_status === "pending" ? "not verified yet" : "rejected"}.`
        : "The member has no payout profile.",
    );
  if (stale)
    problems.push(
      "The member changed their payout destination after this request. Reject it; they can request again.",
    );

  return (
    <div className="space-y-2 rounded-md border px-3 py-2 text-sm">
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div className="min-w-0">
          <p className="font-medium tabular-nums">
            {row.member_name ?? `Member ${row.member_id.slice(0, 8)}`} ·{" "}
            {row.points_deducted.toLocaleString()} points
          </p>
          {!legacy && (
            <p className="text-xs tabular-nums text-muted-foreground">
              Gross {row.gross_amount?.toLocaleString()} {row.currency} · tax{" "}
              {(row.tax_withheld ?? 0).toLocaleString()} · send{" "}
              <span className="font-medium text-foreground">
                {row.net_amount?.toLocaleString()} {row.currency}
              </span>
            </p>
          )}
          <p className="text-xs text-muted-foreground">
            Legal name: {row.legal_name ?? "not set"} · KRA PIN:{" "}
            {row.kra_pin ?? "not set"} ·{" "}
            {row.kyc_status ? row.kyc_status : "no profile"}
          </p>
          <p className="text-xs text-muted-foreground">
            Send to: <span className="text-foreground">{sendTo(row)}</span>
            {row.destination_hint
              ? ` (requested to ${row.destination_hint})`
              : ""}
          </p>
          <p className="text-xs text-muted-foreground">
            Requested {new Date(row.created_at).toLocaleString()}
            {row.status === "processing" && row.approved_at
              ? ` · approved ${new Date(row.approved_at).toLocaleString()}`
              : ""}
          </p>
        </div>
        <StatusBadge status={row.status} />
      </div>

      {attempt && <PayoutAttemptStatus attempt={attempt} />}

      {problems.map((p) => (
        <p
          key={p}
          className="flex items-start gap-1.5 text-xs text-amber-600 dark:text-amber-400"
        >
          <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0" />
          {p}
        </p>
      ))}

      <div className="flex flex-wrap items-center gap-1.5">
        {row.status === "pending" && (
          <Button
            size="sm"
            variant="outline"
            disabled={busy || legacy || stale || !kycOk}
            onClick={() =>
              processRedemption.mutate({
                requestId: row.id,
                status: "processing",
              })
            }
          >
            {busy && <Loader2 className="h-3.5 w-3.5 animate-spin" />}
            Approve
          </Button>
        )}
        {row.status === "processing" &&
          !liveAttempt &&
          dispatch?.enabled === true &&
          !legacy &&
          !stale &&
          kycOk && <SendViaIntasend row={row} dispatch={dispatch} />}
        {row.status === "processing" && !liveAttempt && (
          <>
            <Input
              aria-label="Payment reference"
              placeholder="Transaction code, e.g. SJK3H7P2QX"
              value={reference}
              onChange={(e) => setReference(e.target.value)}
              className="h-8 w-56 text-xs"
            />
            <Button
              size="sm"
              variant="outline"
              disabled={busy || !refValid || stale}
              onClick={() =>
                processRedemption.mutate({
                  requestId: row.id,
                  status: "paid",
                  paymentReference: normalizedRef,
                })
              }
            >
              {busy && <Loader2 className="h-3.5 w-3.5 animate-spin" />}
              Mark paid
            </Button>
          </>
        )}
        {liveAttempt ? null : !rejecting ? (
          <Button
            size="sm"
            variant="outline"
            disabled={busy}
            className="border-destructive/20 text-destructive hover:bg-destructive/10"
            onClick={() => setRejecting(true)}
          >
            Reject
          </Button>
        ) : (
          <>
            <Input
              aria-label="Reason for rejecting"
              placeholder="Reason (shown in the payout record)"
              value={reason}
              onChange={(e) => setReason(e.target.value)}
              className="h-8 w-56 text-xs"
            />
            <Button
              size="sm"
              variant="outline"
              disabled={busy || reason.trim().length === 0}
              className="border-destructive/20 text-destructive hover:bg-destructive/10"
              onClick={() =>
                processRedemption.mutate({
                  requestId: row.id,
                  status: "rejected",
                  reason: reason.trim(),
                })
              }
            >
              Confirm reject
            </Button>
            <Button
              size="sm"
              variant="ghost"
              disabled={busy}
              onClick={() => setRejecting(false)}
            >
              Cancel
            </Button>
          </>
        )}
        {row.status === "processing" &&
          !liveAttempt &&
          reference.length > 0 &&
          !refValid && (
            <p className="w-full text-xs text-muted-foreground">
              6 to 40 letters, digits, "/" or "-", starting with a letter or
              digit.
            </p>
          )}
        {!kycOk && row.kyc_status === "pending" && (
          <Link
            to="/rewards"
            hash="kyc-queue"
            className="text-xs text-primary underline-offset-2 hover:underline"
          >
            Verify the profile
          </Link>
        )}
      </div>
    </div>
  );
}

const ATTEMPT_LABEL: Record<PayoutAttemptSummary["status"], string> = {
  queued: "queued for the worker",
  sending: "being sent",
  sent: "sent, waiting for IntaSend",
  succeeded: "IntaSend reports success",
  failed: "failed",
  unknown: "outcome unknown: check the IntaSend dashboard",
};

/** Status line of the newest IntaSend attempt, plus the Resolve form. */
function PayoutAttemptStatus({ attempt }: { attempt: PayoutAttemptSummary }) {
  const settled = attempt.settled_at != null;
  const resolvable =
    attempt.status === "queued" ||
    attempt.status === "unknown" ||
    (attempt.status === "succeeded" && !settled);

  return (
    <div className="space-y-1.5 rounded-md border border-dashed px-2.5 py-2 text-xs">
      <p className="flex flex-wrap items-center gap-1.5">
        <Send className="h-3.5 w-3.5 text-primary" />
        <span className="font-medium">
          IntaSend attempt {attempt.attempt_no} ({attempt.channel}):
        </span>
        <span>
          {settled ? "paid" : ATTEMPT_LABEL[attempt.status]}
          {attempt.status === "queued" ||
          attempt.status === "sending" ||
          attempt.status === "sent" ? (
            <Loader2 className="ml-1 inline h-3 w-3 animate-spin" />
          ) : null}
        </span>
      </p>
      <p className="text-muted-foreground tabular-nums">
        {attempt.amount.toLocaleString()} {attempt.currency}
        {attempt.transaction_id
          ? ` · transaction ${attempt.transaction_id}`
          : ""}
        {attempt.status_description ? ` · ${attempt.status_description}` : ""}
        {attempt.payment_reference
          ? ` · reference ${attempt.payment_reference}`
          : ""}
      </p>
      {attempt.name_check && (
        <p
          className={
            attempt.name_check === "mismatch"
              ? "text-destructive"
              : "text-muted-foreground"
          }
        >
          Name check: {attempt.name_check}
          {attempt.provider_account_name
            ? ` (account holder: ${attempt.provider_account_name})`
            : attempt.name_check === "unverified"
              ? " (IntaSend reported no account name; compare it with the legal name before recording the payout)"
              : ""}
        </p>
      )}
      {attempt.failure_reason && (
        <p className="text-amber-600 dark:text-amber-400">
          {attempt.status === "failed" ? "Failed: " : "Note: "}
          {attempt.failure_reason}
          {attempt.status === "failed"
            ? ". The request stays approved: send it again or reject it."
            : ""}
        </p>
      )}
      {resolvable && <ResolveAttemptForm attempt={attempt} />}
    </div>
  );
}

function ResolveAttemptForm({ attempt }: { attempt: PayoutAttemptSummary }) {
  const resolve = useResolvePayoutAttempt();
  const outcomes: ("paid" | "failed")[] =
    attempt.status === "queued"
      ? ["failed"]
      : attempt.status === "unknown"
        ? ["paid", "failed"]
        : ["paid"];
  const [open, setOpen] = useState(false);
  const [outcome, setOutcome] = useState<"paid" | "failed">(
    outcomes[0] ?? "paid",
  );
  const [note, setNote] = useState("");
  const [reference, setReference] = useState("");

  const normalizedRef = reference.trim().toUpperCase();
  const defaultRef =
    attempt.transaction_id && /^[A-Za-z0-9]{1,36}$/.test(attempt.transaction_id)
      ? `IS-${attempt.transaction_id.toUpperCase()}`
      : null;
  const refOk =
    outcome === "failed" ||
    (normalizedRef.length === 0
      ? defaultRef !== null
      : PAYMENT_REFERENCE_PATTERN.test(normalizedRef));
  const noteOk = note.trim().length >= 10 && note.trim().length <= 1000;

  if (!open) {
    return (
      <Button size="sm" variant="outline" onClick={() => setOpen(true)}>
        {attempt.status === "queued" ? "Cancel attempt" : "Resolve"}
      </Button>
    );
  }

  return (
    <div className="flex flex-wrap items-center gap-1.5">
      {outcomes.length > 1 && (
        <select
          aria-label="Outcome"
          className="h-8 rounded-md border border-input bg-background px-2 text-xs"
          value={outcome}
          onChange={(e) => setOutcome(e.target.value as "paid" | "failed")}
        >
          <option value="paid">The money arrived (paid)</option>
          <option value="failed">Nothing was sent (failed)</option>
        </select>
      )}
      {outcome === "paid" && (
        <Input
          aria-label="Payment reference"
          placeholder={
            defaultRef
              ? `Reference (default ${defaultRef})`
              : "Transaction code"
          }
          value={reference}
          onChange={(e) => setReference(e.target.value)}
          className="h-8 w-56 text-xs"
        />
      )}
      <Input
        aria-label="What you checked"
        placeholder="What you checked in the IntaSend dashboard (10+ characters)"
        value={note}
        onChange={(e) => setNote(e.target.value)}
        className="h-8 w-72 text-xs"
      />
      <Button
        size="sm"
        variant="outline"
        disabled={resolve.isPending || !noteOk || !refOk}
        onClick={() =>
          resolve.mutate({
            attemptId: attempt.id,
            outcome,
            note,
            ...(outcome === "paid" && normalizedRef
              ? { paymentReference: normalizedRef }
              : {}),
          })
        }
      >
        {resolve.isPending && <Loader2 className="h-3.5 w-3.5 animate-spin" />}
        {outcome === "paid" ? "Record as paid" : "Mark failed"}
      </Button>
      <Button
        size="sm"
        variant="ghost"
        disabled={resolve.isPending}
        onClick={() => setOpen(false)}
      >
        Cancel
      </Button>
    </div>
  );
}

/** "Send via IntaSend" for an approved request without a live attempt. */
function SendViaIntasend({
  row,
  dispatch,
}: {
  row: AdminRedemptionRow;
  dispatch: PayoutDispatchInfo;
}) {
  const send = useDispatchPayout();
  const bank = row.destination?.method === "bank";
  const [bankCode, setBankCode] = useState("");

  if (bank && dispatch.banksUnavailable) {
    return (
      <p className="w-full text-xs text-muted-foreground">
        IntaSend's bank list is unavailable right now; reload to send this bank
        payout, or pay it manually.
      </p>
    );
  }

  return (
    <>
      {bank && (
        <select
          aria-label={`IntaSend bank for ${row.destination?.bank_name ?? "the member"}`}
          className="h-8 max-w-56 rounded-md border border-input bg-background px-2 text-xs"
          value={bankCode}
          onChange={(e) => setBankCode(e.target.value)}
        >
          <option value="">
            Bank ({row.destination?.bank_name ?? "as saved by the member"})
          </option>
          {dispatch.banks.map((b) => (
            <option key={`${b.bank_code}-${b.bank_name}`} value={b.bank_code}>
              {b.bank_name}
            </option>
          ))}
        </select>
      )}
      <Button
        size="sm"
        disabled={send.isPending || (bank && bankCode === "")}
        onClick={() =>
          send.mutate({
            requestId: row.id,
            ...(bank ? { bankCode } : {}),
          })
        }
      >
        {send.isPending ? (
          <Loader2 className="h-3.5 w-3.5 animate-spin" />
        ) : (
          <Send className="h-3.5 w-3.5" />
        )}
        Send via IntaSend
      </Button>
    </>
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
          Payout records (admin)
        </CardTitle>
        <CardDescription>
          Every payout request of every member in every state. Decided rows show
          when they were decided and why.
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
            No payout requests match this filter.
          </p>
        ) : (
          <div className="overflow-x-auto rounded-lg border">
            <table className="w-full min-w-[680px] text-left text-xs">
              <thead className="bg-muted/50 text-muted-foreground">
                <tr>
                  <th className="px-3 py-2 font-medium">Requested</th>
                  <th className="px-3 py-2 font-medium">Member</th>
                  <th className="px-3 py-2 font-medium">Points</th>
                  <th className="px-3 py-2 font-medium">Net</th>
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
        {(row.net_amount ?? row.fiat_value).toLocaleString(undefined, {
          maximumFractionDigits: 4,
        })}{" "}
        {row.currency}
      </td>
      <td className="max-w-40 truncate px-3 py-2 text-muted-foreground">
        {describePayout(row)}
        {row.payment_reference ? (
          <span className="block text-[10px]">ref {row.payment_reference}</span>
        ) : null}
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
