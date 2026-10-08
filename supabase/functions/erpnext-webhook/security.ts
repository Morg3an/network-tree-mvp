import {
  MAX_WEBHOOK_BODY_BYTES,
  isRateLimited,
} from '../_shared/supabase_client.ts';
import { jsonResponse } from '../_shared/cors.ts';

/**
 * Verifies the webhook's shared secret.
 *
 * - Requires the header to be present and the env secret to be configured.
 * - Constant-time comparison: both values are HMAC-digested to fixed length
 *   first, then compared byte-wise, so response timing cannot be used to
 *   recover the secret byte by byte.
 */
export async function verifyWebhookSecret(req: Request): Promise<Response | null> {
  const expectedSecret = Deno.env.get('ERPNEXT_WEBHOOK_SECRET');
  const receivedSecret =
    req.headers.get('x-erpnext-webhook-secret') ??
    req.headers.get('X-ERPNext-Webhook-Secret');

  if (!expectedSecret || expectedSecret.length < 16) {
    console.error(
      'ERPNEXT_WEBHOOK_SECRET is missing or too short (min 16 chars). Refusing to serve.',
    );
    return jsonResponse(
      { error: 'Server configuration error: webhook secret not provisioned' },
      503,
    );
  }

  if (typeof receivedSecret !== 'string' || receivedSecret.length === 0) {
    // Deliberately do not reveal whether the problem is the header or the value.
    return jsonResponse(
      { error: 'Unauthorized: Invalid or missing webhook secret header' },
      401,
    );
  }

  const matches = await timingSafeEqual(receivedSecret, expectedSecret);

  if (!matches) {
    return jsonResponse(
      { error: 'Unauthorized: Invalid or missing webhook secret header' },
      401,
    );
  }

  return null; // verified
}

/**
 * HMAC-free constant-time comparison: hash both sides to equal length with a
 * keyed digest, then compare the digests in constant time via Web Crypto.
 */
async function timingSafeEqual(a: string, b: string): Promise<boolean> {
  const key = await crypto.subtle.importKey(
    'raw',
    new TextEncoder().encode('webhook-secret-comparison'),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign'],
  );
  const [da, db] = await Promise.all([
    crypto.subtle.sign('HMAC', key, new TextEncoder().encode(a)),
    crypto.subtle.sign('HMAC', key, new TextEncoder().encode(b)),
  ]);
  const va = new Uint8Array(da);
  const vb = new Uint8Array(db);
  let diff = 0;
  for (let i = 0; i < va.length; i++) diff |= va[i] ^ vb[i];
  return diff === 0;
}

/** Best-effort per-IP rate limit to slow brute force of the shared secret. */
export function checkRateLimit(req: Request): Response | null {
  const ip =
    req.headers.get('x-forwarded-for')?.split(',')[0]?.trim() ??
    req.headers.get('cf-connecting-ip') ??
    'unknown';
  if (isRateLimited(ip)) {
    return jsonResponse(
      { error: 'Too many requests. Slow down.' },
      429,
    );
  }
  return null;
}

/** Reject oversized bodies before parsing to bound memory use. */
export async function readBodyWithLimit(req: Request): Promise<string | null> {
  const reader = req.body?.getReader();
  if (!reader) return '{}';
  const chunks: Uint8Array[] = [];
  let total = 0;
  const decoder = new TextDecoder();
  let text = '';
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > MAX_WEBHOOK_BODY_BYTES) {
      try {
        await reader.cancel();
      } catch {
        // ignore cancel errors
      }
      return null;
    }
    chunks.push(value);
  }
  for (const chunk of chunks) text += decoder.decode(chunk, { stream: true });
  text += decoder.decode();
  return text;
}
