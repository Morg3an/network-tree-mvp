// frontend/src/components/redeem/AdminPayoutPanels.tsx
//
// Admin payout panels (migration 20261118000000):
// - the KYC queue: verify or reject a member's legal name + KRA PIN against
//   their ID, or withdraw a verification (verified → rejected). Admins never
//   decide their own profile (409 maker_checker).
// - the monthly tax report: one row per paid payout (gross, tax, net, KRA PIN,
//   transaction code) for an East Africa Time month, with per-currency totals
//   and a CSV download. Records are kept unchanged for 7 years.

import { useState } from "react";
import {
  AlertTriangle,
  Download,
  FileText,
  IdCard,
  Loader2,
  ShieldAlert,
} from "lucide-react";
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Skeleton } from "@/components/ui/skeleton";
import {
  useAdminPayoutProfiles,
  useTaxReport,
  useVerifyPayoutProfile,
  type AdminPayoutProfile,
  type TaxReport,
} from "@/hooks/use-payouts";
import { currentEatMonth, formatEat } from "@/lib/payout-format";

const KYC_FILTERS = ["pending", "verified", "rejected"] as const;

export function AdminKycQueue() {
  const [status, setStatus] = useState<(typeof KYC_FILTERS)[number]>("pending");
  const { data: profiles, isLoading, error } = useAdminPayoutProfiles(status);

  return (
    <Card id="kyc-queue">
      <CardHeader>
        <CardTitle className="flex items-center gap-2 text-base">
          <IdCard className="h-4 w-4 text-primary" />
          Payout identity checks (admin)
        </CardTitle>
        <CardDescription>
          Compare each member's legal name and KRA PIN with their ID before
          their first payout. A payout is approved only for a verified profile.
        </CardDescription>
      </CardHeader>
      <CardContent className="space-y-3">
        <div className="flex flex-wrap gap-1.5">
          {KYC_FILTERS.map((f) => (
            <Button
              key={f}
              size="sm"
              variant={status === f ? "default" : "outline"}
              onClick={() => setStatus(f)}
            >
              {f.charAt(0).toUpperCase() + f.slice(1)}
            </Button>
          ))}
        </div>
        {error && (
          <div className="flex items-center gap-2 rounded-lg border border-destructive/20 bg-destructive/10 p-4 text-sm text-destructive">
            <ShieldAlert className="h-4 w-4" />
            <span>{error.message}</span>
          </div>
        )}
        {isLoading ? (
          <Skeleton className="h-16 w-full" />
        ) : (profiles ?? []).length === 0 ? (
          <p className="text-xs text-muted-foreground">
            No {status} payout profiles.
          </p>
        ) : (
          (profiles ?? []).map((p) => <KycRow key={p.member_id} profile={p} />)
        )}
      </CardContent>
    </Card>
  );
}

function KycRow({ profile }: { profile: AdminPayoutProfile }) {
  const verify = useVerifyPayoutProfile();
  const [note, setNote] = useState("");
  const busy = verify.isPending;
  const decide = (decision: "verified" | "rejected") =>
    verify.mutate({
      memberId: profile.member_id,
      decision,
      ...(note.trim() ? { note: note.trim() } : {}),
    });

  return (
    <div className="space-y-2 rounded-md border px-3 py-2 text-sm">
      <div className="min-w-0">
        <p className="font-medium">
          {profile.legal_name}{" "}
          <span className="font-mono text-xs text-muted-foreground">
            {profile.kra_pin}
          </span>
        </p>
        <p className="text-xs text-muted-foreground">
          Account name: {profile.member_name ?? "not set"}
          {profile.member_email ? ` · ${profile.member_email}` : ""} · updated{" "}
          {formatEat(profile.updated_at)} EAT
        </p>
        {profile.kyc_decided_at && (
          <p className="text-xs text-muted-foreground">
            Decided {formatEat(profile.kyc_decided_at)} EAT
            {profile.kyc_note ? ` · ${profile.kyc_note}` : ""}
          </p>
        )}
        {profile.pin_shared_with > 0 && (
          <p className="mt-1 flex items-start gap-1.5 text-xs text-amber-600 dark:text-amber-400">
            <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0" />
            {profile.pin_shared_with} other member
            {profile.pin_shared_with === 1 ? " uses" : "s use"} this KRA PIN.
            One person may hold several accounts.
          </p>
        )}
      </div>
      {profile.kyc_status !== "rejected" && (
        <div className="flex flex-wrap items-center gap-1.5">
          <Input
            aria-label="Note"
            placeholder={
              profile.kyc_status === "pending"
                ? "Note (optional, e.g. which ID you checked)"
                : "Why the verification is withdrawn (optional)"
            }
            value={note}
            maxLength={1000}
            onChange={(e) => setNote(e.target.value)}
            className="h-8 w-64 text-xs"
          />
          {profile.kyc_status === "pending" && (
            <Button
              size="sm"
              variant="outline"
              disabled={busy}
              onClick={() => decide("verified")}
            >
              {busy && <Loader2 className="h-3.5 w-3.5 animate-spin" />}
              Verify
            </Button>
          )}
          <Button
            size="sm"
            variant="outline"
            disabled={busy}
            className="border-destructive/20 text-destructive hover:bg-destructive/10"
            onClick={() => decide("rejected")}
          >
            {profile.kyc_status === "pending"
              ? "Reject"
              : "Withdraw verification"}
          </Button>
        </div>
      )}
    </div>
  );
}

