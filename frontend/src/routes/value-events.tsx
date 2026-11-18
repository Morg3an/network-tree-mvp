// frontend/src/routes/value-events.tsx

import { createFileRoute } from "@tanstack/react-router";
import { useState } from "react";
import {
  ArrowRight,
  BadgeCheck,
  CheckCircle2,
  Clock,
  Coins,
  Loader2,
  ShieldCheck,
} from "lucide-react";
import { requireAuth } from "@/lib/route-guards";
import { AppShell } from "@/components/layout/AppShell";
import { Button } from "@/components/ui/button";
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from "@/components/ui/card";
import { Skeleton } from "@/components/ui/skeleton";
import { Badge } from "@/components/ui/badge";
import {
  Sheet,
  SheetContent,
  SheetDescription,
  SheetHeader,
  SheetTitle,
} from "@/components/ui/sheet";
import {
  useValueEvents,
  useAdminSignedOffEvents,
  useValueEventDetail,
  useConfirmValueEvent,
  type EventDetail,
  type MyValueEventRow,
} from "@/hooks/use-value-events";
import { displayValueEventActor } from "@/lib/value-event-display";
import {
  useIsAdmin,
  useActiveRules,
  useCurrentMember,
} from "@/hooks/use-member";
import type { ValueEvent } from "@/types/database";
import { AdminProposeEventSheet } from "@/components/events/AdminProposeEventSheet";

export const Route = createFileRoute("/value-events")({
  beforeLoad: () => requireAuth(),
  head: () => ({
    meta: [
      { title: "Value Events — Network Tree" },
      {
        name: "description",
        content: "Browse value events visible to your Network Tree account.",
      },
      { property: "og:title", content: "Value Events — Network Tree" },
      {
        property: "og:description",
        content: "Browse value events visible to your Network Tree account.",
      },
    ],
  }),
  component: () => (
    <AppShell title="Value Events">
      <ValueEventsPage />
    </AppShell>
  ),
});

const PAGE_SIZE = 10;

function ValueEventsPage() {
  const { data: isAdmin } = useIsAdmin();
  const { data: rules } = useActiveRules();
  const defaultCurrency = (rules?.["currency_default"] as string) ?? "KES";
  const [detailEventId, setDetailEventId] = useState<string | null>(null);

  return (
    <div className="max-w-3xl space-y-6">
      {/* My value events — visible to everyone via my_rewards */}
      <MyValueEventsList
        onOpen={setDetailEventId}
        defaultCurrency={defaultCurrency}
        isAdmin={isAdmin === true}
      />

      {/* Admin-only: complete system ledger (RLS grants admins all rows). */}
      {isAdmin && (
        <AdminSignedOffList
          onOpen={setDetailEventId}
          defaultCurrency={defaultCurrency}
        />
      )}

      {/* Phase 2: detailed read-only view of a clicked event. */}
      <ValueEventDetailDialog
        eventId={detailEventId}
        onOpenChange={(open) => !open && setDetailEventId(null)}
        defaultCurrency={defaultCurrency}
      />
    </div>
  );
}

/* -------------------------------------------------------------------------- */
/*  Member section: value events where the caller has reward shares           */
/* -------------------------------------------------------------------------- */

