// supabase/functions/_shared/cors.ts

/**
 * ERPNext talks to this function server-to-server, so CORS is irrelevant for
 * the real caller. We deliberately do NOT emit a wildcard origin: the only
 * browser callers should be origins we explicitly allow via ERPNEXT_URL.
 */
export function buildCorsHeaders(): Record<string, string> {
  const erpnextOrigin = allowedErpnextOrigin();
  const headers: Record<string, string> = {
    'Access-Control-Allow-Headers':
      'authorization, x-client-info, apikey, content-type, x-erpnext-webhook-secret',
    'Access-Control-Allow-Methods': 'POST, OPTIONS',
    'Access-Control-Max-Age': '86400',
  };
  if (erpnextOrigin) {
    headers['Access-Control-Allow-Origin'] = erpnextOrigin;
    headers['Vary'] = 'Origin';
  }
  return headers;
}

function allowedErpnextOrigin(): string | null {
  const base = (
    Deno.env.get('ERPNEXT_URL') || Deno.env.get('ERPNEXT_API_URL') || ''
  ).trim();
  if (!base) return null;
  try {
    const url = new URL(base);
    return `${url.protocol}//${url.host}`;
  } catch {
    return null;
  }
}

/**
 * Helper to build standard structured JSON HTTP responses with CORS headers.
 */
export function jsonResponse(
  data: Record<string, unknown>,
  status = 200,
): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      ...buildCorsHeaders(),
      'Content-Type': 'application/json',
    },
  });
}

/**
 * CORS for browser-facing functions (e.g. send-invitation-email).
 * Only the app's own origin (APP_BASE_URL) is allowed — never a wildcard.
 * These calls carry the caller's Supabase JWT in the Authorization header,
 * so no cookie credentials are needed.
 */
export function buildAppCorsHeaders(): Record<string, string> {
  const headers: Record<string, string> = {
    'Access-Control-Allow-Headers':
      'authorization, x-client-info, apikey, content-type',
    'Access-Control-Allow-Methods': 'POST, OPTIONS',
    'Access-Control-Max-Age': '86400',
  };
  const appOrigin = allowedAppOrigin();
  if (appOrigin) {
    headers['Access-Control-Allow-Origin'] = appOrigin;
    headers['Vary'] = 'Origin';
  }
  return headers;
}

function allowedAppOrigin(): string | null {
  const base = (Deno.env.get('APP_BASE_URL') || '').trim();
  if (!base) return null;
  try {
    const url = new URL(base);
    return `${url.protocol}//${url.host}`;
  } catch {
    return null;
  }
}

/** JSON response with the app CORS headers (browser-facing functions). */
export function appJsonResponse(
  data: Record<string, unknown>,
  status = 200,
): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      ...buildAppCorsHeaders(),
      'Content-Type': 'application/json',
    },
  });
}
