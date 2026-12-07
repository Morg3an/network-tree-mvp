import { beforeEach, describe, expect, it } from "vitest";
import { mockStore, type GroupRulesInput } from "./mock-data-engine";

// Mock groups must refuse and answer like the database: rules and leads
// (20261203000000, 20261204000000), events (20261205000000) and chat
// (20261206000000). Messages are the SQL's verbatim.
const ADMIN1 = "a1111111-1111-4111-a111-111111111111";
const ADMIN2 = "a2222222-2222-4222-a222-222222222222";
const PARTNER = "a3333333-3333-4333-a333-333333333333";
const MEMBER2 = "a4444444-4444-4444-a444-444444444444";

const memberOf = (authId: string) =>
  mockStore.users.find((u) => u.id === authId)!.member_id;

beforeEach(() => mockStore.reset());

function rules(over: Partial<GroupRulesInput> = {}): GroupRulesInput {
  return {
    name: `Test group ${crypto.randomUUID().slice(0, 8)}`,
    description: null,
    admin_only: false,
    min_standing_score: null,
    join_policy: "request",
    capacity: null,
    visibility: "listed",
    posting_policy: "members",
    conduct_text: null,
    ...over,
  };
}

function newGroup(over: Partial<GroupRulesInput> = {}) {
  return mockStore.createGroup(rules(over), ADMIN1).group_id;
}

/** An open group with the given auth ids as active members. */
function groupWith(authIds: string[], over: Partial<GroupRulesInput> = {}) {
  const id = newGroup({ join_policy: "open", ...over });
  for (const a of authIds) mockStore.requestToJoinGroup(id, null, a);
  return id;
}

const membership = (groupId: string, authId: string) =>
  mockStore.groupMemberships.find(
    (m) => m.group_id === groupId && m.member_id === memberOf(authId),
  )!;

const inDays = (d: number, h = 0) =>
  new Date(Date.now() + d * 86_400_000 + h * 3_600_000).toISOString();

describe("mock groups mirror the SQL", () => {
  it("lets admins create groups, normalises the name and refuses duplicates", () => {
    expect(() =>
      mockStore.createGroup(rules({ name: "Ops" }), PARTNER),
    ).toThrow("Not authorized: only administrators can manage groups");
    expect(() => mockStore.createGroup(rules({ name: "x" }), ADMIN1)).toThrow(
      "A group name must be 2 to 100 characters.",
    );
    const { group_id } = mockStore.createGroup(
      rules({
        name: "  Data   Science ",
        description: "  ",
        min_standing_score: 12.345678,
      }),
      ADMIN1,
    );
    expect(mockStore.groups.find((g) => g.id === group_id)).toMatchObject({
      name: "Data Science",
      description: null,
      min_standing_score: 12.3457,
      archived_at: null,
      conduct_version: 0,
    });
    expect(() =>
      mockStore.createGroup(rules({ name: "Data Science" }), ADMIN2),
    ).toThrow("group_name_unique");
    expect(() => mockStore.createGroup(rules({ capacity: 0 }), ADMIN1)).toThrow(
      "The capacity must be empty or a whole number from 1 to 10000.",
    );
  });

  it("admits admins to admin-only groups and refuses everyone else", () => {
    const id = newGroup({ admin_only: true });
    expect(() => mockStore.requestToJoinGroup(id, null, PARTNER)).toThrow(
      "This group is restricted to administrators",
    );
    expect(mockStore.requestToJoinGroup(id, null, ADMIN1).status).toBe(
      "pending",
    );
    expect(mockStore.requestToJoinGroup(id, null, ADMIN1)).toMatchObject({
      already_requested: true,
    });
  });

  it("never lets anyone decide their own membership; remove needs an active member", () => {
    const id = newGroup();
    mockStore.requestToJoinGroup(id, null, ADMIN1);
    const own = membership(id, ADMIN1);
    expect(() =>
      mockStore.decideGroupMembership(own.id, "approve", null, ADMIN1),
    ).toThrow("Someone else must decide your own group membership");
    expect(() =>
      mockStore.decideGroupMembership(own.id, "remove", null, ADMIN2),
    ).toThrow("Only an active member can be removed (current status: pending)");
    mockStore.decideGroupMembership(own.id, "approve", null, ADMIN2);
    expect(() =>
      mockStore.decideGroupMembership(own.id, "reject", null, ADMIN2),
    ).toThrow("This request has already been decided (current status: active)");
    expect(
      mockStore.decideGroupMembership(own.id, "remove", " spam ", ADMIN2),
    ).toMatchObject({ status: "removed" });
    expect(own.decided_reason).toBe("spam");
  });

  it("archives: no new requests or approvals, members stay", () => {
    const id = newGroup();
    mockStore.requestToJoinGroup(id, null, PARTNER);
    const pending = membership(id, PARTNER);
    mockStore.updateGroup(
      id,
      { ...rules({ name: "Archived one" }), archived: true },
      ADMIN1,
    );
    expect(() =>
      mockStore.decideGroupMembership(pending.id, "approve", null, ADMIN1),
    ).toThrow("This group is archived and takes no new members.");
    expect(() => mockStore.requestToJoinGroup(id, null, MEMBER2)).toThrow(
      "This group is archived and takes no new members.",
    );
  });

  it("leave works on open rows only and re-opens on a new request", () => {
    const id = newGroup();
    expect(() => mockStore.leaveGroup(id, PARTNER)).toThrow(
      "You have no open request or membership in this group",
    );
    mockStore.requestToJoinGroup(id, null, PARTNER);
    expect(mockStore.leaveGroup(id, PARTNER)).toMatchObject({
      status: "left",
      previous_status: "pending",
    });
    expect(mockStore.requestToJoinGroup(id, null, PARTNER)).toMatchObject({
      status: "pending",
      reopened: true,
    });
  });

  it("shows the roster to admins and active members only", () => {
    const id = newGroup();
    mockStore.requestToJoinGroup(id, null, PARTNER);
    const row = membership(id, PARTNER);
    expect(() => mockStore.getGroupRoster(id, PARTNER)).toThrow(
      "Only members of this group can see who is in it",
    );
    expect(mockStore.getGroupRoster(id, ADMIN2).pending).toHaveLength(1);
    mockStore.decideGroupMembership(row.id, "approve", null, ADMIN1);
    const forMember = mockStore.getGroupRoster(id, PARTNER);
    expect(forMember).toMatchObject({
      can_manage: false,
      pending: [],
      invited: [],
    });
    expect(forMember.members[0]).toMatchObject({
      is_self: true,
      role: "member",
    });
    expect(forMember.members[0]).not.toHaveProperty("membership_id");
    expect(mockStore.getGroupRoster(id, ADMIN2).members[0]).toMatchObject({
      membership_id: row.id,
      is_self: false,
    });
    expect(() => mockStore.getGroupRoster(id, MEMBER2)).toThrow(
      "Only members of this group can see who is in it",
    );
  });
});

