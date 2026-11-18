// frontend/src/routes/propose-event.tsx
//
// API passthrough submission flow (Phase 2 / AGENTS.md §3). A partner wizard
// that stages the opportunity in the mutable opportunity_tracker table and
// submits it to the EXTERNAL CRM (ERPNext) through the central api.ts
// passthrough. Strictly no ledger writes: a value event only ever arises
// from the erpnext-webhook once ERPNext reports a won deal, followed by dual
// admin sign-off.
//
// UX directives wired here (prompt_for_freebuff):
//  - exactly the authorized MVP options A / B / D / E as choice cards,
//  - multi-select co-referrer tagging (referred_by_contact_ids) for D/E,
//  - an inline "My CRM pipeline" list so status needs no extra navigation,
//  - success toast: "Opportunity logged in CRM Pipeline."

import { createFileRoute } from "@tanstack/react-router";
import { useState } from "react";
import {
  BadgeCheck,
  Check,
  ChevronLeft,
  ChevronRight,
  Coins,
  Loader2,
  Send,
  ShieldX,
  Sparkles,
  Users,
} from "lucide-react";
import { toast } from "sonner";
import { requireAuth } from "@/lib/route-guards";
import { AppShell } from "@/components/layout/AppShell";
import {
  Card,
  CardContent,
  CardDescription,
  CardFooter,
  CardHeader,
  CardTitle,
} from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Badge } from "@/components/ui/badge";
import { Checkbox } from "@/components/ui/checkbox";
import { Skeleton } from "@/components/ui/skeleton";
import {
  useMyOpportunities,
  useSubmitOpportunity,
} from "@/hooks/use-opportunities";
import { useNetwork } from "@/hooks/use-network";
import { useCurrentMember } from "@/hooks/use-member";
import { displayOpportunityStatus } from "@/lib/opportunity-status";

export const Route = createFileRoute("/propose-event")({
  beforeLoad: () => requireAuth(),
  head: () => ({
    meta: [
      { title: "Propose Event — Network Tree" },
      {
        name: "description",
        content: "Submit an opportunity to the CRM pipeline.",
      },
    ],
  }),
  component: () => (
    <AppShell title="Propose Event">
      <ProposeEventPage />
    </AppShell>
  ),
});

const STEPS = ["Opportunity", "Details", "Review"] as const;

type OptionKey = "A" | "B" | "D" | "E";

/** Only the authorized MVP options (AGENTS.md §12) — nothing else. */
const OPTION_CARDS: {
  key: OptionKey;
  label: string;
  blurb: string;
  outsideParty: string;
  rewardHint: string;
}[] = [
  {
    key: "A",
    label: "Qualified Opportunity",
    blurb: "You spotted an opportunity Cygnite should chase.",
    outsideParty: "No outside party yet — Cygnite follows up",
    rewardHint: "Low reward weight · keeps your standing alive",
  },
  {
    key: "B",
    label: "Opportunity Converted",
    blurb: "An introduced deal became a signed, paid engagement.",
    outsideParty: "The client",
    rewardHint: "Full reward weight · earnings from the deal value",
  },
  {
    key: "D",
    label: "Introduction that leads to work",
    blurb: "You introduced members and they agreed a pilot or contract.",
    outsideParty: "The buyer",
    rewardHint: "Full reward weight · both sides confirm",
  },
  {
    key: "E",
    label: "Innovation Outcome",
    blurb: "A project reached funding, a grant or a pilot phase.",
    outsideParty: "The funder / investor",
    rewardHint: "High reward weight · documentary evidence needed",
  },
];

const optionLabel = (key: OptionKey) =>
  OPTION_CARDS.find((option) => option.key === key)?.label ?? key;

interface FormState {
  opportunityName: string;
  option: OptionKey | "";
  amount: string;
  currency: string;
  notes: string;
  referredBy: string[];
}

const INITIAL: FormState = {
  opportunityName: "",
  option: "",
  amount: "",
  currency: "",
  notes: "",
  referredBy: [],
};