function MyValueEventsList({
  onOpen,
  defaultCurrency,
  isAdmin,
}: {
  onOpen: (eventId: string) => void;
  defaultCurrency: string;
  isAdmin: boolean;
}) {
  const [page, setPage] = useState(0);
  const { data, isLoading, error } = useValueEvents({
    page,
    pageSize: PAGE_SIZE,
  });

  const totalPages = Math.max(1, Math.ceil((data?.count ?? 0) / PAGE_SIZE));

  return (
    <div className="space-y-4">
      <div className="flex items-center justify-between">
        <h1 className="text-2xl font-semibold tracking-tight">Value Events</h1>
        <div className="flex items-center gap-3">
          <span className="text-sm text-muted-foreground">
            {data?.count ?? 0} total events
          </span>
          {isAdmin && <AdminProposeEventSheet />}
        </div>
      </div>

      <Card>
        <CardHeader>
          <CardTitle className="flex items-center gap-2 text-base">
            <Coins className="h-4 w-4 text-primary" />
            My Events
          </CardTitle>
          <CardDescription>
            Value events where you receive reward points through your backing
            chain or where you are the actor.
          </CardDescription>
        </CardHeader>
        <CardContent className="divide-y divide-border/60 p-0 pt-0">
          {isLoading &&
            Array.from({ length: 4 }).map((_, i) => (
              <div key={i} className="p-4">
                <Skeleton className="h-6 w-full" />
              </div>
            ))}

          {error && (
            <p className="p-4 text-sm text-destructive">
              Couldn't load value events. Please try again.
            </p>
          )}

          {!isLoading && data?.rows.length === 0 && (
            <p className="p-4 text-sm text-muted-foreground">
              No value events recorded for this account yet.
            </p>
          )}

          {data?.rows.map((r) => (
            <MyValueEventRow
              key={r.reward_id}
              row={r}
              onOpen={onOpen}
              defaultCurrency={defaultCurrency}
            />
          ))}
        </CardContent>
      </Card>

      {totalPages > 1 && (
        <div className="flex items-center justify-between text-sm">
          <Button
            variant="outline"
            size="sm"
            disabled={page === 0}
            onClick={() => setPage((p) => p - 1)}
          >
            Previous
          </Button>
          <span className="text-muted-foreground">
            Page {page + 1} of {totalPages}
          </span>
          <Button
            variant="outline"
            size="sm"
            disabled={page + 1 >= totalPages}
            onClick={() => setPage((p) => p + 1)}
          >
            Next
          </Button>
        </div>
      )}
    </div>
  );
}

function MyValueEventRow({
  row,
  onOpen,
  defaultCurrency,
}: {
  row: MyValueEventRow;
  onOpen: (eventId: string) => void;
  defaultCurrency: string;
}) {
  const isConfirmed = row.event_status === "confirmed";
  // Two-stage pending copy (Lovable parity): an event with no first
  // signature is "Awaiting first approver"; once approver 1 is stamped it
  // becomes "Awaiting co-signer". Falls back to the generic label when the
  // projection predates the approver columns.
  const pendingLabel =
    row.approver_1_id == null
      ? "Awaiting first approver"
      : "Awaiting co-signer";
  const currency = row.currency || defaultCurrency;

  return (
    <button
      type="button"
      onClick={() => onOpen(row.value_event_id)}
      className="flex w-full items-center justify-between p-4 text-left text-sm transition-colors hover:bg-accent/50"
    >
      <div className="flex items-center gap-3">
        {isConfirmed ? (
          <CheckCircle2 className="h-4 w-4 text-emerald-500" />
        ) : (
          <Clock className="h-4 w-4 text-amber-500" />
        )}
        <div>
          <div className="flex items-center gap-2">
            <span className="font-medium tabular-nums">
              Level {row.level} · {Number(row.amount).toLocaleString()}{" "}
              {currency}
            </span>
            <Badge
              variant={isConfirmed ? "default" : "secondary"}
              className={
                isConfirmed
                  ? "bg-emerald-500/10 text-emerald-500 text-xs border-emerald-500/20"
                  : "bg-amber-500/10 text-amber-500 text-xs border-amber-500/20"
              }
            >
              {isConfirmed ? "Confirmed" : pendingLabel}
            </Badge>
          </div>
          <span className="text-xs text-muted-foreground">
            {row.event_description || row.event_reference || "Value event"} ·
            event total {Number(row.event_amount).toLocaleString()} {currency} ·{" "}
            {new Date(row.event_created_at).toLocaleDateString()}
          </span>
        </div>
      </div>

      <div className="flex items-center gap-1 text-xs text-muted-foreground">
        <span>View Details</span>
        <ArrowRight className="h-3.5 w-3.5" />
      </div>
    </button>
  );
}

/* -------------------------------------------------------------------------- */
/*  Admin section: complete system event ledger                                */
/* -------------------------------------------------------------------------- */

