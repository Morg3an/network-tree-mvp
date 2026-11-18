import { createHash, createHmac, timingSafeEqual } from "node:crypto";

/** Header Frappe sets when "Enable Security" is on (frappe/integrations/doctype/webhook). */
export const FRAPPE_SIGNATURE_HEADER = "x-frappe-webhook-signature";

const BASE64_RE = /^[A-Za-z0-9+/]+={0,2}$/;

/**
 * Frappe signs `frappe.as_json(data)` — exactly the bytes it sends as the body
 * (Frappe v16 renders the JSON template once and reuses it for both) — with
 * HMAC-SHA256 under the Webhook Secret, base64-encoded.
 *
 * Verified over the raw request bytes BEFORE any JSON parsing. Constant-time
 * compare of the 32-byte digests; malformed headers are rejected without
 * comparing.
 */
export function verifyFrappeSignature(raw: Buffer, header: string | string[] | undefined, secret: string): boolean {
  if (typeof header !== "string" || header.length === 0 || header.length > 128) return false;
  const value = header.trim();
  if (!BASE64_RE.test(value)) return false;
  const received = Buffer.from(value, "base64");
  const expected = createHmac("sha256", secret).update(raw).digest();
  return received.length === expected.length && timingSafeEqual(received, expected);
}

/** Test/ops helper: the header value Frappe would send for `raw`. */
export function signFrappeBody(raw: Buffer | string, secret: string): string {
  return createHmac("sha256", secret).update(raw).digest("base64");
}

/** Replay-cache key material: sha256 of the exact signed bytes. */
export function bodyDigest(raw: Buffer): string {
  return createHash("sha256").update(raw).digest("hex");
}
