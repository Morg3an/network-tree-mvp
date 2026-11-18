// frontend/src/lib/reward-maturity.ts
//
// Mirror of public.reward_payable_at(timestamptz, jsonb)
// (supabase/migrations/20261112000000_reward_maturity_and_suspension_voids.sql):
// a minted share matures `business_days` business days (Mon–Fri, minus the
// rule's holidays) after minting, counted on the calendar of the rule's time
// zone, at the same local clock time. Used by the mock engine only; the live
// value is always computed by the database.

export interface RewardMaturityRule {
  business_days?: number;
  time_zone?: string;
  holidays?: string[];
}

export const DEFAULT_REWARD_MATURITY: Required<RewardMaturityRule> = {
  business_days: 10,
  time_zone: "Africa/Nairobi",
  holidays: [
    "2026-12-12",
    "2026-12-25",
    "2026-12-26",
    "2027-01-01",
    "2027-03-26",
    "2027-03-29",
    "2027-05-01",
    "2027-06-01",
    "2027-10-10",
    "2027-10-11",
    "2027-10-20",
    "2027-12-12",
    "2027-12-13",
    "2027-12-25",
    "2027-12-26",
    "2027-12-27",
  ],
};

interface LocalParts {
  y: number;
  m: number;
  d: number;
  h: number;
  mi: number;
  s: number;
  ms: number;
}

function localParts(instant: number, timeZone: string): LocalParts {
  const fmt = new Intl.DateTimeFormat("en-CA", {
    timeZone,
    hourCycle: "h23",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
  });
  const p: Record<string, number> = {};
  for (const part of fmt.formatToParts(new Date(instant))) {
    if (part.type !== "literal") p[part.type] = Number(part.value);
  }
  return {
    y: p["year"]!,
    m: p["month"]!,
    d: p["day"]!,
    h: p["hour"]!,
    mi: p["minute"]!,
    s: p["second"]!,
    ms: ((instant % 1000) + 1000) % 1000,
  };
}

/** Offset (ms) of `timeZone` at `instant`: local wall time minus UTC. */
function offsetAt(instant: number, timeZone: string): number {
  const l = localParts(instant, timeZone);
  return Date.UTC(l.y, l.m - 1, l.d, l.h, l.mi, l.s, l.ms) - instant;
}

export function rewardPayableAt(
  from: Date,
  rule?: RewardMaturityRule | null,
): Date {
  const days = rule?.business_days ?? DEFAULT_REWARD_MATURITY.business_days;
  const tz = rule?.time_zone || DEFAULT_REWARD_MATURITY.time_zone;
  if (!Number.isInteger(days) || days < 1 || days > 12) {
    throw new Error(
      `reward_maturity business_days must be 1..12 (got ${days})`,
    );
  }
  const holidays = new Set(rule?.holidays ?? []);
  const local = localParts(from.getTime(), tz);
  // Walk the local calendar as UTC dates (no DST inside a date-only walk).
  const day = new Date(Date.UTC(local.y, local.m - 1, local.d));
  let counted = 0;
  let steps = 0;
  while (counted < days) {
    day.setUTCDate(day.getUTCDate() + 1);
    if (++steps > 366)
      throw new Error("reward_payable_at: no business day within a year");
    const dow = day.getUTCDay();
    if (dow !== 0 && dow !== 6 && !holidays.has(day.toISOString().slice(0, 10)))
      counted++;
  }
  const wall = Date.UTC(
    day.getUTCFullYear(),
    day.getUTCMonth(),
    day.getUTCDate(),
    local.h,
    local.mi,
    local.s,
    local.ms,
  );
  let guess = wall - offsetAt(wall, tz);
  guess = wall - offsetAt(guess, tz);
  return new Date(guess);
}

/** Share counts toward the redeemable balance (§5.4, 20261112000000). */
export function shareAvailable(
  status: string,
  payableAt: string | null,
  now: Date = new Date(),
): boolean {
  if (status === "payable") return true;
  if (status === "accrued" || status === "reinstated") {
    return payableAt !== null && Date.parse(payableAt) <= now.getTime();
  }
  return false;
}

/** Share is still maturing (counts toward maturing_balance). */
export function shareMaturing(
  status: string,
  payableAt: string | null,
  now: Date = new Date(),
): boolean {
  return (
    (status === "accrued" || status === "reinstated") &&
    payableAt !== null &&
    Date.parse(payableAt) > now.getTime()
  );
}
