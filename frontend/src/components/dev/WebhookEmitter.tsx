// frontend/src/components/dev/WebhookEmitter.tsx
//
// Dev-only panel: simulates an ERPNext webhook firing against the local
// stack so new value events can be pushed into the UI state without
// touching the CRM. It never renders outside development builds
// (import.meta.env.DEV is a build-time constant), and it only calls the
// real local erpnext-webhook function when VITE_ERPNEXT_WEBHOOK_SECRET is
// configured — otherwise it simulates locally in UI state only, so the
// secret is never hard-coded or shipped.

import { useState } from "react";
import { ChevronDown, ChevronUp, Radio, Loader2 } from "lucide-react";
import { toast } from "sonner";
import { useQueryClient } from "@tanstack/react-query";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { SUPABASE_URL } from "@/lib/supabase";
import { useActiveRules } from "@/hooks/use-member";
import { useMockSupabase } from "@/context/MockSupabaseProvider";
import { mockStore } from "@/lib/mock-data-engine";

const WEBHOOK_SECRET =
  (
    import.meta.env["VITE_ERPNEXT_WEBHOOK_SECRET"] as string | undefined
  )?.trim() ?? "";

export function WebhookEmitter() {
  const { isMockMode, resetMockState } = useMockSupabase();
  const queryClient = useQueryClient();
  const { data: rules } = useActiveRules();
  const currencyDefault = (rules?.["currency_default"] as string) ?? "KES";

  const [open, setOpen] = useState(false);
  const [sending, setSending] = useState(false);
  const [actorId, setActorId] = useState("");
  const [dealRef, setDealRef] = useState("DEAL-DEV-001");
  const [amount, setAmount] = useState("5000");
  const [contactId, setContactId] = useState("");
  const [lastResult, setLastResult] = useState<string>("");

  const emit = async () => {
    setSending(true);
    setLastResult("");
    const doc = {
      doctype: "Opportunity",
      name: dealRef,
      status: "Closed Won",
      amount: Number(amount) || 0,
      currency: currencyDefault,
      ...(contactId ? { contact_id: contactId } : {}),
      ...(actorId ? { member_id: actorId } : {}),
    };

    try {
      if (isMockMode) {
        const event = mockStore.emitMockWebhook(
          actorId || undefined,
          Number(amount),
          dealRef,
          currencyDefault,
        );
        setLastResult(
          JSON.stringify({ simulated: true, event_id: event.id }, null, 2),
        );
        toast.success("Mock ERPNext Webhook", {
          description: `Deal ${dealRef} is pending its first admin sign-off.`,
        });
        await queryClient.invalidateQueries();
        return;
      }
      if (!WEBHOOK_SECRET) {
        // Local simulation: no secret configured — the event is pushed as
        // dev UI state only (this toast/log), nothing hits the ledger.
        setLastResult(
          "Simulated locally (set VITE_ERPNEXT_WEBHOOK_SECRET to hit the real local function).",
        );
        toast.info("Simulated ERPNext Webhook", {
          description: `Deal ${dealRef} (${amount} ${currencyDefault}) simulated locally.`,
        });
        await queryClient.invalidateQueries();
        return;
      }

      const resp = await fetch(`${SUPABASE_URL}/functions/v1/erpnext-webhook`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "x-erpnext-webhook-secret": WEBHOOK_SECRET,
        },
        body: JSON.stringify({ doc }),
      });
      const body = await resp.json();
      setLastResult(JSON.stringify(body, null, 2));
      if (resp.ok) {
        toast.success(
          body.duplicate ? "Webhook Emitted (Duplicate)" : "Webhook Emitted",
          {
            description: body.duplicate
              ? "Event is an idempotent duplicate."
              : "Value event recorded and queued for admin sign-off.",
          },
        );
        await queryClient.invalidateQueries({ queryKey: ["value-events"] });
        await queryClient.invalidateQueries({
          queryKey: ["admin-system-events"],
        });
        await queryClient.invalidateQueries({ queryKey: ["my-rewards"] });
        await queryClient.invalidateQueries({ queryKey: ["current-member"] });
        await queryClient.invalidateQueries({ queryKey: ["network"] });
      } else {
        toast.error("Webhook Rejected", {
          description: `${body.error ?? resp.status}`,
        });
      }
    } catch (err) {
      toast.error("Webhook Failed", {
        description:
          err instanceof Error ? err.message : "Webhook emission failed.",
      });
    } finally {
      setSending(false);
    }
  };

  return (
    <div className="rounded-lg border border-dashed border-muted-foreground/40 bg-muted/30">
      <button
        type="button"
        onClick={() => setOpen((o) => !o)}
        className="flex w-full items-center gap-2 px-4 py-2 text-xs font-medium text-muted-foreground"
      >
        <Radio className="h-3.5 w-3.5 text-amber-500" />
        Dev panel — ERPNext webhook emitter
        {open ? (
          <ChevronUp className="ml-auto h-3.5 w-3.5" />
        ) : (
          <ChevronDown className="ml-auto h-3.5 w-3.5" />
        )}
      </button>
      {open && (
        <div className="space-y-3 px-4 pb-4 pt-1">
          <div className="grid gap-3 sm:grid-cols-2">
            <div className="space-y-1">
              <Label htmlFor="dev-actor" className="text-xs">
                Actor member UUID (optional)
              </Label>
              <Input
                id="dev-actor"
                className="h-8 text-xs"
                placeholder="d1111111-…"
                value={actorId}
                onChange={(e) => setActorId(e.target.value)}
              />
            </div>
            <div className="space-y-1">
              <Label htmlFor="dev-contact" className="text-xs">
                ERPNext contact ID (optional)
              </Label>
              <Input
                id="dev-contact"
                className="h-8 text-xs"
                placeholder="CONT-0001"
                value={contactId}
                onChange={(e) => setContactId(e.target.value)}
              />
            </div>
            <div className="space-y-1">
              <Label htmlFor="dev-ref" className="text-xs">
                Deal reference (idempotency key)
              </Label>
              <Input
                id="dev-ref"
                className="h-8 text-xs"
                value={dealRef}
                onChange={(e) => setDealRef(e.target.value)}
              />
            </div>
            <div className="space-y-1">
              <Label htmlFor="dev-amount" className="text-xs">
                Amount
              </Label>
              <Input
                id="dev-amount"
                className="h-8 text-xs"
                type="number"
                value={amount}
                onChange={(e) => setAmount(e.target.value)}
              />
            </div>
          </div>
          <div className="flex items-center gap-3">
            <Button size="sm" onClick={emit} disabled={sending}>
              {sending ? (
                <Loader2 className="h-3.5 w-3.5 animate-spin" />
              ) : null}
              Emit webhook
            </Button>
            <p className="text-[10px] text-muted-foreground">
              Development builds only — hidden in production bundles.
            </p>
            {isMockMode && (
              <Button
                size="sm"
                variant="ghost"
                onClick={() => {
                  resetMockState();
                  queryClient.invalidateQueries();
                }}
              >
                Reset mock data
              </Button>
            )}
          </div>
          {lastResult && (
            <pre className="max-h-40 overflow-auto rounded bg-background p-2 text-[10px] leading-relaxed">
              {lastResult}
            </pre>
          )}
        </div>
      )}
    </div>
  );
}

/** Renders the dev panel only in development builds; a no-op in production. */
export function DevOnlyWebhookEmitter() {
  if (!import.meta.env.DEV) return null;
  return <WebhookEmitter />;
}