describe("mock group rules and leads mirror 20261204000000", () => {
  it("open groups admit at once until full; then requests wait", () => {
    const id = newGroup({ join_policy: "open", capacity: 1 });
    expect(mockStore.requestToJoinGroup(id, null, PARTNER).status).toBe(
      "active",
    );
    expect(mockStore.requestToJoinGroup(id, null, MEMBER2).status).toBe(
      "pending",
    );
    const waiting = membership(id, MEMBER2);
    expect(() =>
      mockStore.decideGroupMembership(waiting.id, "approve", null, ADMIN1),
    ).toThrow(
      "This group is full. Raise its capacity or wait for a place to free up.",
    );
  });

  it("invite-only groups take invitations; leads invite and decide, admins appoint", () => {
    const id = newGroup({ join_policy: "invite" });
    expect(() => mockStore.requestToJoinGroup(id, null, PARTNER)).toThrow(
      "This group is invite-only. A group lead or an administrator can invite you.",
    );
    const partnerEmail = mockStore.users.find((u) => u.id === PARTNER)!.email;
    expect(
      mockStore.inviteToGroup(id, partnerEmail.toUpperCase(), ADMIN1),
    ).toMatchObject({
      status: "invited",
    });
    expect(mockStore.inviteToGroup(id, partnerEmail, ADMIN1)).toMatchObject({
      already_invited: true,
    });
    expect(mockStore.requestToJoinGroup(id, null, PARTNER)).toMatchObject({
      status: "active",
      accepted_invitation: true,
    });
    const row = membership(id, PARTNER);
    expect(() => mockStore.setGroupLead(row.id, true, PARTNER)).toThrow(
      "Not authorized: only administrators can appoint group leads",
    );
    expect(mockStore.setGroupLead(row.id, true, ADMIN1)).toMatchObject({
      role: "lead",
    });
    expect(mockStore.getGroupRoster(id, PARTNER)).toMatchObject({
      is_lead: true,
      can_manage: true,
    });
    // A lead invites; the invitee declines by leaving.
    const m2Email = mockStore.users.find((u) => u.id === MEMBER2)!.email;
    mockStore.inviteToGroup(id, m2Email, PARTNER);
    expect(mockStore.leaveGroup(id, MEMBER2)).toMatchObject({
      previous_status: "invited",
    });
    // Leaving clears the lead role.
    mockStore.leaveGroup(id, PARTNER);
    expect(row.role).toBe("member");
  });

  it("a lead approves requests but never removes; an admin removes", () => {
    const id = groupWith([PARTNER], { join_policy: "request" });
    // groupWith on a request group leaves PARTNER pending; approve, appoint.
    mockStore.decideGroupMembership(
      membership(id, PARTNER).id,
      "approve",
      null,
      ADMIN1,
    );
    mockStore.setGroupLead(membership(id, PARTNER).id, true, ADMIN1);
    mockStore.requestToJoinGroup(id, null, MEMBER2);
    const req = membership(id, MEMBER2);
    mockStore.decideGroupMembership(req.id, "approve", null, PARTNER);
    expect(req.status).toBe("active");
    expect(() =>
      mockStore.decideGroupMembership(req.id, "remove", null, PARTNER),
    ).toThrow("Not authorized to manage this group's memberships");
  });

  it("requires the current code of conduct and bumps the version on change", () => {
    const id = newGroup({ join_policy: "open", conduct_text: "Be kind." });
    expect(() => mockStore.requestToJoinGroup(id, null, PARTNER)).toThrow(
      "Please read and accept this group's current code of conduct.",
    );
    mockStore.requestToJoinGroup(id, 1, PARTNER);
    expect(membership(id, PARTNER).conduct_version_accepted).toBe(1);
    const res = mockStore.updateGroup(
      id,
      {
        ...rules({ join_policy: "open", conduct_text: "Be kinder." }),
        archived: false,
      },
      ADMIN1,
    );
    expect(res.conduct_version).toBe(2);
    expect(() => mockStore.postGroupMessage(id, "hi", PARTNER)).toThrow(
      "Please accept this group's current code of conduct first.",
    );
    expect(mockStore.requestToJoinGroup(id, 2, PARTNER)).toMatchObject({
      already_member: true,
      conduct_version_accepted: 2,
    });
    expect(mockStore.postGroupMessage(id, "hi", PARTNER).body).toBe("hi");
  });
});