/** RFC 4180 field: quote when needed, double inner quotes. */
function csvField(v: string | number): string {
  const s = String(v);
  // A leading =, +, - or @ would run as a formula in a spreadsheet.
  const safe = /^[=+\-@]/.test(s) ? `'${s}` : s;
  return /[",\n\r]/.test(safe) ? `"${safe.replace(/"/g, '""')}"` : safe;
}

function reportCsv(report: TaxReport): string {
  const header = [
    "paid_at_eat",
    "legal_name",
    "kra_pin",
    "currency",
    "gross_amount",
    "tax_rate",
    "tax_withheld",
    "net_amount",
    "method",
    "destination",
    "payment_reference",
    "request_id",
  ];
  const lines = report.records.map((r) =>
    [
      formatEat(r.paid_at),
      r.legal_name,
      r.kra_pin,
      r.currency,
      r.gross_amount,
      r.tax_rate,
      r.tax_withheld,
      r.net_amount,
      r.destination_method,
      r.destination_hint,
      r.payment_reference,
      r.request_id,
    ]
      .map(csvField)
      .join(","),
  );
  return [header.join(","), ...lines].join("\r\n") + "\r\n";
}

function downloadCsv(report: TaxReport) {
  const blob = new Blob([reportCsv(report)], {
    type: "text/csv;charset=utf-8",
  });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = `payout-tax-report-${report.month}.csv`;
  a.click();
  URL.revokeObjectURL(url);
}

export function AdminTaxReport() {
  const [month, setMonth] = useState(() => currentEatMonth());
  const { data: report, isLoading, error } = useTaxReport(month);

  return (
    <Card>
      <CardHeader>
        <CardTitle className="flex items-center gap-2 text-base">
          <FileText className="h-4 w-4 text-primary" />
          Monthly payout tax report (admin)
        </CardTitle>
        <CardDescription>
          Every payout marked paid in the month (East Africa Time), with gross,
          tax withheld and net. These records are kept unchanged for 7 years.
        </CardDescription>
      </CardHeader>
      <CardContent className="space-y-3">
        <div className="flex flex-wrap items-end gap-2">
          <div className="space-y-1">
            <Label htmlFor="tax-month" className="text-xs">
              Month
            </Label>
            <Input
              id="tax-month"
              type="month"
              value={month}
              onChange={(e) => setMonth(e.target.value)}
              className="h-8 w-40 text-xs"
            />
          </div>
          <Button
            size="sm"
            variant="outline"
            disabled={!report || report.records.length === 0}
            onClick={() => report && downloadCsv(report)}
          >
            <Download className="h-3.5 w-3.5" />
            Download CSV
          </Button>
        </div>
        {error && (
          <div className="flex items-center gap-2 rounded-lg border border-destructive/20 bg-destructive/10 p-4 text-sm text-destructive">
            <ShieldAlert className="h-4 w-4" />
            <span>{error.message}</span>
          </div>
        )}
        {isLoading ? (
          <Skeleton className="h-16 w-full" />
        ) : !report ? null : report.records.length === 0 ? (
          <p className="text-xs text-muted-foreground">
            No payouts were marked paid in {report.month}.
          </p>
        ) : (
          <>
            <div className="grid gap-2 sm:grid-cols-2">
              {report.totals.map((t) => (
                <div
                  key={t.currency}
                  className="rounded-md border p-2 text-xs tabular-nums"
                >
                  <p className="font-medium">
                    {t.count} payout{t.count === 1 ? "" : "s"} · {t.currency}
                  </p>
                  <p className="text-muted-foreground">
                    Gross {t.gross_amount.toLocaleString()} · tax{" "}
                    {t.tax_withheld.toLocaleString()} · net{" "}
                    {t.net_amount.toLocaleString()}
                  </p>
                </div>
              ))}
            </div>
            <div className="overflow-x-auto rounded-lg border">
              <table className="w-full min-w-[680px] text-left text-xs">
                <thead className="bg-muted/50 text-muted-foreground">
                  <tr>
                    <th className="px-3 py-2 font-medium">Paid (EAT)</th>
                    <th className="px-3 py-2 font-medium">Legal name</th>
                    <th className="px-3 py-2 font-medium">KRA PIN</th>
                    <th className="px-3 py-2 font-medium">Gross</th>
                    <th className="px-3 py-2 font-medium">Tax</th>
                    <th className="px-3 py-2 font-medium">Net</th>
                    <th className="px-3 py-2 font-medium">Reference</th>
                  </tr>
                </thead>
                <tbody className="divide-y">
                  {report.records.map((r) => (
                    <tr key={r.request_id}>
                      <td className="px-3 py-2 whitespace-nowrap">
                        {formatEat(r.paid_at)}
                      </td>
                      <td className="px-3 py-2">{r.legal_name}</td>
                      <td className="px-3 py-2 font-mono">{r.kra_pin}</td>
                      <td className="px-3 py-2 tabular-nums">
                        {r.gross_amount.toLocaleString()} {r.currency}
                      </td>
                      <td className="px-3 py-2 tabular-nums">
                        {r.tax_withheld.toLocaleString()}
                      </td>
                      <td className="px-3 py-2 tabular-nums">
                        {r.net_amount.toLocaleString()}
                      </td>
                      <td className="px-3 py-2 font-mono">
                        {r.payment_reference}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </>
        )}
      </CardContent>
    </Card>
  );
}
