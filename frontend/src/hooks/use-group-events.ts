// frontend/src/hooks/use-group-events.ts
//
// Group events (AGENTS.md §5.3 "Groups"): list, create/update, publish,
// cancel, RSVP, answers and attendance. Every rule (capacity and waitlist,
// the code of conduct, who sees the meeting link) runs in the RPCs; events
// never touch reward points.

import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { z } from "zod";
import { toast } from "sonner";
import { supabase } from "@/lib/supabase";
import { gatewayEnabled, gatewayRequest, seg } from "@/lib/api";
import { useAuth } from "@/hooks/use-auth";

const rsvpStatusSchema = z.enum(["going", "waitlisted", "maybe", "declined"]);
export type RsvpStatus = z.infer<typeof rsvpStatusSchema>;

export const groupEventSchema = z.object({
  id: z.string().uuid(),
  group_id: z.string().uuid(),
  title: z.string(),
  description: z.string().nullable(),
  starts_at: z.string(),
  ends_at: z.string(),
  location_kind: z.enum(["in_person", "online"]),
  location: z.string().nullable(),
  meeting_url: z.string().nullable(),
  capacity: z.number().int().nullable(),
  status: z.enum(["draft", "published", "cancelled"]),
  cancel_reason: z.string().nullable(),
  created_at: z.string(),
  published_at: z.string().nullable(),
  created_by_name: z.string().nullable(),
  going_count: z.number().int(),
  maybe_count: z.number().int(),
  waitlist_count: z.number().int(),
  my_rsvp: rsvpStatusSchema.nullable(),
});
export type GroupEvent = z.infer<typeof groupEventSchema>;

const eventListSchema = z.object({
  group_id: z.string().uuid(),
  can_manage: z.boolean(),
  events: z.array(groupEventSchema),
});
export type GroupEventList = z.infer<typeof eventListSchema>;

const rsvpListSchema = z.object({
  event_id: z.string().uuid(),
  can_manage: z.boolean(),
  rsvps: z.array(
    z.object({
      member_id: z.string().uuid(),
      full_name: z.string().nullable(),
      status: rsvpStatusSchema,
      responded_at: z.string(),
      is_self: z.boolean(),
      attended: z.boolean().nullable().optional(),
    }),
  ),
});
export type GroupEventRsvps = z.infer<typeof rsvpListSchema>;

export interface GroupEventInput {
  title: string;
  description: string | null;
  /** ISO 8601 with offset. */
  starts_at: string;
  ends_at: string;
  location_kind: "in_person" | "online";
  location: string | null;
  meeting_url: string | null;
  capacity: number | null;
}

const writeSchema = z
  .object({
    success: z.literal(true),
    event_id: z.string().uuid(),
    status: z.enum(["draft", "published", "cancelled"]),
  })
  .passthrough();

async function rpcOrThrow(
  fn: string,
  args: Record<string, unknown>,
  fallback: string,
) {
  const result = await supabase.rpc(fn as never, args as never);
  if (result.error) throw new Error(result.error.message || fallback);
  return result.data as unknown;
}

function parse<T>(schema: z.ZodType<T>, data: unknown): T {
  const parsed = schema.safeParse(data);
  if (!parsed.success)
    throw new Error("Unexpected response. Please try again.");
  return parsed.data;
}

function invalidate(qc: ReturnType<typeof useQueryClient>) {
  qc.invalidateQueries({ queryKey: ["group-events"] });
  qc.invalidateQueries({ queryKey: ["group-event-rsvps"] });
}

const eventArgs = (e: GroupEventInput) => ({
  p_title: e.title,
  p_description: e.description,
  p_starts_at: e.starts_at,
  p_ends_at: e.ends_at,
  p_location_kind: e.location_kind,
  p_location: e.location,
  p_meeting_url: e.meeting_url,
  p_capacity: e.capacity,
});

