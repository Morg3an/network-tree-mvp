// frontend/src/lib/csp.ts
//
// Content-Security-Policy and security headers for every response the SSR
// server (`src/server.ts`) sends. Static assets served by the CDN directly do
// not pass through here; HTML documents always do.
//
// Scripts: only same-origin files, the per-request nonce (TanStack Start puts
// it on its hydration and asset scripts through router `ssr.nonce`) and the
// theme bootstrap by hash. No 'unsafe-inline', no 'unsafe-eval'.
// Styles: 'unsafe-inline' is required (React style attributes, Radix/sonner/
// xyflow runtime styles); CSS cannot run script under this policy.
// connect-src: same origin, Supabase GoTrue only (`<origin>/auth/v1/`, a
// path-scoped source: since Phase 6 the page never calls PostgREST, Storage
// or Edge Functions) and the gateway origin. Nothing else.

import { THEME_INIT_SCRIPT } from "./theme-script";

/** Origin of a configured URL, or undefined when unset/invalid. */
export function originOf(value: string | undefined): string | undefined {
  const raw = value?.trim();
  if (!raw) return undefined;
  try {
    const url = new URL(raw);
    if (url.protocol !== "https:" && url.protocol !== "http:") return undefined;
    return url.origin;
  } catch {
    return undefined;
  }
}

/** 128-bit random nonce, base64. */
export function createNonce(): string {
  const bytes = new Uint8Array(16);
  crypto.getRandomValues(bytes);
  let bin = "";
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin);
}

async function sha256Base64(text: string): Promise<string> {
  const digest = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(text),
  );
  let bin = "";
  for (const b of new Uint8Array(digest)) bin += String.fromCharCode(b);
  return btoa(bin);
}

let themeHash: Promise<string> | undefined;
export function themeScriptHash(): Promise<string> {
  themeHash ??= sha256Base64(THEME_INIT_SCRIPT);
  return themeHash;
}

export interface CspOptions {
  nonce: string;
  themeHash: string;
  /** Supabase URL; only its GoTrue path is allowed. Invalid/unset → dropped. */
  supabaseUrl: string | undefined;
  /** Extra connect-src origins (the gateway). Invalid entries dropped. */
  connectOrigins: Array<string | undefined>;
}

/** Path-scoped GoTrue source of a Supabase URL, e.g. https://x.supabase.co/auth/v1/ */
export function supabaseAuthSource(
  value: string | undefined,
): string | undefined {
  const o = originOf(value);
  return o ? `${o}/auth/v1/` : undefined;
}

export function buildCsp({
  nonce,
  themeHash,
  supabaseUrl,
  connectOrigins,
}: CspOptions) {
  if (!/^[A-Za-z0-9+/]+={0,2}$/.test(nonce)) {
    throw new Error("Invalid CSP nonce");
  }
  const connect = new Set(["'self'"]);
  const auth = supabaseAuthSource(supabaseUrl);
  if (auth) connect.add(auth);
  for (const origin of connectOrigins) {
    const o = originOf(origin);
    if (o) connect.add(o);
  }
  return [
    "default-src 'self'",
    `script-src 'self' 'nonce-${nonce}' 'sha256-${themeHash}'`,
    "script-src-attr 'none'",
    "style-src 'self' 'unsafe-inline'",
    "img-src 'self' data: blob:",
    "font-src 'self' data:",
    `connect-src ${[...connect].join(" ")}`,
    "object-src 'none'",
    "base-uri 'self'",
    "form-action 'self'",
    "frame-src 'none'",
    "frame-ancestors 'none'",
    "worker-src 'self'",
    "manifest-src 'self'",
  ].join("; ");
}

/** Headers set on every SSR response (documents, server functions, errors). */
export const BASE_SECURITY_HEADERS: Readonly<Record<string, string>> = {
  "X-Content-Type-Options": "nosniff",
  "X-Frame-Options": "DENY",
  "Referrer-Policy": "strict-origin-when-cross-origin",
  "Cross-Origin-Opener-Policy": "same-origin",
  "Cross-Origin-Resource-Policy": "same-origin",
  "Permissions-Policy":
    "camera=(), microphone=(), geolocation=(), payment=(), usb=(), interest-cohort=()",
};

/**
 * Copies a response with the security headers. The CSP goes on HTML only;
 * HSTS only over https (the browser ignores it on http anyway).
 */
export function withSecurityHeaders(
  response: Response,
  { csp, https }: { csp: string | undefined; https: boolean },
): Response {
  const headers = new Headers(response.headers);
  for (const [name, value] of Object.entries(BASE_SECURITY_HEADERS)) {
    headers.set(name, value);
  }
  const type = headers.get("content-type") ?? "";
  if (csp && type.includes("text/html")) {
    headers.set("Content-Security-Policy", csp);
  }
  if (https) {
    headers.set(
      "Strict-Transport-Security",
      "max-age=31536000; includeSubDomains",
    );
  }
  headers.delete("X-Powered-By");
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}
