// @lovable.dev/vite-tanstack-config already includes the following — do NOT add them manually
// or the app will break with duplicate plugins:
//   - TanStack devtools (dev-only, first), tanstackStart, viteReact, tailwindcss, tsConfigPaths,
//     nitro (build-only using cloudflare as a default target), VITE_* env injection, @ path alias,
//     React/TanStack dedupe, error logger plugins, and sandbox detection (port/host/strictPort).
// You can pass additional config via defineConfig({ vite: { ... }, etc... }) if needed.
import { defineConfig } from "@lovable.dev/vite-tanstack-config";
import type { Plugin } from "vite";

// Phase 6 (owner, 2026-11-13): the mock engine ships only in the dev server and in
// VITE_USE_MOCK_DATA=true builds (same condition as DEV_TOOLS_ENABLED in
// src/lib/dev-tools.ts). In every other production build these three modules are
// replaced by stubs, so neither the fixtures nor the engine reach the bundle. The
// dev components that import them render only under DEV_TOOLS_ENABLED; a stub that
// is still reached throws instead of silently running a mock.
const MOCK_OFF = `const off = () => { throw new Error("The mock engine is not part of this build."); };
const dead = new Proxy({}, { get: off });`;
const MOCK_STUBS: Record<string, string> = {
  "/src/lib/mock-data-engine.ts": `${MOCK_OFF}
export const mockStore = dead;
export const safeUuid = off;
export const SEED_USERS = [];`,
  "/src/lib/mock-supabase-client.ts": `${MOCK_OFF}
export const mockSupabase = dead;
export class MockSupabaseClient { constructor() { off(); } }`,
  "/src/context/MockSupabaseProvider.tsx": `${MOCK_OFF}
export function MockSupabaseProvider({ children }) { return children; }
export function useMockSupabase() { return off(); }`,
};

function stripMockEngine(): Plugin {
  let strip = false;
  return {
    name: "network-tree:strip-mock-engine",
    enforce: "pre",
    configResolved(config) {
      strip =
        config.isProduction && config.env["VITE_USE_MOCK_DATA"] !== "true";
    },
    load(id) {
      if (!strip) return null;
      const path = id.split("?")[0]?.replaceAll("\\", "/") ?? "";
      const key = Object.keys(MOCK_STUBS).find((suffix) =>
        path.endsWith(suffix),
      );
      return key ? { code: MOCK_STUBS[key]!, moduleSideEffects: false } : null;
    },
  };
}

export default defineConfig({
  plugins: [stripMockEngine()],
  tanstackStart: {
    // Redirect TanStack Start's bundled server entry to src/server.ts (our SSR error wrapper).
    // nitro/vite builds from this
    server: { entry: "server" },
  },
});
