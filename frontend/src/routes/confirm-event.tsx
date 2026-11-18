// frontend/src/routes/confirm-event.tsx

import { createFileRoute, Link } from "@tanstack/react-router";
import { CheckCircle2, Loader2, ShieldCheck, AlertCircle } from "lucide-react";
import { z } from "zod";
import { verifyUserForConfirm } from "@/lib/route-guards";
import { AppShell } from "@/components/layout/AppShell";
import { Button } from "@/components/ui/button";
import {
  Card,
  CardContent,
  CardDescription,
  CardFooter,
  CardHeader,
  CardTitle,
} from "@/components/ui/card";
import { Skeleton } from "@/components/ui/skeleton";
import { Badge } from "@/components/ui/badge";
import { useCurrentMember } from "@/hooks/use-member";
import { useValueEvent, useConfirmValueEvent } from "@/hooks/use-value-events";

export const Route = createFileRoute("/confirm-event")({
  validateSearch: z.object({
    event_id: z.string().uuid().optional().catch(undefined),
  }),
  beforeLoad: () => verifyUserForConfirm(),
  head: () => ({
    meta: [
      { title: "Confirm Value Event — Network Tree" },
      {
        name: "description",
        content: "Review and approve a pending value event in Network Tree.",
      },
      { property: "og:title", content: "Confirm Value Event — Network Tree" },
      {
        property: "og:description",
        content: "Review and approve a pending value event in Network Tree.",
      },
      { name: "robots", content: "noindex" },
    ],
  }),
  component: () => (
    <AppShell title="Confirm Value Event">
      <ConfirmEvent />
    </AppShell>
  ),
});

function ConfirmEvent() {
  const { event_id } = Route.useSearch();
  const { data: currentMember, isLoading: memberLoading } = useCurrentMember();
  const {
    data: event,
    isLoading: eventLoading,
    error,
  } = useValueEvent(event_id);
  const confirmMutation = useConfirmValueEvent(event_id);

  if (!event_id) {
    return (
      <EmptyState
        title="No Event Specified"
        description="Please open the confirmation link you received or select a value event from your ledger."
      />
    );
  }

  if (eventLoading || memberLoading) {
    return (
      <div className="max-w-xl space-y-4">
        <Skeleton className="h-8 w-48" />
        <Skeleton className="h-64 w-full" />
      </div>
    );
  }

  if (error || !event) {
    return (
      <EmptyState
        title="Event Not Found"
        description="This value event could not be found or your account does not have authorization to view it."
      />
    );
  }

  const myMemberId = currentMember?.id;
  const isActor = !!myMemberId && event.actor_id === myMemberId;
  const alreadyApproved =
    !!myMemberId &&
    (event.approver_1_id === myMemberId || event.approver_2_id === myMemberId);
  const fullyConfirmed =
    event.status === "confirmed" ||
    (Boolean(event.approver_1_id) && Boolean(event.approver_2_id));

  const meta = event.metadata ?? {};
  const description =
    typeof meta["description"] === "string"
      ? meta["description"]
      : typeof meta["doctype"] === "string"
        ? `ERPNext ${meta["doctype"]}`
        : "—";

  const actorLabel =
    typeof meta["actor_name"] === "string"
      ? meta["actor_name"]
      : isActor
        ? "You (Actor)"
        : event.actor_id;

  const dealReference =
    typeof meta["erpnext_deal_id"] === "string"
      ? meta["erpnext_deal_id"]
      : typeof meta["event_reference"] === "string"
        ? meta["event_reference"]
        : "—";

  // currency is NOT NULL in the ledger — no fallback string (F2): if the row
  // somehow misses it, the amount shows without a locale currency rather than
  // in a silently assumed one.
  const formattedAmount = new Intl.NumberFormat(undefined, {
    style: "currency",
    currency: event.currency ?? undefined,
  }).format(Number(event.amount));

  return (
    <div className="max-w-xl space-y-4">
      <div className="flex items-center justify-between">
        <h1 className="text-2xl font-semibold tracking-tight">
          Confirm Value Event
        </h1>
        <Badge
          variant={fullyConfirmed ? "default" : "secondary"}
          className={
            fullyConfirmed
              ? "bg-emerald-500/10 text-emerald-500 border-emerald-500/20"
              : "bg-amber-500/10 text-amber-500 border-amber-500/20"
          }
        >
          {fullyConfirmed ? "Confirmed" : "Pending Sign-Off"}
        </Badge>
      </div>

      <Card>
        <CardHeader>
          <CardDescription>Verified Value Amount</CardDescription>
          <CardTitle className="text-4xl tabular-nums text-foreground">
            {formattedAmount}
          </CardTitle>
        </CardHeader>
        <CardContent className="space-y-3 text-sm">
          <DetailRow label="Currency" value={event.currency ?? "—"} />
          <DetailRow label="Actor" value={actorLabel} />
          <DetailRow label="Deal Reference" value={dealReference} />
          <DetailRow label="Description" value={description} />
          <DetailRow
            label="Approver 1"
            value={event.approver_1_id ? "Signed" : "Pending"}
          />
          <DetailRow
            label="Approver 2"
            value={event.approver_2_id ? "Signed" : "Pending"}
          />
          <DetailRow
            label="Created At"
            value={new Date(event.created_at).toLocaleString()}
          />
        </CardContent>

        <CardFooter className="pt-2">
          {fullyConfirmed ? (
            <div className="flex w-full items-center justify-center gap-2 rounded-md bg-emerald-500/10 p-3 text-sm font-medium text-emerald-500">
              <CheckCircle2 className="h-4 w-4" />
              This value event is fully confirmed by dual approvers.
            </div>
          ) : alreadyApproved ? (
            <div className="flex w-full items-center justify-center gap-2 rounded-md bg-primary/10 p-3 text-sm font-medium text-primary">
              <ShieldCheck className="h-4 w-4" />
              You have already signed off on this event. Awaiting second
              approval.
            </div>
          ) : isActor ? (
            <div className="flex w-full items-center justify-center gap-2 rounded-md bg-amber-500/10 p-3 text-sm font-medium text-amber-500">
              <AlertCircle className="h-4 w-4" />
              As the beneficiary/actor, you cannot approve your own value event.
            </div>
          ) : (
            <Button
              className="w-full"
              onClick={() => confirmMutation.mutate()}
              disabled={confirmMutation.isPending}
            >
              {confirmMutation.isPending && (
                <Loader2 className="mr-2 h-4 w-4 animate-spin" />
              )}
              Approve & Confirm Value Event
            </Button>
          )}
        </CardFooter>
      </Card>
    </div>
  );
}

function DetailRow({ label, value }: { label: string; value: string }) {
  return (
    <div className="flex justify-between gap-4 border-b border-border/50 pb-2 last:border-0 last:pb-0">
      <span className="text-muted-foreground">{label}</span>
      <span className="font-medium break-all text-right">{value}</span>
    </div>
  );
}

function EmptyState({
  title,
  description,
}: {
  title: string;
  description: string;
}) {
  return (
    <div className="max-w-xl space-y-4">
      <h1 className="text-2xl font-semibold tracking-tight">{title}</h1>
      <p className="text-sm text-muted-foreground">{description}</p>
      <Button asChild variant="outline">
        <Link to="/dashboard">Back to Overview</Link>
      </Button>
    </div>
  );
}