function AdminSignedOffList({
  onOpen,
  defaultCurrency,
}: {
  onOpen: (eventId: string) => void;
  defaultCurrency: string;
}) {
  const [page, setPage] = useState(0);
  const { data, isLoading, error } = useAdminSignedOffEvents({
    page,
    pageSize: PAGE_SIZE,
  });

  const totalPages = Math.max(1, Math.ceil((data?.count ?? 0) / PAGE_SIZE));

  return (
    <div className="space-y-4">
      <Card>
        <CardHeader>
          <CardTitle className="flex items-center gap-2 text-base">
            <ShieldCheck className="h-4 w-4 text-primary" />
            System value events ({data?.count ?? 0})
          </CardTitle>
          <CardDescription>
            Every value event in the ledger. Pending events are awaiting the
            second distinct administrator's sign-off.
          </CardDescription>
        </CardHeader>
        <CardContent className="divide-y divide-border/60 p-0 pt-0">
          {isLoading &&
            Array.from({ length: 3 }).map((_, i) => (
              <div key={i} className="p-4">
                <Skeleton className="h-6 w-full" />
              </div>
            ))}

          {error && (
            <p className="p-4 text-sm text-destructive">
              Couldn't load system events. Please try again.
            </p>
          )}

          {!isLoading && data?.rows.length === 0 && (
            <p className="p-4 text-sm text-muted-foreground">
              No value events have been recorded yet.
            </p>
          )}

          {data?.rows.map((r) => (
            <AdminEventRow
              key={r.id}
              event={r}
              onOpen={onOpen}
              defaultCurrency={defaultCurrency}
            />
          ))}
        </CardContent>
      </Card>

      {totalPages > 1 && (
        <div className="flex items-center justify-between text-sm">
          <Button
            variant="outline"
            size="sm"
            disabled={page === 0}
            onClick={() => setPage((p) => p - 1)}
          >
            Previous
          </Button>
          <span className="text-muted-foreground">
            Page {page + 1} of {totalPages}
          </span>
          <Button
            variant="outline"
            size="sm"
            disabled={page + 1 >= totalPages}
            onClick={() => setPage((p) => p + 1)}
          >
            Next
          </Button>
        </div>
      )}
    </div>
  );
}

/* -------------------------------------------------------------------------- */
/*  Detailed read-only value event view (RPC-first, server visibility).       */
/* -------------------------------------------------------------------------- */

function ValueEventDetailDialog({
  eventId,
  onOpenChange,
  defaultCurrency,
}: {
  eventId: string | null;
  onOpenChange: (open: boolean) => void;
  defaultCurrency: string;
}) {
  const {
    data: detail,
    isLoading,
    error,
  } = useValueEventDetail(eventId ?? undefined);
  const signOff = useConfirmValueEvent(eventId ?? undefined);
  const { data: isAdmin } = useIsAdmin();
  const { data: currentMember } = useCurrentMember();

  // Dual sign-off state (AGENTS.md §9.4 maker-checker). The approver slots on
  // value_event reference public.member(id), so the current member row id is
  // the comparison handle — the same one confirm-event.tsx and the RPC use.
  const myMemberId = currentMember?.id;
  const alreadySigned =
    !!myMemberId &&
    (detail?.event.approver_1_id === myMemberId ||
      detail?.event.approver_2_id === myMemberId);

  // Which approval slot this sign-off would fill: unused slot 1 first,
  // otherwise slot 2 (the event is open iff either slot is still null).
  const signingSlot = detail && detail.event.approver_1_id == null ? 1 : 2;

  const fullyConfirmed =
    detail?.event.approver_1_id !== null &&
    detail?.event.approver_2_id !== null;

  // The button only exists while the current admin has NOT yet signed and a
  // slot is still open.
  const canSign =
    isAdmin &&
    detail?.event.status === "pending_confirmation" &&
    !fullyConfirmed &&
    !alreadySigned;

  const meta = (detail?.event.metadata ?? {}) as Record<
    string,
    string | number
  >;

  return (
    <Sheet open={eventId !== null} onOpenChange={onOpenChange}>
      <SheetContent
        onEscapeKeyDown={() => onOpenChange(false)}
        className="w-full overflow-y-auto sm:max-w-xl"
      >
        <SheetHeader>
          <SheetTitle className="flex items-center gap-2 text-base">
            <Coins className="h-4 w-4 text-primary" />
            Value Event
          </SheetTitle>
          <SheetDescription>
            Read-only — the ledger is append-only. Sign-off decisions are
            recorded through the confirm RPC and can never be edited.
          </SheetDescription>
        </SheetHeader>

        {isLoading && (
          <div className="space-y-2">
            <Skeleton className="h-6 w-full" />
            <Skeleton className="h-6 w-2/3" />
            <Skeleton className="h-6 w-1/2" />
          </div>
        )}

        {error && (
          <p className="text-sm text-destructive">
            {error instanceof Error && error.message.includes("Not authorized")
              ? "This event is not visible to your network position."
              : "Failed to load the event. Please try again."}
          </p>
        )}

        {detail && (
          <EventDetailBody
            detail={detail}
            meta={meta}
            canSign={canSign === true}
            alreadySigned={alreadySigned === true}
            signingSlot={signingSlot}
            signOffPending={signOff.isPending === true}
            onSignOff={() => signOff.mutate()}
            defaultCurrency={defaultCurrency}
          />
        )}
      </SheetContent>
    </Sheet>
  );
}

