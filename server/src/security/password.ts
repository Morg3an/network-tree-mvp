import { createHash } from "node:crypto";

/**
 * Password policy for accounts the gateway creates or helps create (join via
 * invitation, the signup pre-check). At least 12 characters, at most 72 bytes
 * (bcrypt reads no more), not on a short list of common passwords, and not in
 * a known breach corpus (Have I Been Pwned range API, k-anonymity: only the
 * first 5 hex chars of the SHA-1 leave this process, with response padding).
 *
 * The breach lookup fails open: an unreachable or slow API never blocks a
 * signup. Results never carry the password or its hash.
 */
export const PASSWORD_MIN_CHARS = 12;
export const PASSWORD_MAX_BYTES = 72;

export type PasswordVerdict =
  | { ok: true; breach_check: "passed" | "unavailable" | "disabled" }
  | { ok: false; reason: "too_short" | "too_long" | "common" | "breached"; message: string };

export interface PasswordPolicyConfig {
  mode: "hibp" | "disabled";
  rangeUrl: string;
  timeoutMs?: number;
  fetchImpl?: typeof fetch;
}

// Lower-cased; checked after stripping trailing digits and symbols too.
const COMMON = new Set([
  "password", "passw0rd", "password1", "qwerty", "qwertyuiop", "letmein", "welcome", "iloveyou",
  "admin", "administrator", "changeme", "monkey", "dragon", "football", "baseball", "sunshine",
  "princess", "trustno1", "abc123", "123456", "1234567890", "123456789012", "qwerty123",
  "networktree", "cygnite", "cygniteafrica", "nairobi", "kenya", "mpesa", "safaricom",
]);

function isCommon(password: string): boolean {
  const lower = password.toLowerCase();
  const stem = lower.replace(/[^a-z]+$/u, "");
  if (COMMON.has(lower) || COMMON.has(stem)) return true;
  if (/^(.)\1+$/u.test(password)) return true; // one repeated character
  const chars = [...lower];
  const sequential = chars.every((c, i) => i === 0 || c.charCodeAt(0) - chars[i - 1]!.charCodeAt(0) === 1);
  return sequential;
}

async function breached(password: string, cfg: PasswordPolicyConfig): Promise<boolean | undefined> {
  const sha1 = createHash("sha1").update(password, "utf8").digest("hex").toUpperCase();
  const prefix = sha1.slice(0, 5);
  const suffix = sha1.slice(5);
  try {
    const res = await (cfg.fetchImpl ?? fetch)(`${cfg.rangeUrl}${prefix}`, {
      headers: { "Add-Padding": "true", "User-Agent": "network-tree-gateway" },
      signal: AbortSignal.timeout(cfg.timeoutMs ?? 2_000),
      redirect: "error",
    });
    if (!res.ok) return undefined;
    const body = await res.text();
    for (const line of body.split("\n")) {
      const [hash, count] = line.trim().split(":");
      if (hash === suffix && Number(count) > 0) return true; // padding rows have count 0
    }
    return false;
  } catch {
    return undefined;
  }
}

export function createPasswordPolicy(cfg: PasswordPolicyConfig) {
  return async function check(password: string): Promise<PasswordVerdict> {
    if ([...password].length < PASSWORD_MIN_CHARS) {
      return { ok: false, reason: "too_short", message: `Use at least ${PASSWORD_MIN_CHARS} characters.` };
    }
    if (Buffer.byteLength(password, "utf8") > PASSWORD_MAX_BYTES) {
      return { ok: false, reason: "too_long", message: `Use at most ${PASSWORD_MAX_BYTES} bytes.` };
    }
    if (isCommon(password)) {
      return { ok: false, reason: "common", message: "This password is too common. Choose a less predictable one." };
    }
    if (cfg.mode === "disabled") return { ok: true, breach_check: "disabled" };
    const hit = await breached(password, cfg);
    if (hit === true) {
      return {
        ok: false,
        reason: "breached",
        message: "This password appears in a known data breach. Choose a different one.",
      };
    }
    return { ok: true, breach_check: hit === false ? "passed" : "unavailable" };
  };
}

export type PasswordCheck = ReturnType<typeof createPasswordPolicy>;
