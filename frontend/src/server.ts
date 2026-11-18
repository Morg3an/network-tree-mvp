import { consumeLastCapturedError } from "./lib/error-capture";
import { renderErrorPage } from "./lib/error-page";

import {
  buildCsp,
  createNonce,
  themeScriptHash,
  withSecurityHeaders,
} from "./lib/csp";

type ServerEntry = {
  fetch: (
    request: Request,
    requestOpts?: { context?: Record<string, unknown> },
  ) => Promise<Response> | Response;
};

let serverEntryPromise: Promise<ServerEntry> | undefined;

async function getServerEntry(): Promise<ServerEntry> {
  if (!serverEntryPromise) {
    serverEntryPromise = import("@tanstack/react-start/server-entry").then(
      (m) => (m.default ?? m) as ServerEntry,
    );
  }
  return serverEntryPromise;
}

// h3 swallows in-handler throws into a normal 500 Response with body
// {"unhandled":true,"message":"HTTPError"} — try/catch alone never fires for those.
async function normalizeCatastrophicSsrResponse(
  response: Response,
): Promise<Response> {
  if (response.status < 500) return response;
  const contentType = response.headers.get("content-type") ?? "";
  if (!contentType.includes("application/json")) return response;

  const body = await response.clone().text();
  if (!isH3SwallowedErrorBody(body)) return response;

  console.error(
    consumeLastCapturedError() ?? new Error(`h3 swallowed SSR error: ${body}`),
  );
  return new Response(renderErrorPage(), {
    status: 500,
    headers: { "content-type": "text/html; charset=utf-8" },
  });
}

function isH3SwallowedErrorBody(body: string): boolean {
  try {
    const payload = JSON.parse(body) as {
      unhandled?: unknown;
      message?: unknown;
    };
    return payload.unhandled === true && payload.message === "HTTPError";
  } catch {
    return false;
  }
}

/**
 * CSP for this request (lib/csp.ts). None on the Vite dev server: HMR and
 * the React refresh preamble inject inline scripts without our nonce.
 */
async function cspFor(nonce: string): Promise<string | undefined> {
  if (import.meta.env.DEV) return undefined;
  return buildCsp({
    nonce,
    themeHash: await themeScriptHash(),
    supabaseUrl: import.meta.env.VITE_SUPABASE_URL,
    connectOrigins: [import.meta.env.VITE_API_URL],
  });
}

function isHttps(request: Request): boolean {
  try {
    return new URL(request.url).protocol === "https:";
  } catch {
    return false;
  }
}

export default {
  async fetch(request: Request, _env: unknown, _ctx: unknown) {
    const nonce = createNonce();
    const csp = await cspFor(nonce);
    const https = isHttps(request);
    try {
      const handler = await getServerEntry();
      // Second argument = TanStack Start request options; `context` seeds
      // the start context that router.tsx reads the nonce from.
      const response = await handler.fetch(request, { context: { nonce } });
      return withSecurityHeaders(
        await normalizeCatastrophicSsrResponse(response),
        { csp, https },
      );
    } catch (error) {
      console.error(error);
      return withSecurityHeaders(
        new Response(renderErrorPage(), {
          status: 500,
          headers: { "content-type": "text/html; charset=utf-8" },
        }),
        { csp, https },
      );
    }
  },
};
