# Network Tree frontend: agent notes

The root `AGENTS.md` is the source of truth (§2.1 Bun rules, §7 frontend architecture). This file only repeats the rules that bite most often inside `frontend/`.

- **Stack:** TanStack Start (SSR) + React 19 + Vite 8 + Tailwind v4, TanStack Router (file-based, `src/routeTree.gen.ts` is generated) and TanStack Query. There is no Supabase data path in live builds: data goes through the Node gateway (`src/lib/api.ts`, `VITE_API_URL`), and the Supabase client exposes `auth` only (GoTrue).
- **Hooks only:** components call `src/hooks/use-*`; each hook validates payloads with zod and branches on `gatewayEnabled()` (gateway in live builds, the mock client in mock mode).
- **Mock engine:** dev server and `VITE_USE_MOCK_DATA=true` builds only. Live builds strip it (`vite.config.ts` `stripMockEngine`). A new mock-only module joins that list. Keep the mock in step with the SQL (`lib/schema-parity.test.ts`, `lib/reward-split.ts`).
- **Env:** read `import.meta.env.VITE_X` with dot access only. A bracket read inlines every `VITE_*` value into the bundle.
- **CSP:** never add `'unsafe-inline'`/`'unsafe-eval'` to `script-src`; a new inline script gets a nonce or a hash in `lib/csp.ts`.
- **Bun only:** `bun install`, `bun run dev|build|lint|test|test:e2e`, `bunx <bin>`. Never npm/npx/yarn/pnpm. `bun.lock` (text) is the lockfile of record; never weaken `bunfig.toml` (`minimumReleaseAge = 86400`, `saveTextLockfile = true`).
- **Done means:** `bun run lint` (no new warnings), `bun run test`, `bun run build`; after touching `lib/supabase.ts`, `lib/api.ts` or the CSP, also the Playwright e2e (`AGENTS.md` §7.8).
- **Ledger rules live in SQL:** never compute balances, sign-offs or reward splits for real in the frontend (the mock ports exist only so mock mode behaves like the database).
