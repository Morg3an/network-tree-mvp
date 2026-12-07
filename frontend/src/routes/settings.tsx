import { useState } from "react";
import { createFileRoute } from "@tanstack/react-router";
import { requireAuth } from "@/lib/route-guards";
import { AppShell } from "@/components/layout/AppShell";
import { ThemeToggle } from "@/components/layout/ThemeToggle";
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
  Loader2,
  ShieldAlert,
  BadgeCheck,
  ScrollText,
  SlidersHorizontal,
} from "lucide-react";
import {
  useActiveRules,
  useCurrentMember,
  useMyStatusHistory,
  useIsAdmin,
} from "@/hooks/use-member";
import { useUpdateRuleConfig, type RuleKey } from "@/hooks/use-rules";
import {
  AdminPayoutControls,
  PayoutSettingsCard,
} from "@/components/redeem/PayoutSettings";

export const Route = createFileRoute("/settings")({
  beforeLoad: () => requireAuth(),
  head: () => ({
    meta: [
      { title: "Settings — Network Tree" },
      {
        name: "description",
        content: "Manage your Network Tree account preferences.",
      },
      { property: "og:title", content: "Settings — Network Tree" },
      {
        property: "og:description",
        content: "Manage your Network Tree account preferences.",
      },
    ],
  }),
  component: () => (
    <AppShell title="Settings">
      <SettingsPage />
    </AppShell>
  ),
});

function SettingsPage() {
  // Auth loaded even though the guard is SSR-transparent; the data below is
  // RLS-constrained to the signed-in member's own rows.
  const { data: member, error } = useCurrentMember();
  const { data: history } = useMyStatusHistory();
  const { data: rules } = useActiveRules();
  const { data: isAdmin } = useIsAdmin();

  const currencyDefault = rules
    ? typeof rules["currency_default"] === "string"
      ? (rules["currency_default"] as string)
      : "—"
    : "—";
  const percentages = rules?.["reward_percentages"] as
    { level_1?: number; level_2?: number } | undefined;

  const suspendedEntry =
    member?.status === "suspended"
      ? (history ?? []).find((h) => h.to_status === "suspended")
      : undefined;

  return (
    <div className="max-w-xl space-y-4">
      <h1 className="text-2xl font-semibold tracking-tight">Settings</h1>

      {suspendedEntry && (
        <Card className="border-destructive/30">
          <CardHeader>
            <CardTitle className="flex items-center gap-2 text-base text-destructive">
              <ShieldAlert className="h-4 w-4" />
              Your membership is suspended
            </CardTitle>
          </CardHeader>
          <CardContent className="space-y-2 text-sm">
            <p>
              Value events, backing, and sign-off are unavailable while
              suspended. An administrator must reactivate your account.
            </p>
            <p className="text-xs text-muted-foreground">
              Recorded reason: {suspendedEntry.reason} ·{" "}
              {new Date(suspendedEntry.decided_at).toLocaleDateString()}
            </p>
          </CardContent>
        </Card>
      )}

      {member?.status === "revoked" && (
        <Card className="border-destructive/30">
          <CardHeader>
            <CardTitle className="flex items-center gap-2 text-base text-destructive">
              <ShieldAlert className="h-4 w-4" />
              Membership revoked
            </CardTitle>
          </CardHeader>
          <CardContent className="text-sm">
            Your membership has been revoked. Contact an administrator if you
            believe this is in error.
          </CardContent>
        </Card>
      )}

      {member?.status === "pending" && !error && (
        <Card>
          <CardHeader>
            <CardTitle className="flex items-center gap-2 text-base">
              <BadgeCheck className="h-4 w-4 text-amber-500" />
              Pending activation
            </CardTitle>
          </CardHeader>
          <CardContent className="text-sm">
            An administrator is still reviewing your membership. You will unlock
            the network once activated.
          </CardContent>
        </Card>
      )}

      <Card>
        <CardHeader>
          <CardTitle className="text-base">Account</CardTitle>
        </CardHeader>
        <CardContent className="space-y-4 text-sm">
          <div className="flex justify-between">
            <span className="text-muted-foreground">Email</span>
            <span>{member?.metadata?.email || "—"}</span>
          </div>
          <div className="flex items-center justify-between">
            <span className="text-muted-foreground">Theme</span>
            <ThemeToggle />
          </div>
        </CardContent>
      </Card>

      <Card>
        <CardHeader>
          <CardTitle className="flex items-center gap-2 text-base">
            <ScrollText className="h-4 w-4 text-primary" />
            System rules
          </CardTitle>
        </CardHeader>
        <CardContent className="space-y-4 text-sm">
          <div className="flex justify-between">
            <span className="text-muted-foreground">Default currency</span>
            <span>{currencyDefault}</span>
          </div>
          <div className="flex justify-between">
            <span className="text-muted-foreground">Level 1 reward</span>
            <span>
              {percentages?.level_1 != null
                ? `${(percentages.level_1 * 100).toFixed(0)}%`
                : "—"}
            </span>
          </div>
          <div className="flex justify-between">
            <span className="text-muted-foreground">Level 2 reward</span>
            <span>
              {percentages?.level_2 != null
                ? `${(percentages.level_2 * 100).toFixed(0)}%`
                : "—"}
            </span>
          </div>
        </CardContent>
      </Card>

      {/* Rule editing lives here; groups are managed on /groups. */}
      {member?.status === "active" && <PayoutSettingsCard />}

      {isAdmin && <AdminRulesEditor rules={rules} />}
      {isAdmin && <AdminPayoutControls rules={rules} />}
    </div>
  );
}

