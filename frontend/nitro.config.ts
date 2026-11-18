// Static-file security headers
//
// Static assets (/assets/*, robots.txt, the favicon) are served before
// src/server.ts, so they never got its headers. One route rule fixes that:
//   - node-server preset: Nitro adds these headers to every response, static included;
//   - cloudflare / netlify presets: Nitro writes them into `.output/public/_headers`,
//     which the host applies to static files.
// HTML responses still get the CSP and the same base headers from src/server.ts.
// HSTS is ignored by browsers over plain http, so sending it everywhere is harmless.
import { defineConfig } from "nitro/config";
import { BASE_SECURITY_HEADERS } from "./src/lib/csp";

export default defineConfig({
  routeRules: {
    "/**": {
      headers: {
        ...BASE_SECURITY_HEADERS,
        "Strict-Transport-Security": "max-age=31536000; includeSubDomains",
      },
    },
  },
});
