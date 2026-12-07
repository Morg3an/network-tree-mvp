import { useState } from "react";
import { createFileRoute } from "@tanstack/react-router";
import { requireAuth } from "@/lib/route-guards";
import { AppShell } from "@/components/layout/AppShell";
import { ThemeToggle } from "@/components/layout/ThemeToggle";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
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
  Users,
  Plus,
  Trash2,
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

      {/* Consolidated configuration (UX audit): rule editing AND practice
          groups live in /settings — no separate admin settings tab. */}
      {member?.status === "active" && <PayoutSettingsCard />}

      {isAdmin && <AdminRulesEditor rules={rules} />}
      {isAdmin && <AdminPayoutControls rules={rules} />}
      {isAdmin && <PracticeGroupsEditor rules={rules} />}
    </div>
  );
}

/* -------------------------------------------------------------------------- */
/*  Admin: practice groups editor (rule_config key: practice_groups)          */
/* -------------------------------------------------------------------------- */

interface GroupDraft {
  name: string;
  benefit: string;
  minScore: string;
}

function PracticeGroupsEditor({
  rules,
}: {
  rules: Record<string, unknown> | null | undefined;
}) {
  const existing = Array.isArray(rules?.["practice_groups"])
    ? (rules!["practice_groups"] as unknown[])
    : [];

  const [drafts, setDrafts] = useState<GroupDraft[]>(
    existing.map((entry) => {
      const group = entry as Record<string, unknown>;
      return {
        name: String(group.name ?? ""),
        benefit: String(group.benefit ?? ""),
        minScore:
          group.minimum_own_score == null
            ? ""
            : String(Number(group.minimum_own_score)),
      };
    }),
  );

  const updateRule = useUpdateRuleConfig();

  const setDraft = (index: number, patch: Partial<GroupDraft>) =>
    setDrafts((list) =>
      list.map((draft, i) => (i === index ? { ...draft, ...patch } : draft)),
    );

  const saveGroups = () => {
    const value = drafts
      .filter((draft) => draft.name.trim() !== "")
      .map((draft) => ({
        name: draft.name.trim().slice(0, 100),
        benefit: draft.benefit.trim().slice(0, 250),
        minimum_own_score:
          draft.minScore.trim() === "" ||
          !Number.isFinite(Number(draft.minScore))
            ? null
            : Math.max(0, Number(draft.minScore)),
      }));
    updateRule.mutate({ key: "practice_groups", value });
  };

  const dirty =
    JSON.stringify(existing) !==
    JSON.stringify(
      drafts
        .filter((draft) => draft.name.trim() !== "")
        .map((draft) => ({
          name: draft.name.trim().slice(0, 100),
          benefit: draft.benefit.trim().slice(0, 250),
          minimum_own_score:
            draft.minScore.trim() === "" ||
            !Number.isFinite(Number(draft.minScore))
              ? null
              : Math.max(0, Number(draft.minScore)),
        })),
    );

  return (
    <Card>
      <CardHeader>
        <CardTitle className="flex items-center gap-2 text-base">
          <Users className="h-4 w-4 text-primary" />
          Practice groups
        </CardTitle>
      </CardHeader>
      <CardContent className="space-y-4 text-sm">
        <p className="text-xs text-muted-foreground">
          Published to the Groups page for all partners. Leave the standing bar
          empty for an open group.
        </p>

        {drafts.map((draft, index) => (
          <div key={index} className="space-y-2 rounded-md border p-3">
            <div className="flex items-start gap-2">
              <div className="min-w-0 flex-1 space-y-2">
                <Input
                  placeholder="Group name"
                  value={draft.name}
                  onChange={(e) => setDraft(index, { name: e.target.value })}
                  maxLength={100}
                />
                <Input
                  placeholder="What members gain (benefit)"
                  value={draft.benefit}
                  onChange={(e) => setDraft(index, { benefit: e.target.value })}
                  maxLength={250}
                />
                <div className="flex items-center gap-2">
                  <Input
                    className="w-40"
                    type="number"
                    min={0}
                    placeholder="Standing bar (optional)"
                    value={draft.minScore}
                    onChange={(e) =>
                      setDraft(index, { minScore: e.target.value })
                    }
                  />
                  <span className="text-xs text-muted-foreground">pts</span>
                </div>
              </div>
              <Button
                size="icon"
                variant="ghost"
                aria-label={`Remove group ${draft.name || index + 1}`}
                onClick={() =>
                  setDrafts((list) => list.filter((_, i) => i !== index))
                }
              >
                <Trash2 className="h-4 w-4" />
              </Button>
            </div>
          </div>
        ))}

        <div className="flex items-center justify-between">
          <Button
            size="sm"
            variant="outline"
            onClick={() =>
              setDrafts((list) => [
                ...list,
                { name: "", benefit: "", minScore: "" },
              ])
            }
          >
            <Plus className="h-4 w-4" /> Add group
          </Button>
          <Button
            size="sm"
            variant="outline"
            onClick={saveGroups}
            disabled={updateRule.isPending || !dirty}
          >
            {updateRule.isPending && (
              <Loader2 className="h-3 w-3 animate-spin" />
            )}
            Publish groups
          </Button>
        </div>
      </CardContent>
    </Card>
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
          Network rules (rule_config)
        </CardTitle>
      </CardHeader>
      <CardContent className="space-y-6 text-sm">
        <RuleRow
          label="Default currency"
          hint="Applied when a webhook or payout omits a currency."
        >
          <div className="flex gap-2">
            <Input
              className="h-8 w-28"
              value={currency}
              onChange={(e) => setCurrency(e.target.value)}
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
          label="L1 / L2 reward percentages"
          hint="Parts of a confirmed event's value paid to the direct backer and to their backer."
        >
          <div className="flex gap-2">
            <Input
              className="h-8 w-20"
              type="number"
              value={l1}
              onChange={(e) => setL1(e.target.value)}
            />
            <Input
              className="h-8 w-20"
              type="number"
              value={l2}
              onChange={(e) => setL2(e.target.value)}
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
          hint="Per-period decay fraction; vouches defer decay for the grace window."
        >
          <div className="flex gap-2">
            <Input
              className="h-8 w-20"
              type="number"
              title="% decay per period"
              value={decayPct}
              onChange={(e) => setDecayPct(e.target.value)}
            />
            <Input
              className="h-8 w-24"
              type="number"
              title="period (days)"
              placeholder="days"
              value={decayPeriod}
              onChange={(e) => setDecayPeriod(e.target.value)}
            />
            <Input
              className="h-8 w-32"
              type="number"
              title="vouch grace (days)"
              placeholder="vouch days"
              value={vouchGrace}
              onChange={(e) => setVouchGrace(e.target.value)}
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
          hint="Conversion rate and minimum redeemable points."
        >
          <div className="flex gap-2">
            <Input
              className="h-8 w-24"
              type="number"
              value={conversion}
              onChange={(e) => setConversion(e.target.value)}
            />
            <Input
              className="h-8 w-28"
              type="number"
              placeholder="min pts"
              value={minPoints}
              onChange={(e) => setMinPoints(e.target.value)}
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
