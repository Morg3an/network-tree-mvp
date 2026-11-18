import { describe, expect, it } from "vitest";
import {
  HOLD_MESSAGES,
  planRewardShares,
  rewardOverrideIds,
  type MemberStatus,
  type SplitInput,
} from "./reward-split";

// Vectors from the minting rules in create_reward_shares_for_event (20261111000000 + 20261112000000; the SQL is the authority).
const id = (n: number) =>
  `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const X = id(1); // actor
const Z = id(2); // backs X
const Y = id(3); // backs Z
const A = id(10);
const B = id(11);
const C = id(12);
const D = id(13); // no backer
const P = id(20); // backs A and B
const Q = id(21); // backs C
const S = id(30); // suspended

function input(
  amount: number,
  metadata: Record<string, unknown>,
  overrides: {
    backers?: Record<string, string>;
    statuses?: Record<string, MemberStatus>;
    percentages?: unknown;
  } = {},
): SplitInput {
  const backers: Record<string, string> = overrides.backers ?? {
    [X]: Z,
    [Z]: Y,
    [A]: P,
    [B]: P,
    [C]: Q,
  };
  const known = [X, Z, Y, A, B, C, D, P, Q, S];
  const statuses: Record<string, MemberStatus> = {
    ...Object.fromEntries(known.map((m) => [m, "active" as const])),
    [S]: "suspended",
    ...overrides.statuses,
  };
  return {
    actorId: X,
    amount,
    metadata,
    backerOf: (m) => backers[m],
    statusOf: (m) => statuses[m],
    percentages: overrides.percentages ?? { level_1: 0.7, level_2: 0.3 },
  };
}

const sum = (shares: { amount: number }[]) =>
  Math.round(shares.reduce((t, s) => t + s.amount * 10_000, 0)) / 10_000;

describe("planRewardShares mirrors create_reward_shares_for_event", () => {
  it("standard chain: 70/30 to the actor's backer and theirs, accrued", () => {
    expect(planRewardShares(input(1000, {}))).toEqual([
      { recipient_id: Z, level: 1, amount: 700, status: "accrued" },
      { recipient_id: Y, level: 2, amount: 300, status: "accrued" },
    ]);
  });

  it("caps L2 at amount − L1 (N6: 100.0005 → 70.0004 / 30.0001)", () => {
    const shares = planRewardShares(input(100.0005, {}));
    expect(shares.map((s) => s.amount)).toEqual([70.0004, 30.0001]);
    expect(sum(shares)).toBeLessThanOrEqual(100.0005);
  });

  it("falls back to 0.70/0.30 without a percentages rule", () => {
    const shares = planRewardShares(input(10, {}, { percentages: null }));
    expect(shares.map((s) => s.amount)).toEqual([7, 3]);
  });

  it("mints a voided share to an inactive standard backer (O3)", () => {
    const shares = planRewardShares(
      input(1000, {}, { statuses: { [Z]: "suspended", [Y]: "revoked" } }),
    );
    expect(shares.map((s) => s.status)).toEqual(["voided", "voided"]);
  });

  it("N1: 1.0003 over [A, C, A, B, D] floors, remainder to first, combines L2", () => {
    const shares = planRewardShares(
      input(1.0003, { l1_attribution_override: [A, C, A, B, D] }),
    );
    expect(shares).toEqual([
      { recipient_id: A, level: 1, amount: 0.1752, status: "accrued" },
      { recipient_id: C, level: 1, amount: 0.175, status: "accrued" },
      { recipient_id: B, level: 1, amount: 0.175, status: "accrued" },
      { recipient_id: D, level: 1, amount: 0.175, status: "accrued" },
      { recipient_id: P, level: 2, amount: 0.1501, status: "accrued" },
      { recipient_id: Q, level: 2, amount: 0.075, status: "accrued" },
    ]);
    // D's L2 part is unpaid; the actor's own chain gets nothing.
    expect(
      shares.some((s) => s.recipient_id === Z || s.recipient_id === Y),
    ).toBe(false);
    expect(sum(shares)).toBeLessThan(1.0003);
  });

  it("N2: a listed member who backs another listed member gets one share per level", () => {
    const shares = planRewardShares(
      input(
        100,
        { l1_attribution_override: [A, P] },
        { backers: { [A]: P, [P]: Q } },
      ),
    );
    expect(shares).toEqual([
      { recipient_id: A, level: 1, amount: 35, status: "accrued" },
      { recipient_id: P, level: 1, amount: 35, status: "accrued" },
      { recipient_id: P, level: 2, amount: 15, status: "accrued" },
      { recipient_id: Q, level: 2, amount: 15, status: "accrued" },
    ]);
  });

  it("voids the override L2 share of a suspended backer (O3)", () => {
    const shares = planRewardShares(
      input(
        100,
        { l1_attribution_override: [A] },
        { statuses: { [P]: "suspended" } },
      ),
    );
    expect(shares).toEqual([
      { recipient_id: A, level: 1, amount: 70, status: "accrued" },
      { recipient_id: P, level: 2, amount: 30, status: "voided" },
    ]);
  });

  it("N3: holds with the database's 22023 messages", () => {
    const hold =
      (metadata: Record<string, unknown>, extra = {}) =>
      () =>
        planRewardShares(input(100, metadata, extra));
    expect(hold({ l1_attribution_override: [A, X] })).toThrow(
      HOLD_MESSAGES.actorListed,
    );
    expect(hold({ l1_attribution_override: [A, S] })).toThrow(
      HOLD_MESSAGES.inactive,
    );
    expect(hold({ l1_attribution_override: [id(99)] })).toThrow(
      HOLD_MESSAGES.inactive,
    );
    expect(
      hold({ l1_attribution_override: [A] }, { backers: { [A]: X } }),
    ).toThrow(HOLD_MESSAGES.actorBacks);
    expect(hold({ l1_attribution_override: "x" })).toThrow(
      HOLD_MESSAGES.malformed,
    );
    expect(hold({ l1_attribution_override: [A, 7] })).toThrow(
      HOLD_MESSAGES.malformed,
    );
    expect(hold({ l1_attribution_override: ["not-a-uuid"] })).toThrow(
      HOLD_MESSAGES.malformed,
    );
    try {
      hold({ l1_attribution_override: [X] })();
    } catch (error) {
      expect((error as { code?: string }).code).toBe("22023");
    }
  });

  it("an empty or null override is the standard chain", () => {
    for (const value of [[], null]) {
      expect(
        planRewardShares(input(10, { l1_attribution_override: value })),
      ).toEqual(planRewardShares(input(10, {})));
    }
  });
});

describe("rewardOverrideIds mirrors public.reward_override_ids", () => {
  it("returns null when absent, null or empty; dedupes by first occurrence", () => {
    expect(rewardOverrideIds({})).toBeNull();
    expect(rewardOverrideIds({ l1_attribution_override: null })).toBeNull();
    expect(rewardOverrideIds({ l1_attribution_override: [] })).toBeNull();
    expect(
      rewardOverrideIds({
        l1_attribution_override: [C, A.toUpperCase(), C, A],
      }),
    ).toEqual([C, A]);
  });
});
