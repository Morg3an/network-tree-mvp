// frontend/src/lib/payout-format.ts
//
// Pure ports of the payout helpers in migration 20261118000000
// (normalize_ke_phone, payout_destination_hint) plus East Africa Time
// formatting. The SQL stays the authority: the mock engine uses these to
// answer like the database, and the UI uses them only for display and early
// hints, never to decide whether a payout may happen.

export const NAIROBI_OFFSET_MS = 3 * 3600 * 1000; // Africa/Nairobi: UTC+3, no DST
const DAY_MS = 24 * 3600 * 1000;

export const KE_PHONE_MESSAGE =
  "Enter a Kenyan mobile number such as 0712 345 678 or +254 712 345 678";

/** normalize_ke_phone: 07…/01…/+2547…/2541… → 2547XXXXXXXX / 2541XXXXXXXX. */
export function normalizeKePhone(raw: string | null | undefined): string {
  const v = (raw ?? "").replace(/[\s().-]/g, "");
  const m = /^(?:\+?254|0)?([17][0-9]{8})$/.exec(v);
  if (!m || v.length > 13) throw new Error(KE_PHONE_MESSAGE);
  return `254${m[1]}`;
}

/** payout_destination_hint: 2547*****678, "KCB ****3344". */
export function payoutDestinationHint(
  method: "mpesa" | "bank",
  phone: string | null,
  bankName: string | null,
  accountNumber: string | null,
): string {
  if (method === "mpesa") {
    const p = phone ?? "";
    return p.slice(0, 4) + "*".repeat(Math.max(p.length - 7, 0)) + p.slice(-3);
  }
  return `${(bankName ?? "").slice(0, 40)} ****${(accountNumber ?? "").slice(-4)}`;
}

/** Start of the current East Africa Time day, as a UTC instant. */
export function nairobiDayStart(now: Date = new Date()): Date {
  const local = now.getTime() + NAIROBI_OFFSET_MS;
  return new Date(Math.floor(local / DAY_MS) * DAY_MS - NAIROBI_OFFSET_MS);
}

/** `YYYY-MM-DD HH:MI` in East Africa Time (the SQL's to_char format). */
export function formatEat(iso: string | Date): string {
  const d = typeof iso === "string" ? new Date(iso) : iso;
  return new Date(d.getTime() + NAIROBI_OFFSET_MS)
    .toISOString()
    .slice(0, 16)
    .replace("T", " ");
}

/** The current East Africa Time month as `YYYY-MM`. */
export function currentEatMonth(now: Date = new Date()): string {
  return new Date(now.getTime() + NAIROBI_OFFSET_MS).toISOString().slice(0, 7);
}

/** The KRA PIN format set_payout_profile enforces (after trim + uppercase). */
export const KRA_PIN_PATTERN = /^[AP][0-9]{9}[A-Z]$/;

/** The payment reference format process_redemption_request enforces. */
export const PAYMENT_REFERENCE_PATTERN = /^[A-Z0-9][A-Z0-9/-]{5,39}$/;

/**
 * Port of payout_freeze_ends_at (20261120000000): a destination's freeze ends
 * after `freezeHours`, or earlier when an admin verified the payout profile
 * at or after the destination change. A change after verification waits the
 * full freeze.
 */
export function payoutFreezeEndsAt(
  changedAt: string | Date,
  freezeHours: number | null | undefined,
  kycStatus: string | null | undefined,
  kycDecidedAt: string | Date | null | undefined,
): Date {
  const changed = new Date(changedAt).getTime();
  const full = changed + (freezeHours ?? 72) * 3600 * 1000;
  if (kycStatus === "verified" && kycDecidedAt) {
    const decided = new Date(kycDecidedAt).getTime();
    if (decided >= changed) return new Date(Math.min(full, decided));
  }
  return new Date(full);
}