/* -------------------------------------------------------------------------- */
/*  Admin: rule_config editor (currency, L1/L2 %, decay, cash redemption)      */
/* -------------------------------------------------------------------------- */

type RewardPercentages = { level_1?: number; level_2?: number };
type ScoreDecay = {
  decay_percent?: number;
  period_days?: number;
  vouch_grace_days?: number;
};

type RuleValue = string | number | undefined;

function AdminRulesEditor({
  rules,
}: {
  rules: Record<string, unknown> | null | undefined;
}) {
  if (!rules) {
    return (
      <Card>
        <CardHeader>
          <CardTitle className="flex items-center gap-2 text-base">
            <SlidersHorizontal className="h-4 w-4 text-primary" />
            Network rules
          </CardTitle>
        </CardHeader>
        <CardContent>
          <Skeleton className="h-40 w-full" />
        </CardContent>
      </Card>
    );
  }

  return <AdminRulesForm rules={rules} />;
}

function AdminRulesForm({ rules }: { rules: Record<string, unknown> }) {
  const percentages = (rules["reward_percentages"] ?? {}) as RewardPercentages;
  const decay = (rules["score_decay"] ?? {}) as ScoreDecay;
  const cash = (rules["cash_redemption"] ?? {}) as {
    conversion_rate?: number;
    min_points?: number;
  };
  const currencyDefault =
    typeof rules["currency_default"] === "string"
      ? (rules["currency_default"] as string)
      : "";

  const updateRule = useUpdateRuleConfig();
  const [currency, setCurrency] = useState(currencyDefault);
  const [l1, setL1] = useState<RuleValue>(
    percentages.level_1 != null ? String(percentages.level_1 * 100) : "",
  );
  const [l2, setL2] = useState<RuleValue>(
    percentages.level_2 != null ? String(percentages.level_2 * 100) : "",
  );
  const [decayPct, setDecayPct] = useState<RuleValue>(
    decay.decay_percent != null ? String(decay.decay_percent * 100) : "",
  );
  const [decayPeriod, setDecayPeriod] = useState<RuleValue>(
    decay.period_days != null ? String(decay.period_days) : "",
  );
  const [vouchGrace, setVouchGrace] = useState<RuleValue>(
    decay.vouch_grace_days != null ? String(decay.vouch_grace_days) : "",
  );
  const [conversion, setConversion] = useState<RuleValue>(
    cash.conversion_rate != null ? String(cash.conversion_rate) : "",
  );
  const [minPoints, setMinPoints] = useState<RuleValue>(
    cash.min_points != null ? String(cash.min_points) : "",
  );

  const num = (v: RuleValue) => {
    const n = Number(v);
    return Number.isFinite(n) ? n : null;
  };

  const saveCurrency = () => {
    const code = currency.trim().toUpperCase();
    if (!/^[A-Z0-9]{3,10}$/.test(code)) {
      return;
    }
    updateRule.mutate({
      key: "currency_default" satisfies RuleKey,
      value: code,
    });
  };

  const savePercentages = () => {
    const l1raw = num(l1);
    const l2raw = num(l2);
    if (
      l1raw === null ||
      l2raw === null ||
      l1raw < 0 ||
      l2raw < 0 ||
      l1raw / 100 + l2raw / 100 > 1
    )
      return;
    updateRule.mutate({
      key: "reward_percentages" satisfies RuleKey,
      value: { level_1: l1raw / 100, level_2: l2raw / 100 },
    });
  };

  const saveDecay = () => {
    const pctRaw = num(decayPct);
    const period = num(decayPeriod);
    const grace = num(vouchGrace);
    if (
      pctRaw === null ||
      pctRaw < 0 ||
      pctRaw > 100 ||
      period === null ||
      period <= 0 ||
      (grace !== null && grace < 0)
    )
      return;
    updateRule.mutate({
      key: "score_decay" satisfies RuleKey,
      value: {
        decay_percent: pctRaw / 100,
        period_days: period,
        ...(grace !== null ? { vouch_grace_days: Math.round(grace) } : {}),
      },
    });
  };

  const saveCash = () => {
    const rate = num(conversion);
    const min = num(minPoints);
    if (rate === null || rate <= 0 || (min !== null && min < 0)) return;
    updateRule.mutate({
      key: "cash_redemption" satisfies RuleKey,
      value: {
        conversion_rate: rate,
        ...(min !== null ? { min_points: min } : {}),
      },
    });
  };

  return (
    <Card>
      <CardHeader>
        <CardTitle className="flex items-center gap-2 text-base">
          <SlidersHorizontal className="h-4 w-4 text-primary" />
          Network rules
        </CardTitle>
        <CardDescription>
          How reward points are earned and cashed out. Every save replaces the
          whole rule and takes effect for the next event or request; points
          already minted and requests already made keep the values they were
          created with.
        </CardDescription>
      </CardHeader>
      <CardContent className="space-y-6 text-sm">
        <RuleRow
          label="Default currency"
          hint="The currency of payouts and the currency recorded for a won deal when the CRM sends none. Members can only request payouts in this currency. Change it only before any payout exists."
        >
          <div className="flex items-end gap-2">
            <LabeledInput
              id="rule-currency"
              label="Currency code"
              className="w-28"
              value={currency}
              onChange={setCurrency}
            />
            <Button
              size="sm"
              variant="outline"
              onClick={saveCurrency}
              disabled={
                updateRule.isPending ||
                !/^[A-Za-z0-9]{3,10}$/.test(currency.trim())
              }
            >
              {updateRule.isPending && (
                <Loader2 className="h-3 w-3 animate-spin" />
              )}
              Save
            </Button>
          </div>
        </RuleRow>

        <RuleRow
          label="Reward split (level 1 / level 2)"
          hint="When two people sign off a won deal, this share of its value is minted as reward points. Level 1 goes to the member who backs the person who brought the deal (or, when co-referrers were named, is split between them); level 2 goes to that member's own backer. The two together may not exceed 100 %; the rest is not paid out."
        >
          <div className="flex flex-wrap items-end gap-2">
            <LabeledInput
              id="rule-l1"
              label="Level 1 (%)"
              className="w-24"
              type="number"
              value={l1}
              onChange={setL1}
            />
            <LabeledInput
              id="rule-l2"
              label="Level 2 (%)"
              className="w-24"
              type="number"
              value={l2}
              onChange={setL2}
            />
            <Button
              size="sm"
              variant="outline"
              onClick={savePercentages}
              disabled={
                updateRule.isPending ||
                (num(l1) ?? -1) < 0 ||
                (num(l2) ?? -1) < 0 ||
                (num(l1) ?? 101) / 100 + (num(l2) ?? 101) / 100 > 1
              }
            >
              Save
            </Button>
          </div>
        </RuleRow>

        <RuleRow
          label="Score decay"
          hint="Planned: how much standing an inactive member would lose per period, and how long a skill vouch would hold that off. These values are stored and validated, but nothing applies them yet: no member's standing changes because of this rule today."
        >
          <div className="flex flex-wrap items-end gap-2">
            <LabeledInput
              id="rule-decay-pct"
              label="Decay per period (%)"
              className="w-32"
              type="number"
              value={decayPct}
              onChange={setDecayPct}
            />
            <LabeledInput
              id="rule-decay-period"
              label="Period (days)"
              className="w-28"
              type="number"
              value={decayPeriod}
              onChange={setDecayPeriod}
            />
            <LabeledInput
              id="rule-vouch-grace"
              label="Vouch grace (days)"
              className="w-32"
              type="number"
              value={vouchGrace}
              onChange={setVouchGrace}
            />
            <Button
              size="sm"
              variant="outline"
              onClick={saveDecay}
              disabled={
                updateRule.isPending ||
                (num(decayPct) ?? -1) < 0 ||
                (num(decayPct) ?? 2) / 100 > 1 ||
                (num(decayPeriod) ?? 0) <= 0 ||
                (num(vouchGrace) ?? 0) < 0
              }
            >
              Save
            </Button>
          </div>
        </RuleRow>

        <RuleRow
          label="Cash redemption"
          hint="The conversion rate is how much of the payout currency one reward point is worth; a request's points times the rate must come to a whole amount. The minimum is the fewest points a member may cash out in one request (empty means no minimum)."
        >
          <div className="flex flex-wrap items-end gap-2">
            <LabeledInput
              id="rule-conversion"
              label="Currency per point"
              className="w-28"
              type="number"
              value={conversion}
              onChange={setConversion}
            />
            <LabeledInput
              id="rule-min-points"
              label="Minimum points"
              className="w-28"
              type="number"
              value={minPoints}
              onChange={setMinPoints}
            />
            <Button
              size="sm"
              variant="outline"
              onClick={saveCash}
              disabled={
                updateRule.isPending ||
                (num(conversion) ?? 0) <= 0 ||
                (num(minPoints) ?? 0) < 0
              }
            >
              Save
            </Button>
          </div>
        </RuleRow>
      </CardContent>
    </Card>
  );
}

function LabeledInput({
  id,
  label,
  className,
  type,
  value,
  onChange,
}: {
  id: string;
  label: string;
  className: string;
  type?: "number";
  value: RuleValue;
  onChange: (v: string) => void;
}) {
  return (
    <div className="space-y-1">
      <Label htmlFor={id} className="text-xs text-muted-foreground">
        {label}
      </Label>
      <Input
        id={id}
        className={`h-8 ${className}`}
        {...(type ? { type } : {})}
        value={value ?? ""}
        onChange={(e) => onChange(e.target.value)}
      />
    </div>
  );
}

function RuleRow({
  label,
  hint,
  children,
}: {
  label: string;
  hint: string;
  children: React.ReactNode;
}) {
  return (
    <div className="space-y-2">
      <div>
        <p className="font-medium">{label}</p>
        <p className="text-xs text-muted-foreground">{hint}</p>
      </div>
      {children}
    </div>
  );
}