function ProposeEventPage() {
  const { data: member } = useCurrentMember();
  const { data: network } = useNetwork();
  const [step, setStep] = useState(0);
  const [form, setForm] = useState<FormState>(INITIAL);
  const { data: pipeline, isLoading: pipelineLoading } = useMyOpportunities();
  const submit = useSubmitOpportunity(member?.id);

  // Active peers available as co-referrers (the caller is excluded).
  const peers = (network ?? []).filter(
    (n) => n.member_id !== member?.id && n.status === "active",
  );
  const peerName = (id: string) =>
    peers.find((peer) => peer.member_id === id)?.full_name ??
    peers.find((peer) => peer.member_id === id)?.email ??
    "Network member";

  const isDE = form.option === "D" || form.option === "E";

  const stepValid = (i: number): boolean => {
    if (i === 0) {
      return form.opportunityName.trim().length >= 3 && form.option !== "";
    }
    if (i === 1) {
      const amount = Number(form.amount);
      return (
        form.amount === "" ||
        (Number.isFinite(amount) && amount > 0 && amount <= 1e12)
      );
    }
    return true;
  };

  const set = (key: keyof FormState, value: string | string[]) =>
    setForm((f) => ({ ...f, [key]: value }));

  const toggleReferrer = (id: string) =>
    setForm((f) => ({
      ...f,
      referredBy: f.referredBy.includes(id)
        ? f.referredBy.filter((existing) => existing !== id)
        : [...f.referredBy, id],
    }));

  const handleSubmit = () => {
    if (!member) {
      toast.error("Submission failed", {
        description: "No member record is linked to this account yet.",
      });
      return;
    }
    submit.mutate(
      {
        opportunityType: form.option as OptionKey,
        opportunityName: form.opportunityName.trim(),
        amount: form.amount.trim() === "" ? null : Number(form.amount),
        currency:
          form.currency.trim() === ""
            ? null
            : form.currency.trim().toUpperCase(),
        notes: form.notes.trim() === "" ? null : form.notes.trim(),
        referredBy: isDE ? form.referredBy : [],
      },
      {
        onSuccess: () => {
          setForm(INITIAL);
          setStep(0);
        },
      },
    );
  };

  return (
    <div className="max-w-5xl space-y-6 lg:grid lg:grid-cols-[minmax(0,1fr)_20rem] lg:items-start lg:gap-8">
      <div className="space-y-6">
        <div>
          <h1 className="text-2xl font-semibold tracking-tight">
            Propose Event
          </h1>
          <p className="text-sm text-muted-foreground">
            Raise an opportunity for the CRM pipeline. Nothing is written to the
            network ledger until the deal is confirmed in ERPNext and signed off
            by two administrators.
          </p>
        </div>

        <Card>
          <CardHeader>
            <CardTitle className="flex items-center gap-2 text-base">
              <Sparkles className="h-4 w-4 text-primary" />
              Opportunity submission
            </CardTitle>
            <CardDescription>
              Step {step + 1} of {STEPS.length} · {STEPS[step]}
            </CardDescription>
          </CardHeader>

          <CardContent className="space-y-4">
            {step === 0 && (
              <>
                <div className="space-y-2">
                  <Label htmlFor="opp-name">Opportunity name</Label>
                  <Input
                    id="opp-name"
                    placeholder="e.g. Acme platform expansion"
                    value={form.opportunityName}
                    onChange={(e) => set("opportunityName", e.target.value)}
                    maxLength={200}
                  />
                </div>

                <div
                  className="space-y-2"
                  role="radiogroup"
                  aria-label="Referral option"
                >
                  <Label>What kind of opportunity is it?</Label>
                  <div className="grid gap-2 sm:grid-cols-2">
                    {OPTION_CARDS.map((card) => {
                      const selected = form.option === card.key;
                      return (
                        <button
                          key={card.key}
                          type="button"
                          role="radio"
                          aria-checked={selected}
                          onClick={() => set("option", card.key)}
                          className={`rounded-lg border p-3 text-left text-sm transition-colors ${
                            selected
                              ? "border-primary bg-primary/5"
                              : "bg-background hover:bg-accent/50"
                          }`}
                        >
                          <div className="flex items-center justify-between gap-2">
                            <span className="flex items-center gap-2 font-medium">
                              <Badge
                                variant="outline"
                                className={`text-[10px] ${selected ? "border-primary/40 text-primary" : ""}`}
                              >
                                Option {card.key}
                              </Badge>
                            </span>
                            {selected && (
                              <Check className="h-4 w-4 text-primary" />
                            )}
                          </div>
                          <p className="mt-1 font-medium">{card.label}</p>
                          <p className="mt-0.5 text-xs text-muted-foreground">
                            {card.blurb}
                          </p>
                          <p className="mt-1.5 text-[11px] text-muted-foreground">
                            <Users className="mr-1 inline h-3 w-3" />
                            {card.outsideParty}
                          </p>
                          <p className="text-[11px] text-muted-foreground">
                            <Coins className="mr-1 inline h-3 w-3" />
                            {card.rewardHint}
                          </p>
                        </button>
                      );
                    })}
                  </div>
                </div>
              </>
            )}

            {step === 1 && (
              <div className="space-y-4">
                <div className="grid grid-cols-3 gap-2">
                  <div className="col-span-2 space-y-2">
                    <Label htmlFor="opp-amount">Estimated value</Label>
                    <Input
                      id="opp-amount"
                      type="number"
                      min={0}
                      placeholder="e.g. 50000"
                      value={form.amount}
                      onChange={(e) => set("amount", e.target.value)}
                    />
                  </div>
                  <div className="space-y-2">
                    <Label htmlFor="opp-currency">Currency</Label>
                    <Input
                      id="opp-currency"
                      placeholder="KES"
                      value={form.currency}
                      onChange={(e) =>
                        set("currency", e.target.value.toUpperCase())
                      }
                    />
                  </div>
                </div>

                <div className="space-y-2">
                  <Label htmlFor="opp-notes">Notes (optional)</Label>
                  <Input
                    id="opp-notes"
                    placeholder="Anything the CRM owner should know"
                    value={form.notes}
                    onChange={(e) => set("notes", e.target.value)}
                    maxLength={2000}
                  />
                </div>

                {isDE ? (
                  <div className="space-y-2 rounded-md border p-3">
                    <div className="flex items-center justify-between gap-2">
                      <Label htmlFor="co-referrers">
                        Introduced / co-brokered by
                      </Label>
                      <span className="text-xs tabular-nums text-muted-foreground">
                        {form.referredBy.length} selected
                      </span>
                    </div>
                    <p className="text-xs text-muted-foreground">
                      Tag <strong>everyone</strong> who introduced or
                      co-brokered this deal — the Level 1 reward pool splits
                      equally among all tagged members.
                    </p>
                    {peers.length === 0 ? (
                      <p className="text-xs italic text-muted-foreground">
                        No other active members are visible yet — you can still
                        submit without co-referrers.
                      </p>
                    ) : (
                      <div
                        id="co-referrers"
                        className="max-h-44 space-y-1 overflow-y-auto pr-1"
                      >
                        {peers.map((peer) => (
                          <label
                            key={peer.member_id}
                            className="flex cursor-pointer items-center gap-2 rounded px-2 py-1.5 text-sm hover:bg-accent/50"
                          >
                            <Checkbox
                              checked={form.referredBy.includes(peer.member_id)}
                              onCheckedChange={() =>
                                toggleReferrer(peer.member_id)
                              }
                            />
                            <span className="truncate">
                              {peer.full_name || peer.email}
                            </span>
                          </label>
                        ))}
                      </div>
                    )}
                  </div>
                ) : (
                  <p className="rounded-md border bg-muted/40 p-3 text-xs text-muted-foreground">
                    Reward attribution for Options A and B follows your
                    permanent backing chain automatically — no co-referrers to
                    tag.
                  </p>
                )}
              </div>
            )}

            {step === 2 && (
              <div className="space-y-2 text-sm">
                <ReviewRow
                  label="Option"
                  value={`Option ${form.option} · ${optionLabel(form.option as OptionKey)}`}
                />
                <ReviewRow label="Opportunity" value={form.opportunityName} />
                <ReviewRow
                  label="Estimated value"
                  value={
                    form.amount
                      ? `${Number(form.amount).toLocaleString()} ${form.currency || "—"}`
                      : "—"
                  }
                />
                <ReviewRow
                  label="Co-referrers"
                  value={
                    isDE && form.referredBy.length > 0
                      ? form.referredBy.map(peerName).join(", ")
                      : "Backer chain (automatic)"
                  }
                />
                <div className="mt-3 rounded-lg border border-amber-500/30 bg-amber-500/10 p-3 text-xs text-amber-700 dark:text-amber-400">
                  <ShieldX className="mb-1 h-4 w-4" />
                  Submitting logs this in the CRM pipeline only. It is not a
                  value event: ledger records arise from the ERPNext webhook and
                  require dual admin sign-off.
                </div>
              </div>
            )}
          </CardContent>

          <CardFooter className="justify-between">
            <Button
              variant="ghost"
              onClick={() => setStep((s) => Math.max(0, s - 1))}
              disabled={step === 0 || submit.isPending}
            >
              <ChevronLeft className="h-4 w-4" /> Back
            </Button>

            {step < STEPS.length - 1 ? (
              <Button
                onClick={() => setStep((s) => s + 1)}
                disabled={!stepValid(step)}
              >
                Next <ChevronRight className="h-4 w-4" />
              </Button>
            ) : (
              <Button onClick={handleSubmit} disabled={submit.isPending}>
                {submit.isPending ? (
                  <Loader2 className="h-4 w-4 animate-spin" />
                ) : (
                  <Send className="h-4 w-4" />
                )}
                Submit to CRM Pipeline
              </Button>
            )}
          </CardFooter>
        </Card>
      </div>

      {/* Inline pipeline visibility — no extra tab needed for status. */}
      <Card>
        <CardHeader className="pb-3">
          <CardTitle className="text-base">My CRM pipeline</CardTitle>
          <CardDescription>
            Tracked opportunities and where they stand today.
          </CardDescription>
        </CardHeader>
        <CardContent className="space-y-2">
          {pipelineLoading ? (
            <Skeleton className="h-24 w-full" />
          ) : (pipeline?.rows ?? []).length === 0 ? (
            <p className="text-sm text-muted-foreground">
              No opportunities logged yet — your submissions will appear here
              right after you send them.
            </p>
          ) : (
            pipeline?.rows.map((opportunity) => (
              <div
                key={opportunity.id}
                className="rounded-md border px-3 py-2 text-sm"
              >
                <div className="flex items-start justify-between gap-2">
                  <p className="min-w-0 break-words font-medium">
                    {opportunity.title}
                  </p>
                  <Badge variant="outline" className="shrink-0 text-[10px]">
                    {opportunity.opportunity_type}
                  </Badge>
                </div>
                <div className="mt-1 flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-muted-foreground">
                  <BadgeCheck className="h-3.5 w-3.5 text-emerald-500" />
                  {displayOpportunityStatus(opportunity.status)}
                  {(opportunity.erpnext_lead_id ||
                    opportunity.crm_reference) && (
                    <span>
                      ·{" "}
                      {opportunity.erpnext_lead_id ?? opportunity.crm_reference}
                    </span>
                  )}
                  {opportunity.estimated_value != null && (
                    <span className="tabular-nums">
                      · {Number(opportunity.estimated_value).toLocaleString()}{" "}
                      {opportunity.currency ?? ""}
                    </span>
                  )}
                  <span>
                    · {new Date(opportunity.created_at).toLocaleDateString()}
                  </span>
                </div>
              </div>
            ))
          )}
          <p className="pt-2 text-xs text-muted-foreground">
            Won deals arrive automatically as pending value events after two
            admins sign off.
          </p>
        </CardContent>
      </Card>
    </div>
  );
}

function ReviewRow({ label, value }: { label: string; value: string }) {
  return (
    <div className="flex justify-between gap-4 border-b pb-1">
      <span className="text-muted-foreground">{label}</span>
      <span className="text-right break-all">{value}</span>
    </div>
  );
}