describe("mock group events mirror 20261205000000", () => {
  const input = (capacity: number | null = null) => ({
    title: "Monthly meetup",
    description: null,
    starts_at: inDays(2),
    ends_at: inDays(2, 2),
    location_kind: "in_person" as const,
    location: "Nairobi",
    meeting_url: null,
    capacity,
  });

  it("drafts are for managers; publish, waitlist and promotion follow the SQL", () => {
    const id = groupWith([PARTNER, MEMBER2]);
    expect(() => mockStore.createGroupEvent(id, input(1), PARTNER)).toThrow(
      "Only this group's leads and administrators can do that",
    );
    const { event_id } = mockStore.createGroupEvent(id, input(1), ADMIN1);
    expect(mockStore.getGroupEvents(id, PARTNER).events).toHaveLength(0);
    expect(() => mockStore.rsvpGroupEvent(event_id, "going", PARTNER)).toThrow(
      "This event is not open for answers.",
    );
    expect(mockStore.publishGroupEvent(event_id, ADMIN1).notices_queued).toBe(
      2,
    );
    expect(mockStore.rsvpGroupEvent(event_id, "going", PARTNER).status).toBe(
      "going",
    );
    expect(mockStore.rsvpGroupEvent(event_id, "going", MEMBER2).status).toBe(
      "waitlisted",
    );
    mockStore.rsvpGroupEvent(event_id, "declined", PARTNER);
    const ev = mockStore.getGroupEvents(id, MEMBER2).events[0]!;
    expect(ev).toMatchObject({
      my_rsvp: "going",
      going_count: 1,
      waitlist_count: 0,
    });
    // The partner declined: only member2 (going) is told.
    expect(
      mockStore.cancelGroupEvent(event_id, "Venue closed", ADMIN1)
        .notices_queued,
    ).toBe(1);
  });

  it("validates input and shows the meeting link only to managers and attendees", () => {
    const id = groupWith([PARTNER]);
    expect(() =>
      mockStore.createGroupEvent(
        id,
        { ...input(), ends_at: input().starts_at },
        ADMIN1,
      ),
    ).toThrow("An event must end after it starts.");
    expect(() =>
      mockStore.createGroupEvent(
        id,
        {
          ...input(),
          location_kind: "online",
          location: null,
          meeting_url: "http://x",
        },
        ADMIN1,
      ),
    ).toThrow(
      "The meeting link must be an https:// address of at most 500 characters.",
    );
    const { event_id } = mockStore.createGroupEvent(
      id,
      {
        ...input(),
        location_kind: "online",
        location: null,
        meeting_url: "https://meet.example/x",
      },
      ADMIN1,
    );
    mockStore.publishGroupEvent(event_id, ADMIN1);
    expect(
      mockStore.getGroupEvents(id, PARTNER).events[0]!.meeting_url,
    ).toBeNull();
    mockStore.rsvpGroupEvent(event_id, "maybe", PARTNER);
    expect(mockStore.getGroupEvents(id, PARTNER).events[0]!.meeting_url).toBe(
      "https://meet.example/x",
    );
    expect(() =>
      mockStore.setGroupEventAttendance(
        event_id,
        memberOf(PARTNER),
        true,
        ADMIN1,
      ),
    ).toThrow("Attendance can be recorded once a published event has started.");
  });
});

