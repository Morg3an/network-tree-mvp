// frontend/src/components/redeem/PayoutSettings.tsx
//
// Settings → Payouts (migration 20261118000000):
// - PayoutSettingsCard (every member): legal name + KRA PIN for the admin
//   identity check, and the ONE saved payout destination (M-Pesa or bank).
//   Changing the destination starts the waiting period
//   (payout_controls.destination_freeze_hours, ended early by an admin's
//   KYC verification after the change, 20261120000000) and e-mails the member.
// - AdminPayoutControls (admins): the payout pause switch, the caps, the
//   freeze and the tax rule. Each rule is saved whole; update_rule_config
//   validates it (22023 → the RPC's message in a toast).
//
// The inputs only give early hints; set_payout_profile, set_payout_destination
// and update_rule_config are the authority.

import { useState } from "react";
import { Banknote, Gauge, IdCard, Loader2 } from "lucide-react";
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
  usePayoutSetup,
  useSavePayoutDestination,
  useSavePayoutProfile,
  type PayoutSetup,
} from "@/hooks/use-payouts";
import { useUpdateRuleConfig } from "@/hooks/use-rules";
import {
  KE_PHONE_MESSAGE,
  KRA_PIN_PATTERN,
  formatEat,
  normalizeKePhone,
} from "@/lib/payout-format";

const KYC_LABEL = {
  pending: "Waiting for an administrator to check it against your ID",
  verified: "Verified",
  rejected: "Rejected: please correct your details and save again",
} as const;

export function PayoutSettingsCard() {
  const { data: setup, isLoading, error } = usePayoutSetup();

  return (
    <Card id="payouts">
      <CardHeader>
        <CardTitle className="flex items-center gap-2 text-base">
          <Banknote className="h-4 w-4 text-primary" />
          Payouts
        </CardTitle>
        <CardDescription>
          Where your cashed-out reward points are sent. An administrator checks
          your legal name and KRA PIN once before your first payout.
        </CardDescription>
      </CardHeader>
      <CardContent className="space-y-6 text-sm">
        {error ? (
          <p className="text-xs text-destructive">{error.message}</p>
        ) : isLoading || !setup ? (
          <Skeleton className="h-40 w-full" />
        ) : (
          <>
            <ProfileForm
              key={setup.profile?.updated_at ?? "new"}
              profile={setup.profile}
            />
            <DestinationForm
              key={setup.destination?.version ?? 0}
              destination={setup.destination}
              freezeHours={setup.controls?.destination_freeze_hours ?? 72}
            />
          </>
        )}
      </CardContent>
    </Card>
  );
}

function ProfileForm({ profile }: { profile: PayoutSetup["profile"] }) {
  const save = useSavePayoutProfile();
  const [legalName, setLegalName] = useState(profile?.legal_name ?? "");
  const [kraPin, setKraPin] = useState(profile?.kra_pin ?? "");

  const name = legalName.trim().replace(/\s+/g, " ");
  const pin = kraPin.replace(/\s/g, "").toUpperCase();
  const pinValid = KRA_PIN_PATTERN.test(pin);
  const nameValid = name.length >= 2 && name.length <= 140;
  const unchanged =
    profile != null && profile.legal_name === name && profile.kra_pin === pin;

  return (
    <div className="space-y-3">
      <div className="flex items-center gap-2 font-medium">
        <IdCard className="h-4 w-4 text-muted-foreground" />
        Legal name and KRA PIN
      </div>
      {profile && (
        <p className="text-xs text-muted-foreground">
          Status: {KYC_LABEL[profile.kyc_status]}
          {profile.kyc_decided_at
            ? ` (${formatEat(profile.kyc_decided_at)} EAT)`
            : ""}
          {profile.kyc_note ? `. Note: ${profile.kyc_note}` : ""}
        </p>
      )}
      <div className="space-y-1.5">
        <Label htmlFor="payout-legal-name">Legal name, as on your ID</Label>
        <Input
          id="payout-legal-name"
          value={legalName}
          maxLength={140}
          autoComplete="name"
          onChange={(e) => setLegalName(e.target.value)}
        />
      </div>
      <div className="space-y-1.5">
        <Label htmlFor="payout-kra-pin">KRA PIN</Label>
        <Input
          id="payout-kra-pin"
          value={kraPin}
          maxLength={16}
          placeholder="A012345678Z"
          className="font-mono"
          onChange={(e) => setKraPin(e.target.value)}
        />
        {kraPin.length > 0 && !pinValid && (
          <p className="text-xs text-muted-foreground">
            A letter, nine digits, a letter (for example A012345678Z).
          </p>
        )}
      </div>
      {profile?.kyc_status === "verified" && !unchanged && (
        <p className="text-xs text-amber-600 dark:text-amber-400">
          Saving a change sends your details back for verification.
        </p>
      )}
      <Button
        size="sm"
        variant="outline"
        disabled={save.isPending || !pinValid || !nameValid || unchanged}
        onClick={() => save.mutate({ legalName: name, kraPin: pin })}
      >
        {save.isPending && <Loader2 className="h-3.5 w-3.5 animate-spin" />}
        Save name and PIN
      </Button>
    </div>
  );
}

