// frontend/src/components/groups/GroupEvents.tsx
//
// One group's events (get_group_events). Leads and admins create drafts,
// edit, publish (members get an e-mail) and cancel with a reason; members
// answer going / maybe / not going (going beyond capacity → waitlist) and
// download an .ics file. After the start, leads and admins record attendance
// (a record only: it earns no reward points). The meeting link is shown only
// to managers and to members who answered going or maybe (the RPC decides).

import { useState } from "react";
import {
  CalendarDays,
  Download,
  Loader2,
  MapPin,
  Pencil,
  Plus,
  Video,
} from "lucide-react";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Skeleton } from "@/components/ui/skeleton";
import {
  eventIcs,
  useCancelGroupEvent,
  useGroupEventRsvps,
  useGroupEvents,
  usePublishGroupEvent,
  useRsvpGroupEvent,
  useSaveGroupEvent,
  useSetGroupEventAttendance,
  type GroupEvent,
  type GroupEventInput,
} from "@/hooks/use-group-events";

const TEXTAREA_CLASS =
  "flex w-full rounded-md border border-input bg-transparent px-3 py-2 text-sm shadow-sm placeholder:text-muted-foreground focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring";

function when(e: GroupEvent): string {
  const start = new Date(e.starts_at);
  const end = new Date(e.ends_at);
  const sameDay = start.toDateString() === end.toDateString();
  return `${start.toLocaleString([], { dateStyle: "medium", timeStyle: "short" })} to ${
    sameDay
      ? end.toLocaleTimeString([], { timeStyle: "short" })
      : end.toLocaleString([], { dateStyle: "medium", timeStyle: "short" })
  }`;
}

export function GroupEvents({
  groupId,
  groupName,
  canAnswer,
  answerBlockedReason,
}: {
  groupId: string;
  groupName: string;
  /** Active member with the current code of conduct accepted. */
  canAnswer: boolean;
  answerBlockedReason: string | null;
}) {
  const query = useGroupEvents(groupId, true);
  const [editing, setEditing] = useState<GroupEvent | "new" | null>(null);

  if (query.error) {
    return <p className="text-sm text-destructive">{query.error.message}</p>;
  }
  if (!query.data) return <Skeleton className="h-40 w-full" />;
  const { events, can_manage: manage } = query.data;
  const now = Date.now();
  const upcoming = events
    .filter((e) => Date.parse(e.ends_at) > now)
    .sort((a, b) => a.starts_at.localeCompare(b.starts_at));
  const past = events.filter((e) => Date.parse(e.ends_at) <= now);

  return (
    <div className="space-y-6">
      {manage && (
        <Button size="sm" onClick={() => setEditing("new")}>
          <Plus className="h-4 w-4" /> New event
        </Button>
      )}
      {!canAnswer && answerBlockedReason && (
        <p className="rounded-md bg-muted px-3 py-2 text-xs text-muted-foreground">
          {answerBlockedReason}
        </p>
      )}

      <section className="space-y-2">
        <h3 className="text-sm font-medium">Upcoming</h3>
        {upcoming.length === 0 ? (
          <p className="text-sm text-muted-foreground">No upcoming events.</p>
        ) : (
          upcoming.map((e) => (
            <EventCard
              key={e.id}
              event={e}
              groupName={groupName}
              manage={manage}
              canAnswer={canAnswer}
              onEdit={() => setEditing(e)}
            />
          ))
        )}
      </section>

      {past.length > 0 && (
        <section className="space-y-2">
          <h3 className="text-sm font-medium">Past</h3>
          {past.map((e) => (
            <EventCard
              key={e.id}
              event={e}
              groupName={groupName}
              manage={manage}
              canAnswer={false}
              onEdit={() => undefined}
            />
          ))}
        </section>
      )}

      <Dialog
        open={editing !== null}
        onOpenChange={(open) => {
          if (!open) setEditing(null);
        }}
      >
        <DialogContent className="max-h-[90vh] overflow-y-auto sm:max-w-lg">
          {editing !== null && (
            <EventForm
              groupId={groupId}
              event={editing === "new" ? undefined : editing}
              onDone={() => setEditing(null)}
            />
          )}
        </DialogContent>
      </Dialog>
    </div>
  );
}