/** Events of a group; `enabled` = the caller is an admin or an active member. */
export function useGroupEvents(groupId: string, enabled: boolean) {
  const { user } = useAuth();
  return useQuery<GroupEventList>({
    queryKey: ["group-events", groupId, user?.id],
    enabled: !!user && enabled,
    queryFn: async () =>
      parse(
        eventListSchema,
        gatewayEnabled()
          ? await gatewayRequest(`/groups/${seg(groupId)}/events`)
          : await rpcOrThrow(
              "get_group_events",
              { p_group_id: groupId },
              "Could not load events.",
            ),
      ),
    staleTime: 1000 * 15,
  });
}

/** Create a draft (no `eventId`) or replace an event (leads and admins). */
export function useSaveGroupEvent() {
  const qc = useQueryClient();
  return useMutation<
    z.infer<typeof writeSchema>,
    Error,
    { groupId: string; eventId?: string; input: GroupEventInput }
  >({
    mutationFn: async ({ groupId, eventId, input }) => {
      const gateway = gatewayEnabled();
      const data = eventId
        ? gateway
          ? await gatewayRequest(`/group-events/${seg(eventId)}`, {
              method: "PUT",
              body: input,
            })
          : await rpcOrThrow(
              "update_group_event",
              { p_event_id: eventId, ...eventArgs(input) },
              "Could not save the event.",
            )
        : gateway
          ? await gatewayRequest(`/groups/${seg(groupId)}/events`, {
              method: "POST",
              body: input,
            })
          : await rpcOrThrow(
              "create_group_event",
              { p_group_id: groupId, ...eventArgs(input) },
              "Could not create the event.",
            );
      return parse(writeSchema, data);
    },
    onSuccess: (_r, vars) => {
      toast.success(
        vars.eventId
          ? "Event saved."
          : "Draft created. Publish it when it is ready.",
      );
      invalidate(qc);
    },
    onError: (err) =>
      toast.error("Could not save the event", { description: err.message }),
  });
}

/** Publish a draft: every other active member gets a notice e-mail. */
export function usePublishGroupEvent() {
  const qc = useQueryClient();
  return useMutation<z.infer<typeof writeSchema>, Error, { eventId: string }>({
    mutationFn: async ({ eventId }) =>
      parse(
        writeSchema,
        gatewayEnabled()
          ? await gatewayRequest(`/group-events/${seg(eventId)}/publish`, {
              method: "POST",
            })
          : await rpcOrThrow(
              "publish_group_event",
              { p_event_id: eventId },
              "Could not publish the event.",
            ),
      ),
    onSuccess: () => {
      toast.success("Event published. Members are notified by e-mail.");
      invalidate(qc);
    },
    onError: (err) =>
      toast.error("Could not publish", { description: err.message }),
  });
}

/** Cancel with a reason members see. */
export function useCancelGroupEvent() {
  const qc = useQueryClient();
  return useMutation<
    z.infer<typeof writeSchema>,
    Error,
    { eventId: string; reason: string }
  >({
    mutationFn: async ({ eventId, reason }) =>
      parse(
        writeSchema,
        gatewayEnabled()
          ? await gatewayRequest(`/group-events/${seg(eventId)}/cancel`, {
              method: "POST",
              body: { reason: reason.trim() },
            })
          : await rpcOrThrow(
              "cancel_group_event",
              { p_event_id: eventId, p_reason: reason.trim() },
              "Could not cancel the event.",
            ),
      ),
    onSuccess: () => {
      toast.success("Event cancelled.");
      invalidate(qc);
    },
    onError: (err) =>
      toast.error("Could not cancel", { description: err.message }),
  });
}

const rsvpResultSchema = z
  .object({
    success: z.literal(true),
    event_id: z.string().uuid(),
    status: rsvpStatusSchema,
  })
  .passthrough();

