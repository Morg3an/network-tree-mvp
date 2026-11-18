import { useEffect, useState } from "react";
import { Plus } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import {
  Sheet,
  SheetContent,
  SheetDescription,
  SheetHeader,
  SheetTitle,
  SheetTrigger,
} from "@/components/ui/sheet";
import { useAdminMembers } from "@/hooks/use-members";
import { useActiveRules } from "@/hooks/use-member";
import { useSubmitOpportunity } from "@/hooks/use-opportunities";

/**
 * Admin opportunity proposal. Architecture boundary (AGENTS.md §3): the
 * Submit button writes ONLY to the mutable opportunity_tracker staging
 * table (status "Submitted") and relays the lead to the ERPNext pipeline
 * via the CRM passthrough. The immutable value_event ledger is created
 * exclusively by the erpnext-webhook once the deal is converted in
 * ERPNext — never by this form.
 */
export function AdminProposeEventSheet() {
  const { data: members, isLoading } = useAdminMembers();
  const { data: rules } = useActiveRules();
  const [open, setOpen] = useState(false);
  const [actorId, setActorId] = useState("");
  const [opportunityType, setOpportunityType] = useState<"A" | "B" | "D" | "E">(
    "B",
  );
  const [opportunityName, setOpportunityName] = useState("");
  const [amount, setAmount] = useState("");
  const [reference, setReference] = useState("");
  const [description, setDescription] = useState("");
  const [submitting, setSubmitting] = useState(false);

  const activeMembers = (members ?? []).filter(
    (member) => member.status === "active",
  );
  const currency =
    typeof rules?.["currency_default"] === "string"
      ? rules["currency_default"]
      : "KES";

  // Submit through the same mutable staging + CRM passthrough mutation the
  // partner form uses. It touches opportunity_tracker (Status: "Submitted")
  // and the ERPNext pipeline only — no value_event row is ever created here.
  const submit = useSubmitOpportunity(actorId || undefined);

  useEffect(() => {
    if (!actorId && activeMembers[0]) setActorId(activeMembers[0].id);
  }, [activeMembers, actorId]);

  const onSubmit = () => {
    const parsedAmount = Number(amount);
    const name = opportunityName.trim();
    if (
      !actorId ||
      name.length < 3 ||
      !Number.isFinite(parsedAmount) ||
      parsedAmount <= 0
    ) {
      return;
    }
    const notes =
      description.trim() || reference.trim()
        ? [
            reference.trim() && `Reference: ${reference.trim()}`,
            description.trim(),
          ]
            .filter(Boolean)
            .join(" — ")
        : null;

    setSubmitting(true);
    submit.mutate(
      {
        opportunityType,
        opportunityName: name,
        amount: parsedAmount,
        currency,
        notes,
        referredBy: [],
      },
      {
        onSettled: () => {
          setSubmitting(false);
          setOpen(false);
          setOpportunityName("");
          setAmount("");
          setReference("");
          setDescription("");
        },
      },
    );
  };

  const pending = submitting || submit.isPending || isLoading;
  const valid =
    actorId &&
    opportunityName.trim().length >= 3 &&
    Number.isFinite(Number(amount)) &&
    Number(amount) > 0;

  return (
    <Sheet open={open} onOpenChange={setOpen}>
      <SheetTrigger asChild>
        <Button size="sm">
          <Plus className="h-4 w-4" /> Propose opportunity
        </Button>
      </SheetTrigger>
      <SheetContent className="w-full overflow-y-auto sm:max-w-md">
        <SheetHeader>
          <SheetTitle>Propose opportunity</SheetTitle>
          <SheetDescription>
            Logged to the CRM pipeline on behalf of the selected member. The
            immutable value event is created only when ERPNext converts the deal
            (webhook); two distinct admins then sign off.
          </SheetDescription>
        </SheetHeader>
        <div className="mt-6 space-y-4">
          <div className="space-y-2">
            <Label htmlFor="admin-event-actor">Actor</Label>
            <select
              id="admin-event-actor"
              className="h-9 w-full rounded-md border border-input bg-background px-3 text-sm"
              value={actorId}
              onChange={(event) => setActorId(event.target.value)}
              disabled={pending}
            >
              {activeMembers.map((member) => (
                <option key={member.id} value={member.id}>
                  {String(
                    member.metadata?.full_name ||
                      member.metadata?.email ||
                      member.id,
                  )}
                </option>
              ))}
            </select>
          </div>
          <div className="space-y-2">
            <Label htmlFor="admin-event-type">Opportunity type</Label>
            <select
              id="admin-event-type"
              className="h-9 w-full rounded-md border border-input bg-background px-3 text-sm"
              value={opportunityType}
              onChange={(event) =>
                setOpportunityType(event.target.value as "A" | "B" | "D" | "E")
              }
              disabled={pending}
            >
              <option value="A">Option A — Qualified Opportunity</option>
              <option value="B">Option B — Opportunity Converted</option>
              <option value="D">
                Option D — Introduction That Leads to Work
              </option>
              <option value="E">Option E — Innovation Outcome</option>
            </select>
          </div>
          <div className="space-y-2">
            <Label htmlFor="admin-event-name">Opportunity name</Label>
            <Input
              id="admin-event-name"
              minLength={3}
              maxLength={200}
              value={opportunityName}
              onChange={(event) => setOpportunityName(event.target.value)}
              disabled={pending}
            />
          </div>
          <div className="space-y-2">
            <Label htmlFor="admin-event-amount">
              Estimated value ({currency})
            </Label>
            <Input
              id="admin-event-amount"
              type="number"
              min="0"
              value={amount}
              onChange={(event) => setAmount(event.target.value)}
              disabled={pending}
            />
          </div>
          <div className="space-y-2">
            <Label htmlFor="admin-event-reference">Reference (optional)</Label>
            <Input
              id="admin-event-reference"
              maxLength={100}
              value={reference}
              onChange={(event) => setReference(event.target.value)}
              disabled={pending}
            />
          </div>
          <div className="space-y-2">
            <Label htmlFor="admin-event-description">Description</Label>
            <Input
              id="admin-event-description"
              maxLength={500}
              value={description}
              onChange={(event) => setDescription(event.target.value)}
              disabled={pending}
            />
          </div>
          <p className="rounded-md border bg-muted/40 p-3 text-xs text-muted-foreground">
            Staging only — this submission never writes to the value_event
            ledger. A value event appears only after the erpnext-webhook records
            a converted deal, pending dual admin sign-off.
          </p>
          <Button
            className="w-full"
            onClick={onSubmit}
            disabled={pending || !valid}
          >
            {submitting || submit.isPending
              ? "Submitting to CRM pipeline…"
              : "Submit to CRM pipeline"}
          </Button>
        </div>
      </SheetContent>
    </Sheet>
  );
}