describe("mock group chat mirrors 20261206000000", () => {
  it("posts, edits, deletes and enforces the posting policy", () => {
    const id = groupWith([PARTNER, MEMBER2], { posting_policy: "leads" });
    expect(() => mockStore.postGroupMessage(id, "hello", PARTNER)).toThrow(
      "Only this group's leads can post here.",
    );
    mockStore.setGroupLead(membership(id, PARTNER).id, true, ADMIN1);
    const msg = mockStore.postGroupMessage(id, "  hello  ", PARTNER);
    expect(msg).toMatchObject({ body: "hello", is_own: true });
    expect(() => mockStore.editGroupMessage(msg.id, "x", MEMBER2)).toThrow(
      "Only the author can edit a message",
    );
    expect(
      mockStore.editGroupMessage(msg.id, "hello all", PARTNER).edited_at,
    ).not.toBeNull();
    expect(mockStore.getGroupMessages(id, null, null, MEMBER2)).toMatchObject({
      can_post: false,
      can_moderate: false,
    });
    expect(mockStore.deleteGroupMessage(msg.id, PARTNER).already_deleted).toBe(
      false,
    );
    const after = mockStore.getGroupMessages(id, null, null, MEMBER2)
      .messages[0]!;
    expect(after).toMatchObject({ deleted: true, body: null });
    expect(() => mockStore.postGroupMessage(id, " ", PARTNER)).toThrow(
      "A message must be 1 to 2000 characters.",
    );
  });

  it("reports, hides with a reason and caps pins at 3", () => {
    const id = groupWith([PARTNER, MEMBER2]);
    const msg = mockStore.postGroupMessage(id, "spam", MEMBER2);
    expect(() => mockStore.reportGroupMessage(msg.id, "bad", MEMBER2)).toThrow(
      "You cannot report your own message.",
    );
    expect(
      mockStore.reportGroupMessage(msg.id, "advertising", PARTNER).status,
    ).toBe("reported");
    expect(
      mockStore.reportGroupMessage(msg.id, "advertising", PARTNER).status,
    ).toBe("already_reported");
    expect(mockStore.getGroupMessageReports(ADMIN1).messages).toHaveLength(1);
    expect(() =>
      mockStore.moderateGroupMessage(msg.id, "hide", null, ADMIN1),
    ).toThrow("Give a reason of 3 to 500 characters; the author will see it.");
    expect(
      mockStore.moderateGroupMessage(msg.id, "hide", "Advertising", ADMIN1)
        .reports_resolved,
    ).toBe(1);
    expect(
      mockStore.getGroupMessages(id, null, null, PARTNER).messages[0],
    ).toMatchObject({
      hidden: true,
      body: null,
      hidden_reason: null,
    });
    expect(
      mockStore.getGroupMessages(id, null, null, MEMBER2).messages[0],
    ).toMatchObject({
      hidden_reason: "Advertising",
    });
    expect(mockStore.getGroupMessageReports(ADMIN1).messages).toHaveLength(0);

    const ids = [1, 2, 3, 4].map(
      (n) => mockStore.postGroupMessage(id, `m${n}`, PARTNER).id,
    );
    for (const m of ids.slice(0, 3))
      mockStore.moderateGroupMessage(m, "pin", null, ADMIN1);
    expect(() =>
      mockStore.moderateGroupMessage(ids[3]!, "pin", null, ADMIN1),
    ).toThrow("A group can pin at most 3 messages. Unpin one first.");
    expect(
      mockStore.getGroupMessages(id, null, null, PARTNER).pinned,
    ).toHaveLength(3);
  });
});