function DestinationForm({
  destination,
  freezeHours,
}: {
  destination: PayoutSetup["destination"];
  freezeHours: number;
}) {
  const save = useSavePayoutDestination();
  const [method, setMethod] = useState<"mpesa" | "bank">(
    destination?.method ?? "mpesa",
  );
  const [phone, setPhone] = useState("");
  const [bankName, setBankName] = useState(destination?.bank_name ?? "");
  const [accountNumber, setAccountNumber] = useState("");
  const [accountName, setAccountName] = useState(
    destination?.account_name ?? "",
  );

  let phoneOk = false;
  let phoneShown = "";
  if (method === "mpesa" && phone.trim()) {
    try {
      phoneShown = normalizeKePhone(phone);
      phoneOk = true;
    } catch {
      phoneOk = false;
    }
  }
  const account = accountNumber.replace(/[\s-]/g, "").toUpperCase();
  const bankOk =
    bankName.trim().length >= 2 &&
    /^[0-9A-Z]{4,34}$/.test(account) &&
    accountName.trim().length >= 2;
  const canSave = !save.isPending && (method === "mpesa" ? phoneOk : bankOk);
  const waiting =
    destination != null &&
    new Date(destination.payouts_available_at).getTime() > Date.now();

  const submit = () => {
    save.mutate(
      method === "mpesa"
        ? { method: "mpesa", phone: phoneShown }
        : {
            method: "bank",
            bankName: bankName.trim(),
            accountNumber: account,
            accountName: accountName.trim(),
          },
      {
        onSuccess: () => {
          setPhone("");
          setAccountNumber("");
        },
      },
    );
  };

  return (
    <div className="space-y-3 border-t pt-4">
      <div className="flex items-center gap-2 font-medium">
        <Banknote className="h-4 w-4 text-muted-foreground" />
        Payout destination
      </div>
      <p className="text-xs text-muted-foreground">
        {destination ? (
          <>
            Current: {destination.method === "mpesa" ? "M-Pesa" : "Bank"}{" "}
            <span className="font-medium text-foreground tabular-nums">
              {destination.destination_hint}
            </span>
            , saved {formatEat(destination.changed_at)} EAT.
            {waiting &&
              ` Payouts to it start ${formatEat(destination.payouts_available_at)} EAT.`}
          </>
        ) : (
          "No destination saved yet."
        )}{" "}
        After a change we e-mail you and payouts wait until an administrator has
        verified your payout details, at most {freezeHours} hours. A change made
        after verification waits the full {freezeHours} hours, so nobody can
        redirect your money unnoticed.
      </p>
      <div className="flex gap-1.5">
        <Button
          size="sm"
          variant={method === "mpesa" ? "default" : "outline"}
          onClick={() => setMethod("mpesa")}
        >
          M-Pesa
        </Button>
        <Button
          size="sm"
          variant={method === "bank" ? "default" : "outline"}
          onClick={() => setMethod("bank")}
        >
          Bank account
        </Button>
      </div>
      {method === "mpesa" ? (
        <div className="space-y-1.5">
          <Label htmlFor="payout-phone">M-Pesa number</Label>
          <Input
            id="payout-phone"
            type="tel"
            value={phone}
            autoComplete="tel"
            placeholder="0712 345 678"
            onChange={(e) => setPhone(e.target.value)}
          />
          {phone.trim() && (
            <p className="text-xs text-muted-foreground">
              {phoneOk ? `Will be saved as ${phoneShown}` : KE_PHONE_MESSAGE}
            </p>
          )}
        </div>
      ) : (
        <div className="space-y-3">
          <div className="space-y-1.5">
            <Label htmlFor="payout-bank">Bank</Label>
            <Input
              id="payout-bank"
              value={bankName}
              maxLength={100}
              placeholder="e.g. KCB"
              onChange={(e) => setBankName(e.target.value)}
            />
          </div>
          <div className="space-y-1.5">
            <Label htmlFor="payout-account">Account number</Label>
            <Input
              id="payout-account"
              value={accountNumber}
              maxLength={40}
              className="font-mono"
              onChange={(e) => setAccountNumber(e.target.value)}
            />
          </div>
          <div className="space-y-1.5">
            <Label htmlFor="payout-account-name">Name on the account</Label>
            <Input
              id="payout-account-name"
              value={accountName}
              maxLength={140}
              onChange={(e) => setAccountName(e.target.value)}
            />
          </div>
        </div>
      )}
      <Button size="sm" variant="outline" disabled={!canSave} onClick={submit}>
        {save.isPending && <Loader2 className="h-3.5 w-3.5 animate-spin" />}
        {destination ? "Change destination" : "Save destination"}
      </Button>
    </div>
  );
}