function EventCard({
  event,
  groupName,
  manage,
  canAnswer,
  onEdit,
}: {
  event: GroupEvent;
  groupName: string;
  manage: boolean;
  canAnswer: boolean;
  onEdit: () => void;
}) {
  const publish = usePublishGroupEvent();
  const cancel = useCancelGroupEvent();
  const rsvp = useRsvpGroupEvent();
  const [cancelling, setCancelling] = useState(false);
  const [reason, setReason] = useState("");
  const [showAnswers, setShowAnswers] = useState(false);
  const started = Date.parse(event.starts_at) <= Date.now();
  const ended = Date.parse(event.ends_at) <= Date.now();
  const cancelled = event.status === "cancelled";
  const draft = event.status === "draft";

  const downloadIcs = () => {
    const blob = new Blob([eventIcs(event, groupName, window.location.href)], {
      type: "text/calendar;charset=utf-8",
    });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = `${event.title.replace(/[^A-Za-z0-9 _-]/g, "").trim() || "event"}.ics`;
    a.click();
    URL.revokeObjectURL(url);
  };

  return (
    <div className="space-y-2 rounded-md border px-3 py-3 text-sm">
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div className="min-w-0 space-y-1">
          <p className="flex flex-wrap items-center gap-1.5 font-medium">
            {event.title}
            {draft && (
              <Badge variant="outline" className="text-[10px]">
                Draft
              </Badge>
            )}
            {cancelled && (
              <Badge
                variant="outline"
                className="border-destructive/20 text-[10px] text-destructive"
              >
                Cancelled
              </Badge>
            )}
          </p>
          <p className="flex items-center gap-1.5 text-xs text-muted-foreground">
            <CalendarDays className="h-3.5 w-3.5" /> {when(event)}
          </p>
          <p className="flex items-center gap-1.5 text-xs text-muted-foreground">
            {event.location_kind === "online" ? (
              <>
                <Video className="h-3.5 w-3.5" />
                {event.meeting_url ? (
                  <a
                    href={event.meeting_url}
                    target="_blank"
                    rel="noopener noreferrer"
                    className="underline"
                  >
                    Meeting link
                  </a>
                ) : (
                  "Online (answer going or maybe to see the link)"
                )}
              </>
            ) : (
              <>
                <MapPin className="h-3.5 w-3.5" /> {event.location}
              </>
            )}
          </p>
          <p className="text-xs text-muted-foreground">
            {event.going_count} going
            {event.capacity != null && ` of ${event.capacity}`}
            {event.waitlist_count > 0 &&
              ` · ${event.waitlist_count} waitlisted`}
            {event.maybe_count > 0 && ` · ${event.maybe_count} maybe`}
            {event.created_by_name && ` · by ${event.created_by_name}`}
          </p>
        </div>
        {!draft && !cancelled && (
          <Button
            size="sm"
            variant="ghost"
            className="h-7 px-2 text-xs"
            onClick={downloadIcs}
          >
            <Download className="h-3.5 w-3.5" /> .ics
          </Button>
        )}
      </div>

      {event.description && (
        <p className="whitespace-pre-wrap text-xs">{event.description}</p>
      )}
      {cancelled && event.cancel_reason && (
        <p className="text-xs text-muted-foreground">
          Reason: {event.cancel_reason}
        </p>
      )}

      {event.status === "published" && !started && canAnswer && (
        <div className="flex flex-wrap items-center gap-1.5">
          <span className="text-xs text-muted-foreground">
            Your answer:{" "}
            {event.my_rsvp === "waitlisted"
              ? "on the waitlist"
              : event.my_rsvp === "declined"
                ? "not going"
                : (event.my_rsvp ?? "none yet")}
          </span>
          {(["going", "maybe", "declined"] as const).map((r) => (
            <Button
              key={r}
              size="sm"
              variant={
                event.my_rsvp === r ||
                (r === "going" && event.my_rsvp === "waitlisted")
                  ? "default"
                  : "outline"
              }
              className="h-7 px-2 text-xs"
              disabled={rsvp.isPending}
              onClick={() => rsvp.mutate({ eventId: event.id, response: r })}
            >
              {r === "going" ? "Going" : r === "maybe" ? "Maybe" : "Not going"}
            </Button>
          ))}
        </div>
      )}

      {manage && !cancelled && (
        <div className="flex flex-wrap gap-1.5">
          {!started && (
            <Button
              size="sm"
              variant="outline"
              className="h-7 px-2 text-xs"
              onClick={onEdit}
            >
              <Pencil className="h-3.5 w-3.5" /> Edit
            </Button>
          )}
          {draft && !started && (
            <Button
              size="sm"
              className="h-7 px-2 text-xs"
              disabled={publish.isPending}
              onClick={() => publish.mutate({ eventId: event.id })}
            >
              {publish.isPending && (
                <Loader2 className="h-4 w-4 animate-spin" />
              )}
              Publish
            </Button>
          )}
          {!ended && !cancelling && (
            <Button
              size="sm"
              variant="outline"
              className="h-7 border-destructive/20 px-2 text-xs text-destructive hover:bg-destructive/10"
              onClick={() => setCancelling(true)}
            >
              Cancel event
            </Button>
          )}
        </div>
      )}
      {cancelling && (
        <div className="flex flex-wrap gap-1.5">
          <Input
            className="h-8 min-w-0 flex-1"
            maxLength={500}
            placeholder="Reason members see (3 to 500 characters)"
            value={reason}
            onChange={(e) => setReason(e.target.value)}
          />
          <Button
            size="sm"
            variant="outline"
            className="border-destructive/20 text-destructive hover:bg-destructive/10"
            disabled={cancel.isPending || reason.trim().length < 3}
            onClick={() =>
              cancel.mutate(
                { eventId: event.id, reason },
                { onSuccess: () => setCancelling(false) },
              )
            }
          >
            Confirm cancel
          </Button>
          <Button
            size="sm"
            variant="ghost"
            onClick={() => setCancelling(false)}
          >
            Back
          </Button>
        </div>
      )}

      {!draft && (
        <button
          type="button"
          className="text-xs text-muted-foreground underline"
          onClick={() => setShowAnswers((v) => !v)}
        >
          {showAnswers ? "Hide answers" : "Who is coming"}
        </button>
      )}
      {showAnswers && (
        <EventAnswers
          eventId={event.id}
          attendance={manage && started && event.status === "published"}
        />
      )}
    </div>
  );
}

