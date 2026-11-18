import { describe, expect, it } from "vitest";
import {
  DEFAULT_REWARD_MATURITY,
  rewardPayableAt,
  shareAvailable,
  shareMaturing,
} from "./reward-maturity";

// Same cases as reward_payable_at() in 20261112000000 (the SQL function is the authority).
describe("rewardPayableAt mirrors public.reward_payable_at", () => {
  const at = (iso: string, rule?: Parameters<typeof rewardPayableAt>[1]) =>
    rewardPayableAt(new Date(iso), rule).toISOString();
  it("skips weekends and keeps the clock time", () => {
    expect(at("2026-11-12T07:00:00Z", { business_days: 10 })).toBe(
      "2026-11-26T07:00:00.000Z",
    );
    expect(at("2026-11-12T07:00:00Z", null)).toBe("2026-11-26T07:00:00.000Z");
  });
  it("skips the rule's holidays", () => {
    expect(at("2026-12-10T07:00:00Z", DEFAULT_REWARD_MATURITY)).toBe(
      "2026-12-24T07:00:00.000Z",
    );
    expect(
      at("2026-12-21T07:00:00Z", {
        ...DEFAULT_REWARD_MATURITY,
        business_days: 5,
      }),
    ).toBe("2026-12-29T07:00:00.000Z");
  });
  it("counts on the rule's time zone calendar", () => {
    // 22:00Z Saturday = 01:00 Sunday in Nairobi → next business day is Monday.
    expect(at("2026-11-14T22:00:00Z", { business_days: 1 })).toBe(
      "2026-11-15T22:00:00.000Z",
    );
    expect(
      at("2026-11-14T22:00:00Z", { business_days: 1, time_zone: "UTC" }),
    ).toBe("2026-11-16T22:00:00.000Z");
  });
  it("refuses 0 and 13 business days", () => {
    expect(() => rewardPayableAt(new Date(), { business_days: 0 })).toThrow();
    expect(() => rewardPayableAt(new Date(), { business_days: 13 })).toThrow();
  });
  it("classifies availability like the my_rewards view", () => {
    const now = new Date("2026-11-20T00:00:00Z");
    expect(shareAvailable("payable", null, now)).toBe(true);
    expect(shareAvailable("accrued", "2026-11-19T00:00:00Z", now)).toBe(true);
    expect(shareAvailable("accrued", "2026-11-21T00:00:00Z", now)).toBe(false);
    expect(shareMaturing("reinstated", "2026-11-21T00:00:00Z", now)).toBe(true);
    expect(shareAvailable("voided", "2026-11-19T00:00:00Z", now)).toBe(false);
    expect(shareMaturing("voided", "2026-11-21T00:00:00Z", now)).toBe(false);
  });
});