/* -------------------------------------------------------------------------- */
/*  Admin: payout_controls + payout_tax                                        */
/* -------------------------------------------------------------------------- */

interface PayoutControlsRule {
  paused?: boolean;
  max_per_payout?: number;
  max_per_member_day?: number;
  max_global_day?: number;
  destination_freeze_hours?: number;
}
interface PayoutTaxRule {
  withholding_rate?: number;
  threshold?: number;
}

export function AdminPayoutControls({
  rules,
}: {
  rules: Record<string, unknown> | null | undefined;
}) {
  return (
    <Card>
      <CardHeader>
        <CardTitle className="flex items-center gap-2 text-base">
          <Gauge className="h-4 w-4 text-primary" />
          Payout controls
        </CardTitle>
        <CardDescription>
          Safety limits on cash payouts of reward points. The pause switch stops
          every new request, approval and payment at once; rejecting a request
          still works while paused. Limits are whole amounts in the payout
          currency and apply when a request is made and again when it is
          approved.
        </CardDescription>
      </CardHeader>
      <CardContent>
        {!rules ? (
          <Skeleton className="h-40 w-full" />
        ) : (
          <AdminPayoutControlsForm
            key={JSON.stringify([
              rules["payout_controls"],
              rules["payout_tax"],
            ])}
            controls={(rules["payout_controls"] ?? {}) as PayoutControlsRule}
            tax={(rules["payout_tax"] ?? {}) as PayoutTaxRule}
          />
        )}
      </CardContent>
    </Card>
  );
}

