import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mockStore } from "./mock-data-engine";
import { HOLD_MESSAGES } from "./reward-split";

// Mock mode must mint, hold, void and reinstate like the database
// (create_reward_shares_for_event, suspend/revoke/reactivate_member,
// migrations 20261111000000 + 20261112000000).
const ADMIN1 = {
  auth: "a1111111-1111-4111-a111-111111111111",
  member: "b1111111-1111-4111-b111-111111111111",
};
const ADMIN2 = {
  auth: "a2222222-2222-4222-a222-222222222222",
  member: "b2222222-2222-4222-b222-222222222222",
};
const PARTNER = "b3333333-3333-4333-b333-333333333333"; // backs SUB
const MORGAN = "b4444444-4444-4444-b444-444444444444"; // backed by ADMIN1
const CLIENT = "d2222222-2222-4222-d222-222222222222"; // backed by PARTNER
const SUB = "d3333333-3333-4333-d333-333333333333"; // backs RETAIL
const RETAIL = "d4444444-4444-4444-d444-444444444444";

let clock = new Date("2026-11-12T07:00:00Z").getTime();
const tick = () => {
  clock += 60_000;
  vi.setSystemTime(clock);
};

function tracker(owner: string, referrers: string[]) {
  const id = crypto.randomUUID();
  mockStore.opportunities.push({
    id,
    member_id: owner,
    opportunity_type: "B",
    title: "test deal",
    estimated_value: 1000,
    currency: "KES",
    notes: null,
    referred_by_contact_ids: referrers,
    status: "Submitted",
    erpnext_lead_id: null,
    created_at: new Date().toISOString(),
    updated_at: new Date().toISOString(),
  });
  return id;
}

function confirmed(actor: string, amount: number, trackerId?: string) {
  const event = mockStore.emitMockWebhook(
    actor,
    amount,
    `T-${crypto.randomUUID()}`,
    "KES",
    trackerId,
  );
  mockStore.confirmValueEvent(event.id, ADMIN1.auth);
  const result = mockStore.confirmValueEvent(event.id, ADMIN2.auth);
  return { event, result };
}

const sharesOf = (eventId: string) =>
  mockStore.rewardShares
    .filter((s) => s.value_event_id === eventId)
    .map(({ recipient_id, level, amount, status }) => ({
      recipient_id,
      level,
      amount,
      status,
    }));

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(clock);
  mockStore.reset();
});
afterEach(() => vi.useRealTimers());

describe("mock confirmation mints the D1 split", () => {
  it("freezes the tracker's co-referrers at ingest and splits on the final signature", () => {
    const trackerId = tracker(RETAIL, [MORGAN, CLIENT, MORGAN]);
    const { event, result } = confirmed(RETAIL, 1000, trackerId);
    expect(event.metadata["l1_attribution_override"]).toEqual([MORGAN, CLIENT]);
    expect(event.metadata["l1_attribution_check"]).toMatchObject({
      status: "ok",
    });
    expect(result.reward_shares_created).toBe(4);
    expect(sharesOf(event.id)).toEqual([
      { recipient_id: MORGAN, level: 1, amount: 350, status: "accrued" },
      { recipient_id: CLIENT, level: 1, amount: 350, status: "accrued" },
      { recipient_id: ADMIN1.member, level: 2, amount: 150, status: "accrued" },
      { recipient_id: PARTNER, level: 2, amount: 150, status: "accrued" },
    ]);
  });

  it("a tracker owned by someone else is not an override", () => {
    const { event } = confirmed(RETAIL, 100, tracker(MORGAN, [CLIENT]));
    expect(event.metadata).toMatchObject({
      attribution_source: "none",
      attribution_note: "tracker_owner_mismatch",
    });
    expect(sharesOf(event.id).map((s) => s.recipient_id)).toEqual([
      SUB,
      PARTNER,
    ]);
  });

  it("a hold rolls back the final signature: pending, one approval, no shares", () => {
    const event = mockStore.emitMockWebhook(
      RETAIL,
      100,
      "T-hold",
      "KES",
      tracker(RETAIL, [RETAIL]),
    );
    expect(event.metadata["l1_attribution_check"]).toMatchObject({
      status: "hold",
      includes_actor: true,
    });
    mockStore.confirmValueEvent(event.id, ADMIN1.auth);
    expect(() => mockStore.confirmValueEvent(event.id, ADMIN2.auth)).toThrow(
      HOLD_MESSAGES.actorListed,
    );
    expect(event.status).toBe("pending_confirmation");
    expect(event.approver_2_id).toBeNull();
    expect(
      mockStore.approvals.filter((a) => a.value_event_id === event.id),
    ).toHaveLength(1);
    expect(sharesOf(event.id)).toEqual([]);
  });
});