function EventDetailBody({
  detail,
  meta,
  canSign,
  alreadySigned,
  signingSlot,
  signOffPending,
  onSignOff,
  defaultCurrency,
}: {
  detail: NonNullable<EventDetail>;
  meta: Record<string, string | number>;
  canSign: boolean;
  alreadySigned: boolean;
  /** Which approval slot this admin's sign-off would fill (1 or 2). */
  signingSlot: 1 | 2;
  signOffPending: boolean;
  onSignOff: () => void;
  defaultCurrency: string;
}) {
  const currency = detail.event.currency || defaultCurrency;

  return (
    <div className="space-y-4 text-sm">
      <div className="flex items-center justify-between">
        <StatusBadge status={detail.event.status} />
        <span className="font-semibold tabular-nums">
          {Number(detail.event.amount).toLocaleString()} {currency}
        </span>
      </div>

      <DetailField label="Event ID" value={detail.event.id} mono />
      <DetailField
        label="Description"
        value={(meta["description"] as string) ?? "—"}
      />
      <DetailField
        label="Reference"
        value={(meta["event_reference"] as string) ?? "—"}
      />
      <DetailField
        label="Deal ID (ERPNext)"
        value={(meta["erpnext_deal_id"] as string) ?? "—"}
      />
      <DetailField
        label="Actor"
        value={displayValueEventActor(
          detail.actor_name,
          detail.actor_email,
          detail.event.metadata,
        )}
      />
      <DetailField
        label="Created"
        value={new Date(detail.event.created_at).toLocaleString()}
      />
      <DetailField
        label="Approver 1"
        value={
          detail.approver_1_name
            ? `${detail.approver_1_name} ✓`
            : "Awaiting signature"
        }
      />
      <DetailField
        label="Approver 2"
        value={
          detail.approver_2_name
            ? `${detail.approver_2_name} ✓`
            : "Awaiting co-signer"
        }
      />

      {detail.approvals && detail.approvals.length > 0 && (
        <div>
          <p className="mb-1 text-xs font-medium text-muted-foreground">
            Sign-off ledger (append-only)
          </p>
          <ul className="space-y-1">
            {detail.approvals.map((a) => (
              <li
                key={a.id}
                className="flex items-center justify-between rounded border px-3 py-1.5 text-xs"
              >
                <div className="flex items-center gap-1.5">
                  <CheckCircle2 className="h-3.5 w-3.5 text-emerald-500" />
                  <span className="font-medium">
                    {a.approver_name ?? a.approver_id}
                  </span>
                  <Badge variant="outline" className="text-[9px]">
                    {a.approval_type}
                  </Badge>
                </div>
                <span className="text-[10px] text-muted-foreground">
                  {new Date(a.created_at).toLocaleString()}
                </span>
              </li>
            ))}
          </ul>
        </div>
      )}

      <div>
        <p className="mb-1 text-xs font-medium text-muted-foreground">
          Reward points paid
        </p>
        {detail.shares.length === 0 ? (
          <p className="text-xs text-muted-foreground">
            No reward points recorded for this event yet.
          </p>
        ) : (
          <ul className="space-y-1">
            {detail.shares.map((s) => (
              <li
                key={s.reward_id}
                className="flex justify-between rounded border px-3 py-1.5"
              >
                <span>
                  L{s.level} · {s.recipient_name ?? s.recipient_id}
                </span>
                <span className="tabular-nums">
                  {Number(s.amount).toLocaleString()} {currency}
                </span>
              </li>
            ))}
          </ul>
        )}
      </div>

      {/* Maker-checker: hide the action once this admin has signed their
          slot, even while the event is still awaiting the second signer. */}
      {alreadySigned ? (
        <p
          className="rounded-md border border-emerald-500/20 bg-emerald-500/10 p-3 text-xs text-emerald-600"
          role="status"
        >
          You have already signed off on this event.
        </p>
      ) : canSign ? (
        <Button onClick={onSignOff} disabled={signOffPending}>
          {signOffPending ? (
            <Loader2 className="h-4 w-4 animate-spin" />
          ) : (
            <BadgeCheck className="h-4 w-4" />
          )}
          Sign off as Approver {signingSlot}
        </Button>
      ) : null}
    </div>
  );
}