function AdminPayoutControlsForm({
  controls,
  tax,
}: {
  controls: PayoutControlsRule;
  tax: PayoutTaxRule;
}) {
  const updateRule = useUpdateRuleConfig();
  const str = (v: number | undefined) => (v == null ? "" : String(v));
  const [perPayout, setPerPayout] = useState(str(controls.max_per_payout));
  const [perMember, setPerMember] = useState(str(controls.max_per_member_day));
  const [global, setGlobal] = useState(str(controls.max_global_day));
  const [freeze, setFreeze] = useState(str(controls.destination_freeze_hours));
  const [ratePct, setRatePct] = useState(
    tax.withholding_rate == null ? "" : String(tax.withholding_rate * 100),
  );
  const [threshold, setThreshold] = useState(str(tax.threshold));

  const whole = (v: string) => {
    const n = Number(v);
    return v.trim() !== "" && Number.isInteger(n) ? n : null;
  };
  const p = whole(perPayout);
  const m = whole(perMember);
  const g = whole(global);
  const f = whole(freeze);
  const limitsOk =
    p != null &&
    m != null &&
    g != null &&
    f != null &&
    p >= 1 &&
    p <= m &&
    m <= g &&
    g <= 1_000_000_000 &&
    f >= 24 &&
    f <= 168;

  // The rule stores a fraction with at most 4 decimals: a percentage with at
  // most 2 decimals, converted without floating-point drift.
  const rateText = ratePct.trim();
  const rate = /^[0-9]{1,2}(\.[0-9]{1,2})?$/.test(rateText)
    ? Math.round(Number(rateText) * 100) / 10000
    : null;
  const t = whole(threshold);
  const taxOk = rate != null && rate <= 0.3 && t != null && t >= 0;

  const saveControls = (paused: boolean) => {
    if (!limitsOk) return;
    updateRule.mutate({
      key: "payout_controls",
      value: {
        paused,
        max_per_payout: p,
        max_per_member_day: m,
        max_global_day: g,
        destination_freeze_hours: f,
      },
    });
  };

  const paused = controls.paused !== false;

  return (
    <div className="space-y-5 text-sm">
      <div className="flex flex-wrap items-center justify-between gap-2 rounded-md border p-3">
        <div>
          <p className="font-medium">
            Payouts are {paused ? "paused" : "running"}
          </p>
          <p className="text-xs text-muted-foreground">
            {paused
              ? "Members cannot request and admins cannot approve or pay."
              : "Requests, approvals and payments are allowed within the limits."}
          </p>
        </div>
        <Button
          size="sm"
          variant={paused ? "default" : "outline"}
          className={
            paused
              ? undefined
              : "border-destructive/20 text-destructive hover:bg-destructive/10"
          }
          disabled={updateRule.isPending || !limitsOk}
          onClick={() => saveControls(!paused)}
        >
          {updateRule.isPending && (
            <Loader2 className="h-3.5 w-3.5 animate-spin" />
          )}
          {paused ? "Resume payouts" : "Pause payouts"}
        </Button>
      </div>

      <div className="grid gap-3 sm:grid-cols-2">
        <NumberField
          id="pc-per-payout"
          label="Largest single payout"
          hint="The most one request may pay out (gross, before tax). A larger request is refused when the member submits it."
          value={perPayout}
          onChange={setPerPayout}
        />
        <NumberField
          id="pc-per-member"
          label="Per member per day"
          hint="The most one member may request in one East Africa day (midnight to midnight, Nairobi time). Rejected requests do not count."
          value={perMember}
          onChange={setPerMember}
        />
        <NumberField
          id="pc-global"
          label="All members per day"
          hint="The most admins may approve across all members in one East Africa day. Once reached, further approvals wait until the next day."
          value={global}
          onChange={setGlobal}
        />
        <NumberField
          id="pc-freeze"
          label="Wait after a destination change (hours, 24 to 168)"
          hint="After a member saves or changes their M-Pesa number or bank account, no payout goes there for this many hours, and the member is e-mailed. It protects against account takeover. An admin verifying the member's details after the change ends the wait early."
          value={freeze}
          onChange={setFreeze}
        />
      </div>
      {!limitsOk && (
        <p className="text-xs text-muted-foreground">
          Whole numbers; single payout ≤ per member per day ≤ all members per
          day; the wait is 24 to 168 hours.
        </p>
      )}
      <Button
        size="sm"
        variant="outline"
        disabled={updateRule.isPending || !limitsOk}
        onClick={() => saveControls(paused)}
      >
        Save limits
      </Button>

      <div className="space-y-3 border-t pt-4">
        <p className="font-medium">Tax withheld on payouts</p>
        <p className="text-xs text-muted-foreground">
          Keep the rate at 0 until the tax adviser confirms it. Tax is rounded
          up to a whole amount and withheld only above the threshold.
        </p>
        <div className="grid gap-3 sm:grid-cols-2">
          <NumberField
            id="pt-rate"
            label="Rate (%), 0 to 30"
            hint="The share of each payout withheld as tax. The member receives the payout minus this amount; every paid payout keeps a tax record for 7 years."
            value={ratePct}
            onChange={setRatePct}
          />
          <NumberField
            id="pt-threshold"
            label="Withhold above (whole amount)"
            hint="Payouts at or below this amount have no tax withheld. 0 means tax applies to every payout once the rate is above 0."
            value={threshold}
            onChange={setThreshold}
          />
        </div>
        <Button
          size="sm"
          variant="outline"
          disabled={updateRule.isPending || !taxOk}
          onClick={() =>
            rate != null &&
            t != null &&
            updateRule.mutate({
              key: "payout_tax",
              value: { withholding_rate: rate, threshold: t },
            })
          }
        >
          Save tax rule
        </Button>
      </div>
    </div>
  );
}

function NumberField({
  id,
  label,
  hint,
  value,
  onChange,
}: {
  id: string;
  label: string;
  hint?: string;
  value: string;
  onChange: (v: string) => void;
}) {
  return (
    <div className="space-y-1.5">
      <Label htmlFor={id} className="text-xs">
        {label}
      </Label>
      <Input
        id={id}
        type="number"
        className="h-8"
        value={value}
        onChange={(e) => onChange(e.target.value)}
        {...(hint ? { "aria-describedby": `${id}-hint` } : {})}
      />
      {hint && (
        <p id={`${id}-hint`} className="text-xs text-muted-foreground">
          {hint}
        </p>
      )}
    </div>
  );
}