function EventAnswers({
  eventId,
  attendance,
}: {
  eventId: string;
  attendance: boolean;
}) {
  const query = useGroupEventRsvps(eventId, true);
  const mark = useSetGroupEventAttendance();

  if (query.error) {
    return <p className="text-xs text-destructive">{query.error.message}</p>;
  }
  if (!query.data) return <Skeleton className="h-10 w-full" />;
  const rsvps = query.data.rsvps;
  if (rsvps.length === 0) {
    return <p className="text-xs text-muted-foreground">No answers yet.</p>;
  }
  return (
    <ul className="space-y-1 text-xs">
      {rsvps.map((r) => (
        <li
          key={r.member_id}
          className="flex items-center justify-between gap-2"
        >
          <span>
            {r.full_name || "Member"}
            {r.is_self && " (you)"} ·{" "}
            {r.status === "declined" ? "not going" : r.status}
          </span>
          {attendance && (
            <label className="flex items-center gap-1.5">
              <Checkbox
                checked={r.attended === true}
                disabled={mark.isPending}
                onCheckedChange={(v) =>
                  mark.mutate({
                    eventId,
                    memberId: r.member_id,
                    attended: v === true,
                  })
                }
              />
              attended
            </label>
          )}
        </li>
      ))}
    </ul>
  );
}