function StatusBadge({ status }: { status: string }) {
  const isConfirmed = status === "confirmed";
  return (
    <Badge
      variant={isConfirmed ? "default" : "secondary"}
      className={
        isConfirmed
          ? "bg-emerald-500/10 text-emerald-500 text-xs border-emerald-500/20"
          : "bg-amber-500/10 text-amber-500 text-xs border-amber-500/20"
      }
    >
      {isConfirmed
        ? "Confirmed"
        : status === "rejected"
          ? "Rejected"
          : "Awaiting co-signer"}
    </Badge>
  );
}

function DetailField({
  label,
  value,
  mono = false,
}: {
  label: string;
  value: string;
  mono?: boolean;
}) {
  return (
    <div className="flex justify-between gap-4">
      <span className="shrink-0 text-muted-foreground">{label}</span>
      <span
        className={`text-right break-all ${mono ? "font-mono text-xs" : ""}`}
      >
        {value}
      </span>
    </div>
  );
}

function AdminEventRow({
  event,
  onOpen,
  defaultCurrency,
}: {
  event: ValueEvent;
  onOpen: (eventId: string) => void;
  defaultCurrency: string;
}) {
  const isConfirmed =
    event.status === "confirmed" ||
    (Boolean(event.approver_1_id) && Boolean(event.approver_2_id));

  const currency = event.currency || defaultCurrency;
  const meta = event.metadata ?? {};
  const description =
    typeof meta["description"] === "string"
      ? meta["description"]
      : typeof meta["event_reference"] === "string"
        ? meta["event_reference"]
        : "Value event";

  return (
    <button
      type="button"
      onClick={() => onOpen(event.id)}
      className="flex w-full items-center justify-between p-4 text-left text-sm transition-colors hover:bg-accent/50"
    >
      <div className="flex items-center gap-3">
        {isConfirmed ? (
          <CheckCircle2 className="h-4 w-4 text-emerald-500" />
        ) : (
          <Clock className="h-4 w-4 text-amber-500" />
        )}
        <div>
          <div className="flex items-center gap-2">
            <span className="font-medium tabular-nums">
              {Number(event.amount).toLocaleString()} {currency}
            </span>
            <Badge
              variant={isConfirmed ? "default" : "secondary"}
              className={
                isConfirmed
                  ? "bg-emerald-500/10 text-emerald-500 text-xs border-emerald-500/20"
                  : "bg-amber-500/10 text-amber-500 text-xs border-amber-500/20"
              }
            >
              {isConfirmed ? "Confirmed" : "Pending Sign-Off"}
            </Badge>
          </div>
          <span className="text-xs text-muted-foreground">
            {description} · {new Date(event.created_at).toLocaleDateString()}
          </span>
        </div>
      </div>

      <div className="flex items-center gap-1 text-xs text-muted-foreground">
        <span>View Details</span>
        <ArrowRight className="h-3.5 w-3.5" />
      </div>
    </button>
  );
}
