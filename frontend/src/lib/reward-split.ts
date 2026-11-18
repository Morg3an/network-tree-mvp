// frontend/src/lib/reward-split.ts
//
// Mock-mode port of public.create_reward_shares_for_event (migrations
// 20261111000000 + 20261112000000). The ledger rule lives in SQL; this copy
// only exists so mock mode shows the same shares the database would mint.
// Keep it in step with the SQL body: same pools, same D1 split, same holds
// (verbatim 22023 messages), same accrued/voided choice.
//
// Amounts are NUMERIC(18,4) in the database, so the arithmetic runs on
// integer units of 0.0001 (BigInt), never on floats.

export type MemberStatus = "active" | "pending" | "suspended" | "revoked";

export interface PlannedShare {
  recipient_id: string;
  level: 1 | 2;
  amount: number;
  status: "accrued" | "voided";
}

export interface SplitInput {
  actorId: string;
  amount: number;
  metadata: Record<string, unknown>;
  /** backer of a member, or undefined (one backer per member). */
  backerOf: (memberId: string) => string | undefined;
  /** member status, or undefined for an unknown member id. */
  statusOf: (memberId: string) => MemberStatus | undefined;
  percentages: unknown;
}

/** A hold or a malformed list: SQLSTATE 22023 in the database. */
export class RewardHoldError extends Error {
  readonly code = "22023";
}

export const HOLD_MESSAGES = {
  malformed:
    "This event's co-referrer list is malformed. It is held for review.",
  actorListed:
    "This event lists its own submitter as a co-referrer. It is held for review.",
  inactive:
    "This event names a co-referrer who is not an active member. It is held for review.",
  actorBacks:
    "This event's submitter backs a listed co-referrer and would share in their own deal. It is held for review.",
} as const;

const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const UNIT = 10_000n;

function toUnits(value: number): bigint {
  return BigInt(Math.round(value * 10_000));
}

function fromUnits(units: bigint): number {
  return Number(units) / 10_000;
}

/** round(units × bp / 10000) half away from zero, for non-negative inputs. */
function roundHalfUp(numerator: bigint, denominator: bigint): bigint {
  return (2n * numerator + denominator) / (2n * denominator);
}

/** Port of public.reward_override_ids: NULL when absent/null/empty. */
export function rewardOverrideIds(
  metadata: Record<string, unknown>,
): string[] | null {
  const list = metadata["l1_attribution_override"];
  if (list === undefined || list === null) return null;
  if (!Array.isArray(list)) throw new RewardHoldError(HOLD_MESSAGES.malformed);
  const ids: string[] = [];
  for (const value of list) {
    if (typeof value !== "string" || !UUID_RE.test(value))
      throw new RewardHoldError(HOLD_MESSAGES.malformed);
    const id = value.toLowerCase();
    if (!ids.includes(id)) ids.push(id);
  }
  return ids.length === 0 ? null : ids;
}

function percentagesBp(rule: unknown): { l1: bigint; l2: bigint } {
  const value = (rule ?? {}) as { level_1?: unknown; level_2?: unknown };
  const l1 = Number(value.level_1);
  const l2 = Number(value.level_2);
  if (
    value.level_1 == null ||
    value.level_2 == null ||
    !Number.isFinite(l1) ||
    !Number.isFinite(l2)
  ) {
    return { l1: 7000n, l2: 3000n };
  }
  // rule values are NUMERIC(6,4) in the function.
  return {
    l1: BigInt(Math.round(l1 * 10_000)),
    l2: BigInt(Math.round(l2 * 10_000)),
  };
}

/**
 * The shares a confirmation mints. Throws RewardHoldError for a held event,
 * before anything is written, as the SQL rolls back the final signature.
 */
export function planRewardShares(input: SplitInput): PlannedShare[] {
  const amount = toUnits(input.amount);
  const pct = percentagesBp(input.percentages);
  const poolL1 = roundHalfUp(amount * pct.l1, UNIT);
  const roundedL2 = roundHalfUp(amount * pct.l2, UNIT);
  const poolL2 = roundedL2 < amount - poolL1 ? roundedL2 : amount - poolL1;
  const stateOf = (id: string): PlannedShare["status"] =>
    input.statusOf(id) === "active" ? "accrued" : "voided";

  const override = rewardOverrideIds(input.metadata);
  const shares: PlannedShare[] = [];

  if (override === null) {
    const l1 = input.backerOf(input.actorId);
    const l2 = l1 === undefined ? undefined : input.backerOf(l1);
    if (l1 !== undefined && poolL1 > 0n)
      shares.push({
        recipient_id: l1,
        level: 1,
        amount: fromUnits(poolL1),
        status: stateOf(l1),
      });
    if (l2 !== undefined && poolL2 > 0n)
      shares.push({
        recipient_id: l2,
        level: 2,
        amount: fromUnits(poolL2),
        status: stateOf(l2),
      });
    return shares;
  }

  const actor = input.actorId.toLowerCase();
  if (override.includes(actor))
    throw new RewardHoldError(HOLD_MESSAGES.actorListed);
  if (override.some((id) => input.statusOf(id) !== "active"))
    throw new RewardHoldError(HOLD_MESSAGES.inactive);
  if (override.some((id) => input.backerOf(id)?.toLowerCase() === actor))
    throw new RewardHoldError(HOLD_MESSAGES.actorBacks);

  const n = BigInt(override.length);
  const partL1 = poolL1 / n; // trunc: non-negative
  const firstL1 = poolL1 - partL1 * (n - 1n);
  const partL2 = poolL2 / n;
  const firstL2 = poolL2 - partL2 * (n - 1n);

  override.forEach((id, index) => {
    const units = index === 0 ? firstL1 : partL1;
    if (units > 0n)
      shares.push({
        recipient_id: id,
        level: 1,
        amount: fromUnits(units),
        status: "accrued",
      });
  });

  // One combined level-2 share per backer, ordered by the first listed member
  // it backs; a listed member without a backer leaves their part unpaid.
  const combined = new Map<string, bigint>();
  override.forEach((id, index) => {
    const backer = input.backerOf(id);
    if (backer === undefined) return;
    const part = index === 0 ? firstL2 : partL2;
    combined.set(backer, (combined.get(backer) ?? 0n) + part);
  });
  for (const [backer, units] of combined) {
    if (units > 0n)
      shares.push({
        recipient_id: backer,
        level: 2,
        amount: fromUnits(units),
        status: stateOf(backer),
      });
  }
  return shares;
}
