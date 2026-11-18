// End-to-end tests against a BUILT frontend (never the dev server: the CSP
// is off under `vite dev`). Not part of `bun run test`.
//
//   NITRO_PRESET=node-server VITE_USE_MOCK_DATA=false \
//     VITE_API_URL=http://127.0.0.1:8788 bun run build
//   bun run test:e2e                      # mock isolation + security headers
//   E2E_LIVE=1 bun run test:e2e           # + live smoke (stack + gateway on 8788)
//
// The browser revision is pinned by @playwright/test (1.62.1 → chromium 1234).
// `process.env` (Node, test runner only) is read with bracket access; the
// dot-access rule (AGENTS.md §7.6) is about `import.meta.env` in app code.
import { defineConfig, devices } from "@playwright/test";

const env = process.env;
const PORT = Number(env["E2E_PORT"] ?? 4173);
const externalBaseURL = env["E2E_BASE_URL"];
const baseURL = externalBaseURL ?? `http://127.0.0.1:${PORT}`;
const ci = !!env["CI"];

export default defineConfig({
  testDir: "./e2e",
  testMatch: "**/*.e2e.ts",
  fullyParallel: false,
  workers: 1,
  retries: 0,
  forbidOnly: ci,
  reporter: [["list"]],
  outputDir: "./test-results",
  use: {
    baseURL,
    trace: "retain-on-failure",
    serviceWorkers: "block",
  },
  projects: [{ name: "chromium", use: { ...devices["Desktop Chrome"] } }],
  ...(externalBaseURL
    ? {}
    : {
        webServer: {
          command: "node .output/server/index.mjs",
          url: `${baseURL}/auth`,
          env: { PORT: String(PORT), HOST: "127.0.0.1" },
          reuseExistingServer: !ci,
          timeout: 30_000,
        },
      }),
});
