/**
 * Frappe renders datetimes as naive strings in the site's System Settings
 * time zone ("2026-11-06 10:15:30.123456"). Converts one to epoch ms.
 * Strings that carry an explicit offset or Z are parsed as such.
 * Returns NaN for anything else.
 */
const NAIVE_RE = /^(\d{4})-(\d{2})-(\d{2})[ T](\d{2}):(\d{2})(?::(\d{2})(?:\.(\d{1,6}))?)?$/;
const OFFSET_RE = /(?:Z|[+-]\d{2}:?\d{2})$/;

export function frappeTimeToEpochMs(value: string, timeZone: string): number {
  const text = value.trim();
  if (OFFSET_RE.test(text)) return Date.parse(text.replace(" ", "T"));
  const m = NAIVE_RE.exec(text);
  if (!m) return Number.NaN;
  const [y, mo, d, h, mi, s, frac] = m.slice(1).map((part, i) =>
    i === 6 ? Number(((part ?? "") + "000").slice(0, 3)) : Number(part ?? 0),
  ) as [number, number, number, number, number, number, number];
  const wallAsUtc = Date.UTC(y, mo - 1, d, h, mi, s, frac);
  // The zone's offset at that instant (two passes settle DST edges).
  let guess = wallAsUtc - offsetMs(wallAsUtc, timeZone);
  guess = wallAsUtc - offsetMs(guess, timeZone);
  return guess;
}

/** Offset (zone wall time − UTC) at `epochMs`, in ms. */
function offsetMs(epochMs: number, timeZone: string): number {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone,
    hourCycle: "h23",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
  }).formatToParts(new Date(epochMs));
  const get = (type: string) => Number(parts.find((p) => p.type === type)?.value ?? 0);
  const wall = Date.UTC(get("year"), get("month") - 1, get("day"), get("hour"), get("minute"), get("second"));
  return wall - Math.floor(epochMs / 1000) * 1000;
}