describe("mock suspension voids and reinstatement", () => {
  it("suspension voids unmatured shares only, and standing drops by them", () => {
    const { event } = confirmed(RETAIL, 1000);
    expect(sharesOf(event.id)[0]).toMatchObject({
      recipient_id: SUB,
      amount: 700,
      status: "accrued",
    });
    mockStore.rewardShares.push({
      id: crypto.randomUUID(),
      value_event_id: event.id,
      recipient_id: SUB,
      level: 1,
      amount: 5,
      status: "accrued",
      payable_at: new Date(clock - 1000).toISOString(), // matured
      created_at: new Date(clock - 2000).toISOString(),
    });
    const before = mockStore.calculateMemberStanding(SUB);
    const globalBefore =
      mockStore.getDashboardSummary(ADMIN1.auth).global_confirmed_standing ?? 0;
    tick();
    const result = mockStore.suspendMember(
      SUB,
      "fraud signals on the account",
      ADMIN1.auth,
    );
    expect(result).toMatchObject({
      status: "suspended",
      voided_shares: 1,
      voided_amount: 700,
    });
    // SUB: the 700 L1 voided, the matured 5 kept; PARTNER's L2 untouched.
    expect(
      mockStore.rewardShares
        .filter((s) => s.value_event_id === event.id)
        .map((s) => s.status)
        .sort(),
    ).toEqual(["accrued", "accrued", "voided"]);
    expect(mockStore.calculateMemberStanding(SUB)).toBe(before - 700);
    expect(
      mockStore.getDashboardSummary(ADMIN1.auth).global_confirmed_standing,
    ).toBe(globalBefore - 700);
    expect(mockStore.shareStatusLog.at(-1)).toMatchObject({
      cause: "member_suspended",
      changed_by: ADMIN1.member,
    });
    expect(mockStore.memberStatus(SUB)).toBe("suspended");
  });

  it("mints voided to a suspended recipient and reinstates only the latest suspension's voids", () => {
    confirmed(RETAIL, 100);
    tick();
    mockStore.suspendMember(SUB, "first suspension reason", ADMIN1.auth);
    tick();
    // The suspender may not reactivate; the reinstatement choice is required.
    expect(() =>
      mockStore.reactivateMember(
        SUB,
        "appeal upheld today",
        false,
        ADMIN1.auth,
      ),
    ).toThrow("Distinct decider");
    expect(() =>
      mockStore.reactivateMember(SUB, "appeal upheld today", null, ADMIN2.auth),
    ).toThrow("Say whether the shares voided by the suspension are reinstated");
    expect(
      mockStore.reactivateMember(
        SUB,
        "appeal upheld today",
        false,
        ADMIN2.auth,
      ),
    ).toMatchObject({
      status: "active",
      reinstated_shares: 0,
    });
    tick();
    confirmed(RETAIL, 200);
    tick();
    mockStore.suspendMember(SUB, "second suspension reason", ADMIN2.auth);
    tick();
    const third = confirmed(RETAIL, 300).event;
    expect(sharesOf(third.id)[0]).toMatchObject({
      recipient_id: SUB,
      status: "voided",
    });
    expect(mockStore.shareStatusLog.at(-1)).toMatchObject({
      from_status: null,
      cause: "minted_to_inactive_recipient",
      changed_by: ADMIN2.member,
    });
    tick();
    // ADMIN1 suspended once before, so ADMIN1 is refused as in the SQL (EXISTS).
    expect(() =>
      mockStore.reactivateMember(SUB, "appeal upheld again", true, ADMIN1.auth),
    ).toThrow("Distinct decider");
    expect(mockStore.memberStatus(SUB)).toBe("suspended");
  });

  it("reinstates the voids since the latest suspension with a fresh decider", () => {
    const first = confirmed(RETAIL, 100).event;
    tick();
    mockStore.suspendMember(SUB, "first suspension reason", ADMIN1.auth);
    tick();
    mockStore.reactivateMember(SUB, "appeal upheld today", false, ADMIN2.auth);
    tick();
    const second = confirmed(RETAIL, 200).event;
    tick();
    mockStore.suspendMember(SUB, "second suspension reason", ADMIN2.auth);
    tick();
    const third = confirmed(RETAIL, 300).event;
    tick();
    // A third admin decides (ADMIN1 and ADMIN2 both suspended SUB before).
    mockStore.users.push({
      id: "a5555555-5555-4555-a555-555555555555",
      member_id: "b5555555-5555-4555-b555-555555555555",
      email: "admin3@networktree.io",
      full_name: "Admin Three",
      role: "admin",
      standing_score: 0,
    });
    const result = mockStore.reactivateMember(
      SUB,
      "appeal upheld again",
      true,
      "a5555555-5555-4555-a555-555555555555",
    );
    expect(result).toMatchObject({
      reinstated_shares: 2,
      reinstated_amount: 350,
    });
    expect(sharesOf(first.id)[0]?.status).toBe("voided");
    expect(sharesOf(second.id)[0]?.status).toBe("reinstated");
    expect(sharesOf(third.id)[0]?.status).toBe("reinstated");
    // The next suspension voids them again (unmatured).
    tick();
    expect(
      mockStore.suspendMember(SUB, "third suspension reason", ADMIN1.auth),
    ).toMatchObject({
      voided_shares: 2,
      voided_amount: 350,
    });
  });

  it("revocation voids like suspension and refuses a live admin", () => {
    const { event } = confirmed(RETAIL, 100);
    tick();
    expect(() =>
      mockStore.revokeMember(
        ADMIN2.member,
        "no longer with the firm",
        ADMIN1.auth,
      ),
    ).toThrow("live admin role");
    expect(
      mockStore.revokeMember(SUB, "terminal fraud finding", ADMIN1.auth),
    ).toMatchObject({
      status: "revoked",
      voided_shares: 1,
      voided_amount: 70,
    });
    expect(sharesOf(event.id)[0]?.status).toBe("voided");
    expect(mockStore.shareStatusLog.at(-1)).toMatchObject({
      cause: "member_revoked",
    });
  });
});