/** Answer going / maybe / declined. Going beyond capacity → waitlisted. */
export function useRsvpGroupEvent() {
  const qc = useQueryClient();
  return useMutation<
    z.infer<typeof rsvpResultSchema>,
    Error,
    { eventId: string; response: "going" | "maybe" | "declined" }
  >({
    mutationFn: async ({ eventId, response }) =>
      parse(
        rsvpResultSchema,
        gatewayEnabled()
          ? await gatewayRequest(`/group-events/${seg(eventId)}/rsvp`, {
              method: "POST",
              body: { response },
            })
          : await rpcOrThrow(
              "rsvp_group_event",
              { p_event_id: eventId, p_response: response },
              "Could not answer.",
            ),
      ),
    onSuccess: (r) => {
      toast.success(
        r.status === "waitlisted"
          ? "The event is full. You are on the waitlist."
          : r.status === "going"
            ? "See you there."
            : "Answer saved.",
      );
      invalidate(qc);
    },
    onError: (err) =>
      toast.error("Could not answer", { description: err.message }),
  });
}

/** Answers to one event (attendance flags for leads and admins). */
export function useGroupEventRsvps(eventId: string, enabled: boolean) {
  const { user } = useAuth();
  return useQuery<GroupEventRsvps>({
    queryKey: ["group-event-rsvps", eventId, user?.id],
    enabled: !!user && enabled,
    queryFn: async () =>
      parse(
        rsvpListSchema,
        gatewayEnabled()
          ? await gatewayRequest(`/group-events/${seg(eventId)}/rsvps`)
          : await rpcOrThrow(
              "get_group_event_rsvps",
              { p_event_id: eventId },
              "Could not load the answers.",
            ),
      ),
    staleTime: 1000 * 15,
  });
}

/** Leads and admins: record attendance once the event has started (a record only). */
export function useSetGroupEventAttendance() {
  const qc = useQueryClient();
  return useMutation<
    unknown,
    Error,
    { eventId: string; memberId: string; attended: boolean }
  >({
    mutationFn: async ({ eventId, memberId, attended }) =>
      gatewayEnabled()
        ? await gatewayRequest(
            `/group-events/${seg(eventId)}/attendance/${seg(memberId)}`,
            {
              method: "PUT",
              body: { attended },
            },
          )
        : await rpcOrThrow(
            "set_group_event_attendance",
            {
              p_event_id: eventId,
              p_member_id: memberId,
              p_attended: attended,
            },
            "Could not record attendance.",
          ),
    onSuccess: () => invalidate(qc),
    onError: (err) =>
      toast.error("Could not record attendance", { description: err.message }),
  });
}

/** An .ics file for one event, built in the browser (no meeting link unless the caller can see it). */
export function eventIcs(
  event: GroupEvent,
  groupName: string,
  pageUrl: string,
): string {
  const stamp = (iso: string) =>
    new Date(iso)
      .toISOString()
      .replace(/[-:]/g, "")
      .replace(/\.\d{3}/, "");
  const esc = (s: string) =>
    s
      .replace(/\\/g, "\\\\")
      .replace(/;/g, "\\;")
      .replace(/,/g, "\\,")
      .replace(/\r?\n/g, "\\n");
  const where =
    event.location_kind === "online"
      ? (event.meeting_url ?? "Online")
      : (event.location ?? "");
  return [
    "BEGIN:VCALENDAR",
    "VERSION:2.0",
    "PRODID:-//Network Tree//Group events//EN",
    "BEGIN:VEVENT",
    `UID:${event.id}@network-tree`,
    `DTSTAMP:${stamp(new Date().toISOString())}`,
    `DTSTART:${stamp(event.starts_at)}`,
    `DTEND:${stamp(event.ends_at)}`,
    `SUMMARY:${esc(`${event.title} (${groupName})`)}`,
    `DESCRIPTION:${esc([event.description ?? "", pageUrl].filter(Boolean).join("\n\n"))}`,
    `LOCATION:${esc(where)}`,
    "END:VEVENT",
    "END:VCALENDAR",
    "",
  ].join("\r\n");
}