/** ISO → the value of an <input type="datetime-local"> in local time. */
function toLocalInput(iso: string): string {
  const d = new Date(iso);
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(
    d.getHours(),
  )}:${pad(d.getMinutes())}`;
}

function EventForm({
  groupId,
  event,
  onDone,
}: {
  groupId: string;
  event: GroupEvent | undefined;
  onDone: () => void;
}) {
  const save = useSaveGroupEvent();
  const [title, setTitle] = useState(event?.title ?? "");
  const [description, setDescription] = useState(event?.description ?? "");
  const [starts, setStarts] = useState(
    event ? toLocalInput(event.starts_at) : "",
  );
  const [ends, setEnds] = useState(event ? toLocalInput(event.ends_at) : "");
  const [kind, setKind] = useState<GroupEventInput["location_kind"]>(
    event?.location_kind ?? "in_person",
  );
  const [location, setLocation] = useState(event?.location ?? "");
  const [url, setUrl] = useState(event?.meeting_url ?? "");
  const [capacity, setCapacity] = useState(
    event?.capacity == null ? "" : String(event.capacity),
  );

  const startMs = Date.parse(starts);
  const endMs = Date.parse(ends);
  const capacityValue = capacity.trim() === "" ? null : Number(capacity);
  const valid =
    title.trim().length >= 3 &&
    title.trim().length <= 140 &&
    !Number.isNaN(startMs) &&
    !Number.isNaN(endMs) &&
    endMs > startMs &&
    (kind === "online"
      ? url.trim().startsWith("https://")
      : location.trim().length >= 2) &&
    (capacityValue === null ||
      (Number.isInteger(capacityValue) &&
        capacityValue >= 1 &&
        capacityValue <= 10000));

  const submit = () => {
    const input: GroupEventInput = {
      title: title.trim(),
      description: description.trim() || null,
      starts_at: new Date(startMs).toISOString(),
      ends_at: new Date(endMs).toISOString(),
      location_kind: kind,
      location: location.trim() || null,
      meeting_url: url.trim() || null,
      capacity: capacityValue,
    };
    save.mutate(
      event ? { groupId, eventId: event.id, input } : { groupId, input },
      { onSuccess: onDone },
    );
  };

  return (
    <form
      className="space-y-4"
      onSubmit={(e) => {
        e.preventDefault();
        if (valid && !save.isPending) submit();
      }}
    >
      <DialogHeader>
        <DialogTitle>{event ? "Edit event" : "New event"}</DialogTitle>
        <DialogDescription>
          A new event starts as a draft that only leads and administrators see.
          Publishing it e-mails every member of the group. Times are in your
          local time zone.
        </DialogDescription>
      </DialogHeader>

      <div className="space-y-1.5">
        <Label htmlFor="event-title">Title</Label>
        <Input
          id="event-title"
          value={title}
          maxLength={140}
          onChange={(e) => setTitle(e.target.value)}
        />
      </div>
      <div className="space-y-1.5">
        <Label htmlFor="event-description">Description</Label>
        <textarea
          id="event-description"
          className={TEXTAREA_CLASS}
          rows={3}
          maxLength={2000}
          value={description}
          onChange={(e) => setDescription(e.target.value)}
        />
      </div>
      <div className="grid gap-3 sm:grid-cols-2">
        <div className="space-y-1.5">
          <Label htmlFor="event-starts">Starts</Label>
          <Input
            id="event-starts"
            type="datetime-local"
            value={starts}
            onChange={(e) => setStarts(e.target.value)}
          />
        </div>
        <div className="space-y-1.5">
          <Label htmlFor="event-ends">Ends</Label>
          <Input
            id="event-ends"
            type="datetime-local"
            value={ends}
            onChange={(e) => setEnds(e.target.value)}
          />
        </div>
      </div>
      <div className="space-y-1.5">
        <Label htmlFor="event-kind">Where</Label>
        <select
          id="event-kind"
          className="flex h-9 w-full rounded-md border border-input bg-transparent px-3 py-1 text-sm shadow-sm"
          value={kind}
          onChange={(e) =>
            setKind(e.target.value as GroupEventInput["location_kind"])
          }
        >
          <option value="in_person">In person</option>
          <option value="online">Online</option>
        </select>
      </div>
      {kind === "in_person" ? (
        <div className="space-y-1.5">
          <Label htmlFor="event-location">Location</Label>
          <Input
            id="event-location"
            value={location}
            maxLength={300}
            onChange={(e) => setLocation(e.target.value)}
          />
        </div>
      ) : (
        <div className="space-y-1.5">
          <Label htmlFor="event-url">Meeting link</Label>
          <Input
            id="event-url"
            value={url}
            maxLength={500}
            placeholder="https://"
            onChange={(e) => setUrl(e.target.value)}
            aria-describedby="event-url-hint"
          />
          <p id="event-url-hint" className="text-xs text-muted-foreground">
            Shown only to members who answer going or maybe, never in e-mails.
          </p>
        </div>
      )}
      <div className="space-y-1.5">
        <Label htmlFor="event-capacity">Places</Label>
        <Input
          id="event-capacity"
          type="number"
          min={1}
          max={10000}
          step={1}
          value={capacity}
          onChange={(e) => setCapacity(e.target.value)}
          aria-describedby="event-capacity-hint"
        />
        <p id="event-capacity-hint" className="text-xs text-muted-foreground">
          Empty means no limit. When it is full, members go on a waitlist and
          move up in order when a place frees.
        </p>
      </div>

      <DialogFooter>
        <Button type="button" variant="outline" onClick={onDone}>
          Cancel
        </Button>
        <Button type="submit" disabled={!valid || save.isPending}>
          {save.isPending && <Loader2 className="h-4 w-4 animate-spin" />}
          {event ? "Save" : "Create draft"}
        </Button>
      </DialogFooter>
    </form>
  );
}
