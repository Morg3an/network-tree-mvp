// Vectors produced by the SQL functions of migration 20261118000000
// (normalize_ke_phone, payout_destination_hint) on the local stack. The SQL is
// the authority; this keeps the mock engine's port answering the same.

import { describe, expect, it } from "vitest";
import {
  KE_PHONE_MESSAGE,
  KRA_PIN_PATTERN,
  PAYMENT_REFERENCE_PATTERN,
  currentEatMonth,
  formatEat,
  nairobiDayStart,
  normalizeKePhone,
  payoutDestinationHint,
} from "./payout-format";

describe("normalizeKePhone (normalize_ke_phone)", () => {
  it.each([
    ["0712345678", "254712345678"],
    ["0712 345 678", "254712345678"],
    ["+254712345678", "254712345678"],
    ["254712345678", "254712345678"],
    ["0110123456", "254110123456"],
    ["712345678", "254712345678"],
    ["(0712) 345-678", "254712345678"],
    ["+254 112 345 678", "254112345678"],
  ])("%s → %s", (input, expected) => {
    expect(normalizeKePhone(input)).toBe(expected);
  });

  it.each([
    "0812345678",
    "07123456789",
    "+2540712345678",
    "",
    "abc",
    "+254 7123456789",
  ])("refuses %j with the database's message", (input) => {
    expect(() => normalizeKePhone(input)).toThrow(KE_PHONE_MESSAGE);
  });
});

describe("payoutDestinationHint (payout_destination_hint)", () => {
  it("masks like the database", () => {
    expect(payoutDestinationHint("mpesa", "254712345678", null, null)).toBe(
      "2547*****678",
    );
    expect(payoutDestinationHint("bank", null, "KCB", "1234567890")).toBe(
      "KCB ****7890",
    );
    expect(payoutDestinationHint("bank", null, "B".repeat(45), "12")).toBe(
      `${"B".repeat(40)} ****12`,
    );
  });
});

describe("East Africa Time helpers (UTC+3)", () => {
  it("starts the Nairobi day at 21:00 UTC of the previous day", () => {
    expect(
      nairobiDayStart(new Date("2026-11-18T20:59:59Z")).toISOString(),
    ).toBe("2026-11-17T21:00:00.000Z");
    expect(
      nairobiDayStart(new Date("2026-11-18T21:00:00Z")).toISOString(),
    ).toBe("2026-11-18T21:00:00.000Z");
  });

  it("formats and picks the month in EAT", () => {
    expect(formatEat("2026-11-30T21:30:00Z")).toBe("2026-12-01 00:30");
    expect(currentEatMonth(new Date("2026-11-30T20:59:00Z"))).toBe("2026-11");
    expect(currentEatMonth(new Date("2026-11-30T21:00:00Z"))).toBe("2026-12");
  });
});

describe("formats the RPCs enforce", () => {
  it("KRA PIN", () => {
    expect(KRA_PIN_PATTERN.test("A012345678Z")).toBe(true);
    expect(KRA_PIN_PATTERN.test("P051234567K")).toBe(true);
    expect(KRA_PIN_PATTERN.test("B012345678Z")).toBe(false);
    expect(KRA_PIN_PATTERN.test("A01234567Z")).toBe(false);
  });

  it("payment reference", () => {
    expect(PAYMENT_REFERENCE_PATTERN.test("SJK3H7P2QX")).toBe(true);
    expect(PAYMENT_REFERENCE_PATTERN.test("FT26/0001-A")).toBe(true);
    expect(PAYMENT_REFERENCE_PATTERN.test("ABC12")).toBe(false);
    expect(PAYMENT_REFERENCE_PATTERN.test("-ABC123")).toBe(false);
    expect(PAYMENT_REFERENCE_PATTERN.test("abc123")).toBe(false);
  });
});
