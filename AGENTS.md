# CYGNITE.AFRICA: NETWORK TREE MVP

## MASTER AI CONTEXT AND ARCHITECTURE DIRECTIVE

**To every AI agent working in this repo:** this is a compliance-bound financial and trust ledger. Read this whole file before changing any code. Code that ignores the boundaries below (above all the split between the CRM and the ledger) is rejected even when it works.

This file describes the system **as it is in the working tree**. The code, the migrations, the tests and `.github/workflows/ci.yml` are the source of truth; when this file and the code disagree, the code wins and this file gets fixed.

- **PART A, THE CODEBASE** (§1 to §8): layout, toolchain, environments, database, gateway, frontend, verification.
- **PART B, THE LEDGER RULES** (§9 to §15): business, security and compliance rules. They are constraints, not opinions.

---

# TABLE OF CONTENTS

- **PART A, THE CODEBASE**
  - §1 Repository map
  - §2 Toolchain: Bun (both packages), Node 22 (gateway runtime), Supabase CLI
  - §3 Dependency policy and supply-chain rules
  - §4 Environments: env files, ports, variables, dev vs prod, hosted state
  - §5 Database: migrations, RLS, RPCs, roles and grants, balance formula, seed, test coverage
  - §6 Node gateway (`server/`): rules, pipeline, routes, worker, tests
  - §7 Frontend (TanStack Start): data layer, CSP, mock engine, tests
  - §8 Verification commands
- **PART B, THE LEDGER RULES**
  - §9 Prime directives
  - §10 CRM vs ledger
  - §11 Opportunity tracker flow
  - §12 Value events and the reward split
  - §13 Rewards and cash redemption
  - §14 Sanctions, appeals, decay
  - §15 Abuse mitigation and webhook contracts

---

# PART A: THE CODEBASE

## §1 REPOSITORY MAP

Two JS packages in one repo: the frontend (`frontend/`, Vite/Bun) and the gateway (`server/`, Node 22, Bun-managed). The root is not a package: never add a root `package.json`.

- `server/`: Node gateway (Fastify + Drizzle + zod + Redis, §6). Own `bun.lock`/`bunfig.toml` (same guards as `frontend/`); `.env.example` (tracked, local-only values; CI boots the gateway from it); `README.md` (operator notes).
  - `src/env.ts` / `src/worker-env.ts`: zod env (refuses forbidden DB users, wildcard CORS, private seal keys). `src/server.ts`: env → role posture → Redis → listen. `src/worker.ts`: outbox worker (`node dist/worker.js`). `src/app.ts`: hook pipeline + routes (testable, no listen).
  - `src/db/{pools,context}.ts`: login-role pools, `assertRolePosture()`, `withUser()/withAnon()/withIngest()`. `src/plugins/`: access, audit, auth (JWT), cors (+ headers), errors, idempotency, rate-limit. `src/http/{route,openapi}.ts`: `defineRoute()` + OpenAPI 3.1.
  - `src/modules/`: auth, members, opportunities, webhooks, ledger, invitations, redemptions, payouts, payout-dispatch, groups (routes, events, chat). `src/jobs/`: runner, handlers, invitation-, payout- and group-event-email, payout-dispatch, reconcile, log. `src/integrations/{erpnext,intasend}/`: REST clients (timeouts, retries, circuit breaker). `src/crypto/seal.ts`: RSA-OAEP token seal. `src/email/transport.ts`: Mailpit / Resend.
  - `test/`: vitest integration tests (§6.8); `helpers.ts` (owner fixtures, GoTrue logins), `fake-frappe.ts`, `fake-intasend.ts`.
- `frontend/`: TanStack Start app. `AGENTS.md` (short rules; this file stays the source of truth), `bun.lock`/`bunfig.toml`, `vite.config.ts` (`@lovable.dev/vite-tanstack-config` + `stripMockEngine`, §7.7), `nitro.config.ts` (headers on every response, §7.5), `playwright.config.ts` + `e2e/` (§7.8).
  - `src/lib/`: `supabase.ts` (auth-only proxy / mock switch, §7.2), `api.ts` (gateway client, §7.3), `reward-split.ts` + `reward-maturity.ts` (mock SQL ports), `policies.ts` (policy texts, `POLICY_VERSION`), `dev-tools.ts`, `csp.ts` + `theme-script.ts` (§7.5), `mock-data-engine.ts` + `mock-supabase-client.ts` (in-memory Postgres/PostgREST simulator), `schema-parity.test.ts`, `route-guards.ts`, `error-capture.ts` + `error-page.ts` (+ `src/server.ts`: SSR error recovery and headers).
  - `src/types/database.ts` (hand-maintained), `src/hooks/use-*.ts`, `src/routes/` (§7.4), `src/components/{ui,layout,network,redeem,events,consent,groups,dev}/`, `src/context/MockSupabaseProvider.tsx`.
- `supabase/`: `config.toml` (`project_id = "network-tree-mvp"`; container names depend on it), `migrations/*.sql` (schema of record, §5.1), `seed.sql` and `fixtures/rewards_demo.sql` (§5.5).
- `.github/workflows/ci.yml` (the only workflow and THE gate, §8.1); `.env.example` (points to the per-package templates); `AGENTS.md` / `CLAUDE.md`; `.freebuff/` (another agent's workspace, excluded via `.git/info/exclude`: leave it); `RUNBOOK.md` (local ops, gitignored).

There is no `supabase/functions/` directory and no Edge Function: never re-create them. `supabase/snippets/` (Studio scratch) is gitignored.

**Doc governance (§1.1):** `.gitignore` §8 ignores `*.md` except `README.md`, `AGENTS.md` and `CLAUDE.md`, so this file, `frontend/AGENTS.md` and the root `CLAUDE.md` are tracked and reviewed like code. `RUNBOOK.md` and `PLAN.md` stay local.
- Anything CI or another machine must know goes into a tracked file (this file, `server/README.md`, code comments, migration headers). Never put a secret, a hosted value or a real member's data in it.
- `CLAUDE.md` imports this file with `@AGENTS.md` and adds Claude Code session rules. Facts about the system live here, not there.
- **Update mandate:** `CLAUDE.md` §1. Record the current contract, not history; `AGENTS.md` + `CLAUDE.md` stay under 150,000 characters.

## §2 TOOLCHAIN

### §2.1 Bun (frontend/)

Bun (1.4.x) is the only package manager and script runner. Never `npm`, `npx`, `yarn` or `pnpm`.

```bash
cd frontend/
bun install  # bun.lock is the lockfile of record
bun run dev  # dev server → http://localhost:8080 (always mock-capable, no CSP)
bun run build  # production build → .output/ (default Nitro preset: cloudflare)
bun run build:dev  # development-mode build
bun run lint  # eslint (prettier-integrated)
bun run format  # prettier --write .
bun run test  # vitest run (unit tests + schema-parity guard, §7.8)
bun run test:e2e  # Playwright against .output (needs a NITRO_PRESET=node-server build, §7.8)
bun run typecheck:e2e  # tsc -p e2e/tsconfig.json (0 errors)
bunx playwright install chromium  # once per machine (revision pinned by @playwright/test)
bun add <pkg> / bun remove <pkg>
bunx <bin>  # one-off binaries
```

Rules:
1. `bun.lock` is text (`saveTextLockfile = true` in `bunfig.toml`). Commit it with every dependency change.
2. `minimumReleaseAge = 86400` in `bunfig.toml`: Bun refuses versions published less than 24 h ago. Never lower or remove it, never bypass it with `--no-save`-style flags.
3. If a `package-lock.json` or `yarn.lock` appears: delete it, `rm -rf node_modules`, `bun install`.
4. CI runs the frontend commands of §8.1 verbatim; keep them working.
5. Run the Supabase CLI through bun: `bunx supabase <cmd>`.
6. App `tsc --noEmit` has 20 pre-existing errors. It is not a gate (`build` and `lint` are), but never add new ones. `bun run lint` has 5 known warnings; add no new ones.

### §2.2 Supabase CLI (local stack)

Requires Docker. Container names embed `project_id`: `supabase_db_network-tree-mvp`, `supabase_kong_network-tree-mvp`, `supabase_auth_network-tree-mvp`, ... Every `docker exec` / `psql` uses `supabase_db_network-tree-mvp`.

```bash
bunx supabase start  # boots the stack; applies migrations, then seed
bunx supabase db reset  # wipe DB → replay migrations → re-seed
bunx supabase db lint  # informational (CI: || true)
bunx supabase stop
```

Dev CLI: v3.2.0 (via bunx). CI uses `supabase/setup-cli@v1` pinned to the same exact version (`version: latest` queries the GitHub releases API and fails on shared runners with "rate limit exceeded"); bump both together.

- **`bunx supabase db push` without a flag targets the LOCAL stack** (`Target: local stack (127.0.0.1:54322)`). "Local database is up to date" says nothing about hosted.
- Hosted pushes need `--remote` (from an agent also `--yes`) and are owner actions: `migration list --remote` → `db push --remote --dry-run` → `--yes` → every new header's detection query via `db query --remote --read-only -f <file> -o json` (§4.5, §4.6). Never push unreviewed migrations.
- `config.toml` uses `[auth.email] enabled` / `[auth.sms] enabled` (CLI v3.1 renamed `enable_signup` in those two sections; the old keys warn on every command and are removed in v4). The top-level `[auth] enable_signup` is valid. `[edge_runtime] enabled = false`.
- Auth settings (`jwt_expiry` etc.) take effect only after `bunx supabase stop && bunx supabase start`; `db reset` does not reload them.

### §2.3 Node gateway (server/)

- **Package manager Bun, runtime Node ≥ 22.12** (`engines`). `bun run <script>` runs the script's binary (`tsc`, `vitest`, `node`) under Node; never use Bun's runtime. CI uses `actions/setup-node@v4` with `node-version: 22`. Code must stay Node-22-compatible (no Node 23+ APIs).
- `server/bunfig.toml` carries the same guards as `frontend/`. Never weaken them.
- Dependencies are **exact pins**: `fastify`, `drizzle-orm`, `pg`, `jose`, `zod`, `ioredis`; dev: `typescript`, `vitest`, `@types/node` 22.x (matches the runtime), `@types/pg`. Never add `drizzle-kit` (§6.9).
- TypeScript: `module`/`moduleResolution` = `nodenext`, so relative imports end in `.js`. Strict-plus flags: `noUncheckedIndexedAccess`, `exactOptionalPropertyTypes`, `noPropertyAccessFromIndexSignature`, `verbatimModuleSyntax`.

```bash
cd server
bun install --frozen-lockfile
bun run typecheck  # tsc --noEmit over src + test
bun run test  # vitest integration tests (needs the local stack + Redis)
bun run build  # tsc -p tsconfig.build.json → dist/ (gitignored)
bun run start  # node dist/server.js (export server/.env first)
bun run start:worker  # node dist/worker.js (export server/.env first)
```

## §3 DEPENDENCY POLICY AND SUPPLY-CHAIN RULES

Preserve these; they are already in place.

1. `bunfig.toml` guards (`minimumReleaseAge = 86400`, `saveTextLockfile = true`) are security config. Weakening them is rejected.
2. `bun.lock` is the review surface. Never commit a hand-edited or unverified regenerated lockfile; never install with the lockfile deleted.
3. `frontend/package.json` `"overrides"` pins `"rolldown": "1.2.1"` (Vite 8's bundler). Do not remove it, and never "fix" drift by taking a newer rolldown.
4. `nitro` (`3.0.260603-beta`, dev dependency) is coupled to TanStack Start's server bundling: bump it only together with `@tanstack/react-start` and `vite`.
5. No new dependency without need. The stack already provides: Radix primitives (headless UI), `lucide-react` (icons), `sonner` (toasts), `zod`, TanStack Query, `@supabase/supabase-js` (auth only), `@xyflow/react` (network graph). A new dependency lands with a lockfile diff and green `build` + `test` + `lint`.
6. Never upgrade wholesale (`bun update`); use targeted `bun add pkg@version` and match the package's existing pin style. `@playwright/test` is an exact pin (`1.62.1`) that also pins the Chromium revision: bump deliberately, then `bunx playwright install chromium` and `bun run test:e2e`. It is the only Playwright package; never add `playwright` beside it.
7. No workflow runs SonarQube. Dependency review = the `bun.lock` diff + the release-age guard.
8. `server/` follows rules 1, 2, 5 and 6 with its own `bun.lock`; gateway dependency changes land with green `typecheck && test && build`. Prefer a small in-repo module over a framework plugin whose surface is larger than the need (CORS, security headers, rate limiting and OpenAPI are hand-written in `server/src/plugins` and `server/src/http` for this reason).

## §4 ENVIRONMENTS

Three env files feed three consumers. Mixing them up is the most common integration bug.

| File (gitignored) | Runtime | Consumed by |
|---|---|---|
| `frontend/.env` | Vite build/client | `import.meta.env.VITE_*` |
| `server/.env` | gateway and worker | `process.env` → `src/env.ts` / `src/worker-env.ts` (zod; boot fails on any invalid key) |
| root `.env` | humans / CLI only | manual psql etc. It may hold hosted values: never print it |

Start from the tracked templates (`frontend/.env.example`, `server/.env.example`; the root `.env.example` only points to them). **No gateway secret may ever appear in a `VITE_*` variable**: Vite inlines them into the public bundle.

### §4.1 Frontend variables (`frontend/.env`)

| Var | Meaning |
|---|---|
| `VITE_SUPABASE_URL` | Kong origin (`http://127.0.0.1:54321` locally). **Set it in every build.** A live build uses it for GoTrue only; CSP `connect-src` gets `<origin>/auth/v1/`. The `LOCAL_SUPABASE_URL` fallback is not in the CSP, so a build without it fails closed. |
| `VITE_SUPABASE_ANON_KEY` | anon key. **Set it in every build** (the local dev JWT fallback applies on the dev server only; without it a production build never hydrates). CI reads it from `bunx supabase status -o env` (`ANON_KEY`). |
| `VITE_USE_MOCK_DATA` | **Build-time only.** `true` → demo build (mock engine, persona switcher, demo logins, `localStorage.use_mock_data` honoured). Absent/false → **live build**: `stripMockEngine` stubs the mock modules, `checkIsMockMode()` is `false`, no demo tooling. The dev server always has both. |
| `VITE_API_URL` | Gateway **origin** without `/v1` (e.g. `http://127.0.0.1:8787`; a trailing `/v1` or `/` is stripped, `api.ts` adds `/v1`). **Required for every live build**: it is the only data path; without it every data call fails with a clear configuration error. The frontend origin must be in the gateway's `CORS_ORIGINS`. Its origin is the gateway entry of CSP `connect-src`. Not a secret. |
| `VITE_ERPNEXT_WEBHOOK_SECRET` | **Obsolete; no code reads it.** Never set it; CI greps the live bundle for the name. |

`localStorage.use_mock_data = "true" | "false"` is honoured only by the dev server and `VITE_USE_MOCK_DATA=true` builds.

### §4.2 Local port map

| Port | Service |
|---|---|
| 54321 | Kong: `/auth/v1` (the only path a live frontend uses); `/rest/v1` is still served locally but no client data path uses it |
| 54322 | PostgreSQL direct (`postgres:postgres`) |
| 54323 | Supabase Studio |
| 54324 | Mailpit (local SMTP catcher and HTTP API) |
| 54327 | analytics |
| 8080 | frontend dev server |
| 4173 | built frontend for e2e (`node .output/server/index.mjs`, `E2E_PORT`) |
| 8787 | gateway default (`HOST=127.0.0.1`) |
| 8788 | gateway for smoke tests and e2e (CI and local) |
| 6380 | Redis for the gateway: container `network-tree-redis`, bound to 127.0.0.1; the CI service maps the same port. **Not 6379.** |

### §4.3 Gateway variables (`server/.env`, schema `server/src/env.ts`)

| Var | Meaning / constraint |
|---|---|
| `NODE_ENV` | `development` (default) \| `test` \| `production`. `production` adds HSTS and refuses Mailpit / http ERPNext. Tests force `test`. |
| `HOST`, `PORT` | Listen address, default `127.0.0.1:8787`. |
| `LOG_LEVEL` | pino level or `silent` (default `info`). Authorization/cookie/apikey headers are always redacted. |
| `SUPABASE_URL` | Kong URL. Derives `JWKS_URL = ${SUPABASE_URL}/auth/v1/.well-known/jwks.json` and the default `JWT_ISSUER = ${SUPABASE_URL}/auth/v1`. |
| `JWT_ISSUER`, `JWT_AUDIENCE` | Optional overrides (audience default `authenticated`). The issuer must equal the `iss` GoTrue writes; behind a custom domain that is the public auth URL. |
| `DATABASE_URL_API` | MUST log in as `api_authenticator`. `env.ts` rejects `postgres`, `supabase_admin`, `service_role`, `authenticator`, `supabase_auth_admin`, `supabase_storage_admin` and any other user. |
| `DATABASE_URL_INGEST` | MUST log in as `webhook_ingest` (same rejection list). |
| `DB_POOL_MAX` | API pool size, 1..100 (default 10); ingest pool = min(4, this). |
| `CORS_ORIGINS` | Comma list of bare origins (`scheme://host[:port]`). Wildcards and paths are rejected at boot. |
| `REDIS_URL` | `redis://` or `rediss://` (production: `rediss://`). |
| `RATE_LIMIT_MODE` | `enforce` (default, 429) or `monitor` (log only; run the first production week in monitor). |
| `TRUST_PROXY_CIDRS` | IPs/CIDRs allowed to set `X-Forwarded-For`. Empty → forwarding headers ignored. `0.0.0.0/0` and `::/0` are rejected at boot. |
| `ERPNEXT_WEBHOOK_SECRET` | Frappe Webhook Secret (≥ 32 chars); verifies `X-Frappe-Webhook-Signature`. Unset → `/v1/webhooks/erpnext/*` answer 503 and boot logs a warning. |
| `ERPNEXT_TIME_ZONE` | Frappe System Settings time zone (IANA, default `UTC`, validated with `Intl`). `sent_at` is a naive local time in this zone. |
| `ERPNEXT_WEBHOOK_MAX_SKEW_SEC` | Accepted \|now − sent_at\|, 30..3600 (default 300). Outside → 401 `stale_delivery`. |
| `PAYOUT_DISPATCH` | `disabled` (default; payouts stay manual, `POST /v1/redemptions/:id/dispatch` → 503 `payout_dispatch_disabled`) \| `intasend`. Same value on gateway and worker. |
| `INTASEND_BASE_URL` | Default `https://sandbox.intasend.com/api/v1`; live `https://payment.intasend.com/api/v1`. Production + `intasend` refuses the sandbox host. The gateway uses it only for the public bank-code list. |
| `INTASEND_WEBHOOK_CHALLENGE` | The IntaSend dashboard webhook "challenge" (≥ 32 chars). Unset → `POST /v1/webhooks/intasend` answers 503 (the worker's poll still settles). |
| `INVITE_SEAL_PUBLIC_KEY` | Worker's RSA public key (PEM `-----BEGIN PUBLIC KEY-----` or base64 DER SPKI, ≥ 3072 bits) used to seal invitation tokens into `outbox_job.sealed_secret`. Unset → `POST /v1/invitations` reports `email_delivery: "disabled"` and the resend route answers 503 `email_disabled`. A **private** key is refused at boot (`createPublicKey` would silently derive the public half). |
| `PASSWORD_BREACH_CHECK` | `hibp` (default): new passwords (`/v1/join/redeem`, `/v1/password-check`) are checked against the Have I Been Pwned range API (5-char sha1 prefix only, 2 s timeout, fails open); `disabled` keeps the 12-char minimum, 72-byte maximum and common list (`src/security/password.ts`). |
| `HIBP_RANGE_URL` | Default `https://api.pwnedpasswords.com/range/`; https (http only for localhost), ends in `/`. |

Worker variables (`server/src/worker-env.ts`, same file; the gateway never reads them):

| Var | Meaning / constraint |
|---|---|
| `DATABASE_URL_WORKER` | MUST log in as `crm_worker` (same refusal list). |
| `ERPNEXT_URL` | Frappe site URL. `https` required; http only for localhost / `host.docker.internal`, never in production. |
| `ERPNEXT_API_KEY`, `ERPNEXT_API_SECRET` | Integration user's key pair (`Authorization: token key:secret`). `server/.env` only. |
| `ERPNEXT_TIMEOUT_MS` (8000), `ERPNEXT_MAX_RETRIES` (3) | Per-request timeout; retries for GET/PUT on network/429/5xx. POST is never retried in-client. |
| `ERPNEXT_WRITEBACK_DISABLED` | `true` → `crm.push_standing` jobs complete without contacting ERPNext. |
| `WORKER_POLL_MS` (2000), `WORKER_BATCH` (5), `WORKER_LEASE_SEC` (120) | Claim loop. A job whose lease expires is re-claimable by any worker. |
| `RECONCILE_INTERVAL_SEC` (600) | Converted-Opportunity reconciliation period; `0` disables. |
| `EMAIL_TRANSPORT` (`disabled`) | `disabled` (the worker never claims `email.invitation` jobs), `mailpit` (refused in production), `resend`. |
| `MAILPIT_URL` (`http://127.0.0.1:54324`) | Mailpit HTTP API base (`POST /api/v1/send`). |
| `RESEND_API_KEY` | Required when `EMAIL_TRANSPORT=resend`. The owner adds it; never in chat, never in `VITE_*`. |
| `EMAIL_FROM` | `Name <addr@domain>` (Resend needs a verified domain). Quote it in `.env` files or `set -a; . .env` breaks on `<`. |
| `APP_BASE_URL` | Frontend origin for join links `<APP_BASE_URL>/join?token=…`. Required unless transport disabled; https in production. |
| `PAYOUT_DISPATCH`, `INTASEND_BASE_URL` | As on the gateway; `disabled` → `payout.*` jobs are never claimed. |
| `INTASEND_SECRET_KEY` | IntaSend secret key (`ISSecretKey_test_…`/`_live_…`). Required when `PAYOUT_DISPATCH=intasend`; a `_test_` key is refused in production. Worker only: never on the gateway, never in `VITE_*`, never in chat. |
| `INTASEND_TIMEOUT_MS` (15000), `PAYOUT_POLL_SEC` (60, 10..3600) | Request timeout; how often `sent` attempts get a status query. |
| `INVITE_SEAL_PRIVATE_KEY` | Pair of the gateway's public key: PEM, or base64 DER PKCS#8 or PKCS#1. Worker only: never on the gateway host, never in the DB. Required unless transport disabled. |

### §4.4 Dev vs prod

| Concern | Local / dev | Production / hosted | Directive |
|---|---|---|---|
| Gateway DB role passwords | `supabase/seed.sql` §6 sets `local-dev-api-authenticator`, `local-dev-webhook-ingest`, `local-dev-crm-worker` | Migrations create them **without passwords**: set once out-of-band (`ALTER ROLE … PASSWORD '<≥32 random chars>'`), kept in the secret manager | Never put a role password in a migration, an `.env.example` or a `VITE_*` var. `seed.sql` never runs on hosted. |
| JWT signing | Local GoTrue signs **ES256**, JWKS at `127.0.0.1:54321/auth/v1/.well-known/jwks.json`, `iss = http://127.0.0.1:54321/auth/v1` | The project's JWKS; `iss` = its public auth URL | The gateway accepts ES256/RS256 only. A project on legacy HS256 gets 401 for every token: migrate it to asymmetric keys; never add HS256. |
| JWT lifetime | `config.toml` `jwt_expiry = 900` | Dashboard → Authentication → JWT expiry = 900 | Bounds how long a signed-out token stays valid at the gateway (offline JWKS verification). |
| Passwords, e-mail confirmation | `config.toml` `minimum_password_length = 12`, `enable_confirmations = false` | Dashboard → Authentication: minimum 12, leaked-password protection on, e-mail confirmation on before launch (TODO) | `/signup` calls `/v1/password-check` before GoTrue; joins are checked by the gateway. |
| Anon / service_role keys | Well-known demo JWTs, hardcoded in `server/test/helpers.ts` for negative tests | Secret per project | Both are refused on every gateway user route. The gateway never holds a service_role key. |
| Redis | `docker run -d --name network-tree-redis -p 127.0.0.1:6380:6379 --restart unless-stopped redis:7-alpine` (no persistence, no auth) | Managed Redis with TLS (`rediss://`) and auth | Rate-limit state is disposable. Money/join buckets fail closed (503) on outage. |
| Client IP | Socket address (`TRUST_PROXY_CIDRS` empty) | Load-balancer CIDRs in `TRUST_PROXY_CIDRS` | Without it every request behind an LB shares one IP bucket; a too-broad value lets clients spoof `X-Forwarded-For`. |
| Tunnels (`cloudflared`) to a local gateway | Every caller appears as 127.0.0.1 | Real DNS → LB → gateway | For a tunnel set `TRUST_PROXY_CIDRS=127.0.0.1` and add the tunnel host to `CORS_ORIGINS` for that session only; never ship either to production. |
| CORS | `http://localhost:8080` (+ `http://127.0.0.1:4173` for e2e) | Exact production frontend origins | No wildcards (refused at boot). |
| ERPNext webhooks | Tests sign with a random per-test secret; local smokes use `openssl rand` in the process env only | Frappe **Webhook Secret** (v16 signs the bytes it sends); doctype setup, template and URLs per §6.7 | A dev HMAC key never equals the production secret. Frappe retries non-2xx 3x (1 s, 4 s). |
| ERPNext REST | Worker tests use `test/fake-frappe.ts`. `server/.env`: the staging site's key pair (v16, Africa/Nairobi, **real shared data**), `ERPNEXT_WRITEBACK_DISABLED=true` (override only in a process env) | Dedicated integration user, role `Cygnite Integration`: Lead Read+Create, Contact Read+Write+Create, Opportunity Read+Create, nothing else | The worker only PUTs `custom_standing_score`/`custom_rating_badge` (and `custom_cygnite_member_id` when adopting a Lead's auto-created Contact). |
| ERPNext custom fields | same as production | Data, Unique, No Copy, Read Only, **not** Set Only Once: `custom_cygnite_member_id` on Lead and Contact, `custom_cygnite_tracker_id` on Opportunity; Contact also `custom_standing_score` (Float on new sites; Data accepted, Frappe refuses Data→Float in place) and `custom_rating_badge` (Data). Opportunity Types `Qualified Referral`, `Client Engagement`, `Network Introduction`, `Innovation Milestone` must exist | ERPNext v16 refuses a manual `Converted`/`Quotation` status: a deal converts by Quotation submit (→ `Quotation`) then Sales Order submit (→ `Converted`); both fire `on_change` webhooks. |
| E-mail (invitations, payout and group notices) | Local-only 3072-bit seal key pair in `server/.env`, `EMAIL_TRANSPORT=mailpit`, `APP_BASE_URL=http://localhost:8080` | Fresh seal pair per environment (public → gateway, private → worker secret store). `EMAIL_TRANSPORT=resend`, `RESEND_API_KEY`, `EMAIL_FROM` on a verified domain, https `APP_BASE_URL` | Rotating the pair: drain pending `email.invitation` jobs first; jobs sealed with the old key go `dead` ("seal key mismatch") and the inviter re-sends via `POST /v1/invitations/:id/email`. |
| Audit retention | pg_cron `gateway-audit-maintain` (`17 3 * * *`) runs `gateway_audit_maintain()` as `postgres` | Same; enable `pg_cron` if the migration reports it unavailable | 12 months, by dropping whole monthly partitions. Never shorten it from an RPC or a client role. |
| Other cron jobs | `gateway-idempotency-purge` (`41 * * * *`), `outbox-expire` (`*/15 * * * *`), `payout-tax-record-purge` (`23 4 1 * *`, deletes tax records older than 7 years), `group-event-reminders` (`*/15 * * * *`), `group-message-purge` (`47 3 * * *`, 12 months) | same | |
| Payouts | `seed.sql` §7 unpauses `payout_controls`; `payout_tax` stays `{withholding_rate: 0, threshold: 0}` | Migration `20261118000000` seeds `payout_controls` **paused** and `payout_tax` 0/0: a migrations-only database moves no money | An admin unpauses with `PUT /v1/rules/payout_controls` once two admins exist; the withholding rate stays 0 until the tax adviser confirms it (`PUT /v1/rules/payout_tax`). IntaSend is opt-in per environment (`PAYOUT_DISPATCH=intasend`); the manual path keeps working. |
| IntaSend | **Sandbox** keys in `server/.env` (`PAYOUT_DISPATCH=intasend` only in a smoke's process env); tests use `test/fake-intasend.ts`. The sandbox returns no account name (every attempt waits for Resolve) and reports TS100 without moving money. Daraja is parked (comments) | Live host, live secret key in the worker's secret store, challenge in the gateway's; dashboard webhook URL `<gateway>/v1/webhooks/intasend`. The disbursement wallet must be funded; a short wallet keeps the attempt `queued` (retried every 5 min) | Never put the secret key or the challenge in chat, `ci.yml` or `VITE_*`. The webhook is unsigned: it only queues a status query. |
| HSTS, CSP, headers | Gateway HSTS off unless `NODE_ENV=production`; dev server has no CSP (§7.5) | Gateway HSTS `max-age=31536000; includeSubDomains`; frontend headers per §7.5 (other hosts than node-server/cloudflare/netlify must copy them) | HTTPS only in production; never `'unsafe-inline'`/`'unsafe-eval'` in `script-src`, never a wildcard or the whole Supabase origin in `connect-src`. |
| Reward maturity holidays | Rule `reward_maturity` seeded with Kenyan public holidays 2026-12 … 2027-12 | same | Eid al-Fitr / Eid al-Adha are gazetted yearly: add them with `PUT /v1/rules/reward_maturity` (whole value). Extend the list before 2027-12. |

### §4.5 Detection queries (run read-only after every hosted push; a hit is handed to the owner, never "cleaned up" with UPDATE/DELETE)

| Migration | Query (expect 0 rows) | A hit means |
|---|---|---|
| `20261109000000_lock_reward_share_minting` | shares on events whose status ≠ `confirmed` or with < 2 `value_event_approval` rows (header) | ledger incident: freeze redemptions for the members |
| `20261109000002_redemption_gateway` | `SELECT id FROM public.redemption_request WHERE decided_by = member_id;` | an admin decided their own payout (§9.4) |
| `20261111000000_override_reward_split` | `… GROUP BY ve.id, ve.amount HAVING sum(rs.amount) > ve.amount` (header) | over-minting |
| `20261112000000_reward_maturity_and_suspension_voids` | `SELECT id FROM public.reward_share WHERE status IN ('accrued','reinstated','voided') AND payable_at IS NULL;` | maturity bypass |
| `20261113000000_phase6_gateway_cutover` | the gated RPCs whose `pg_get_functiondef` lacks `require_gateway_request()` (header) | a client write RPC reachable through PostgREST |
| `20261118000000_payout_profiles_and_tax` | `self_or_unapproved` (processing/paid without an approver, or self-approved), `paid_without_record`, `ungated_rpc` | money moved without the second admin or without the tax record; a payout RPC reachable through PostgREST |
| `20261119000000_payout_dispatch_intasend` | `paid_ref_mismatch` (not its succeeded attempt's reference), `rejected_after_send`, `self_dispatched` (requester dispatched or resolved), `ungated_rpc` | money moved, or could move, outside the maker-checker flow |
| `20261120000000_consent_signup_and_kyc_freeze_waiver` | `member_without_consent` (locally only right after `db reset`: test fixtures create such members), `ungated_rpc`, `old_redeem_signature` | a member joined without recorded consent, or the old join RPC is reachable |
| `20261203000000_groups_management` | `ungated_rpc`, `self_decided` (a membership decided by its own member), `anon_roster` | a group write via PostgREST, a self-approval, or an anonymous roster |
| `20261204000000_group_rules_and_leads` | `ungated_rpc`, `old_signature` (the pre-rules `request_to_join_group`/`create_group`/`update_group` overloads), `lead_not_active` | a group write via PostgREST, a stale overload, or a lead without an active membership |
| `20261205000000_group_events` | `ungated_rpc`, `over_capacity` (more `going` than places), `client_grant` (a client role may SELECT an event table) | a write via PostgREST, a broken waitlist, a readable table |
| `20261206000000_group_chat` | `ungated_rpc`, `deleted_with_text` (a deleted message keeps its body), `client_grant` (on the three chat tables) | a write via PostgREST, an erasure that kept text, a readable table |

Every new migration header carries its own detection query.

### §4.6 Hosted project state (owner actions only)

- The repo is linked to the hosted production project (`supabase/.temp/project-ref`, gitignored). Hosted has every migration up to `20261112000000`; **`20261113000000_phase6_gateway_cutover`, `20261118000000_payout_profiles_and_tax`, `20261119000000_payout_dispatch_intasend` `20261120000000_consent_signup_and_kyc_freeze_waiver` and the groups migrations `20261203000000`..`20261206000000` are local only** and go out in one window (step 4; each needs the earlier ones). Until `20261113000000` is pushed, hosted still exposes the PostgREST write RPCs. The gateway in this tree calls their RPC signatures: against a database without them the redemption, payout, join and group routes answer 500, and self-service signups create no member.
- Hosted has 0 admins, and the three gateway roles have no password (cannot log in). No `practice_groups` rule exists (same as locally). The hosted Edge Functions list is empty; unset any leftover function secrets.
- Rollout order:
  1. set the three role passwords (`ALTER ROLE … PASSWORD`, SQL editor, secret manager; never in chat);
  2. create the first admin `member_role` row by hand for one existing active member, then a second admin through `POST /v1/members/:id/admin-role` (maker-checker needs two);
  3. deploy the gateway, the worker and a live frontend built with `VITE_API_URL` and `VITE_SUPABASE_URL`;
  4. only then push `20261113000000` and, in the same window, `20261118000000`, `20261119000000`, `20261120000000` and `20261203000000`..`20261206000000` (dry-run, then `--yes`) and run their detection queries read-only; pushing `20261113000000` earlier gives a frontend without `VITE_API_URL` 42501 on every write;
  4a. payouts start paused: an admin sets `payout_controls` limits and unpauses it (`PUT /v1/rules/payout_controls`); `payout_tax` stays 0/0 until the tax adviser confirms the rate;
  4b. IntaSend (optional): live key on the worker, challenge on the gateway, `PAYOUT_DISPATCH=intasend` on both, dashboard webhook → `<gateway>/v1/webhooks/intasend`, wallet funded;
  5. switch the hosted Data API off (Dashboard → API settings): `authenticated` keeps table SELECT for the gateway, so the toggle is what closes PostgREST reads;
  6. point the Frappe Webhook Request URLs at `<gateway>/v1/webhooks/erpnext/{opportunity,contact}`;
  7. groups need no step beyond their migrations (event e-mails need the worker's e-mail transport): admins create, edit and archive (never delete) them on `/groups`. The legacy `practice_groups` rule key is still accepted by `update_rule_config`; nothing reads it.
- `CHECK redemption_request_not_self_decided` is `NOT VALID` on existing rows.
- Read-only hosted checks: `bunx supabase migration list --remote` and `bunx supabase db query --remote --read-only -f <file> -o json`. Results may hold real members' PII: select counts and flags, never rows.

## §5 DATABASE

### §5.1 Migrations are the schema of record

- `supabase/migrations/YYYYMMDDNNNNNN_verb_noun.sql`; execution order = lexicographic. A migration may reference earlier ones' objects. Only files ending in `.sql` that match the pattern run (`*.sql.bak` is silently ignored).
- The CLI ledger `supabase_migrations.schema_migrations` tracks **versions by filename, not content**. Editing a migration the local DB already recorded does not re-apply it: re-apply by hand (`docker exec -i supabase_db_network-tree-mvp psql -U postgres -d postgres -v ON_ERROR_STOP=1 < supabase/migrations/<file>.sql`) and finish with `bunx supabase db reset`. Never edit a migration that is pushed or may be pushed; write a new one.
- **Every migration is idempotent** (`ADD COLUMN IF NOT EXISTS`, `DROP … IF EXISTS`, `CREATE OR REPLACE FUNCTION`, guarded `DO $$` blocks) and applies twice without error.
- A view whose column set changes needs drop-then-create (`CREATE OR REPLACE VIEW` cannot drop columns). Appending columns at the end works with `CREATE OR REPLACE`.
- After any drop-then-create of `my_rewards`, re-emit `REVOKE ALL … FROM PUBLIC, anon, authenticated; GRANT SELECT … TO authenticated` (a recreate silently restored `ALL` to anon once).
- A changed function signature (e.g. a new optional param) needs `DROP FUNCTION IF EXISTS <old signature>` first; otherwise both overloads linger.
- Migrations that change the client-visible API end with `NOTIFY pgrst, 'reload schema';`.
- **Supabase default privileges grant ALL on every new `public` table and EXECUTE on every new function to `anon`, `authenticated`, `service_role`.** Every migration therefore runs `REVOKE ALL … FROM PUBLIC, anon, authenticated, service_role` on each new table, sequence, partition and function before granting narrowly, including objects created at runtime (audit partitions: `gateway_audit_lock_partition`).
- `ALTER ROLE … NOSUPERUSER/NOBYPASSRLS` fails under the migration runner on PG17: assert role attributes in a `DO` block instead.

### §5.2 RLS pattern (fail closed)

Every table: `ENABLE ROW LEVEL SECURITY`, revoke everything, then explicit narrow `GRANT` + `CREATE POLICY … TO authenticated USING (...)`. Helpers (SECURITY DEFINER, `SET search_path = public, pg_temp` mandatory on every definer function):

- `is_admin()`: active member with a live `member_role` admin row. Used by RPCs and policies.
- `current_member_id()`: `auth.uid()` → `member.id` via `auth_id`. `active_caller_member_id()` (not definer): the same, only for `active` members.
- Rules are read through `get_active_rules()` / `active_currency()`; client roles have no grant on `rule_config`.

Admins manage all rows; members select their own (plus catalogue reads where applicable); writes go through definer RPCs.

### §5.2a Login roles and grants (current state)

| Role | Attributes | Memberships | Direct privileges | Used by |
|---|---|---|---|---|
| `api_authenticator` | LOGIN NOINHERIT; no SUPERUSER/BYPASSRLS/CREATEROLE/CREATEDB/REPLICATION; `statement_timeout=10s` | `authenticated`, `anon` (SET ROLE only; NOINHERIT inherits nothing) | `USAGE` on `public`; `EXECUTE gateway_record_audit(...)`. No table privileges. | gateway API pool (`withUser`, `withAnon`) |
| `webhook_ingest` | same | none | `USAGE` on `public`; `EXECUTE ingest_erpnext_opportunity(jsonb,text)`, `ingest_erpnext_contact(jsonb)`, `payout_webhook_nudge(text)`. No table privileges. | gateway webhook pool (`withIngest`) |
| `crm_worker` | same | none | `USAGE` on `public`; `EXECUTE` on `sync_member_crm_metadata(uuid,text,text)`, `outbox_claim(int,int,text[])`, `outbox_complete(bigint,uuid)`, `outbox_fail(bigint,uuid,text,int,bool,bool)`, `crm_member_context(uuid)`, `crm_tracker_context(uuid)`, `crm_record_opportunity(uuid,text)`, `crm_state_get(text)`, `crm_state_set(text,text)`, `ingest_erpnext_opportunity(jsonb,text)`, `invitation_email_context(uuid)`, `payout_destination_email_context(uuid)`, `payout_dispatch_context(uuid)`, `payout_attempt_begin(uuid,text)`, `payout_attempt_send_result(uuid,text,text,text,text,text)`, `payout_attempt_record_status(uuid,text,text,text,text,text,text,text,numeric)`, `payout_enqueue_checks(int)`, `group_event_email_context(uuid,uuid,text)`. No table privileges. | outbox worker |

Invariants (`assertRolePosture()` at boot of gateway and worker, and `db-context.test.ts`):
- None of the three roles is SUPERUSER, BYPASSRLS, REPLICATION, CREATEROLE, CREATEDB or INHERIT.
- Without request context, `api_authenticator` reading any ledger table or calling `is_admin()` fails with 42501. A grant that breaks this is a P0.
- Migrations never set passwords (§4.4).

Function EXECUTE grants (public schema, non-trigger; `G` = starts with `PERFORM public.require_gateway_request()`, `g` = checks `app.gateway_request` inline):

| Executable by | Functions |
|---|---|
| `authenticated`, `service_role`, gated `G` (client mutation RPCs) | `activate_member`, `cancel_group_event`, `confirm_value_event`, `create_group`, `create_group_event`, `create_invitation`, `decide_group_membership`, `decide_sanction`, `delete_group_message`, `dispatch_payout(uuid,text)`, `edit_group_message`, `flag_member`, `grant_admin`, `invite_to_group`, `leave_group`, `moderate_group_message`, `post_group_message`, `publish_group_event`, `process_redemption_request(uuid,text,text,text)`, `reactivate_member(uuid,text,boolean)`, `record_skill_vouch`, `report_group_message`, `request_redemption(numeric,text)`, `request_to_join_group(uuid,int)`, `resolve_payout_attempt(uuid,text,text,text)`, `revoke_admin`, `revoke_member`, `rsvp_group_event`, `set_group_event_attendance`, `set_group_lead`, `set_payout_destination(text,text,text,text,text)`, `set_payout_profile(text,text)`, `suspend_member`, `update_group`, `update_group_event`, `update_rule_config`, `verify_payout_profile(uuid,text,text)` |
| `authenticated` only, not definer (pure) | `payout_destination_hint(text,text,text,text)`, `payout_freeze_ends_at(timestamptz,int,text,timestamptz)` |
| `anon`, `authenticated`, `service_role`, gated `G` (join helpers, the K4 allowlist) | `redeem_invitation(text,text,jsonb)`, `validate_invitation_token(text)` |
| `authenticated` only, gated `g` | `submit_opportunity(text,text,numeric,text,text,uuid[])`, `queue_invitation_email(uuid,text,text)`, `gateway_idempotency_begin(text,text,text)`, `gateway_idempotency_finish(text,text,int,jsonb)` |
| `authenticated`, `service_role`, not gated (reads and RLS helpers) | `get_network`, `get_dashboard_summary`, `get_value_event_detail`, `get_skill_vouches`, `get_group_roster`, `get_group_events`, `get_group_event_rsvps`, `get_group_messages`, `get_group_message_reports`, `group_member_count`, `get_active_rules`, `open_sanctions`, `active_currency`, `current_member_id`, `active_caller_member_id`, `caller_is_admin`, `is_admin` |
| owner only (EXECUTE revoked from `PUBLIC, anon, authenticated, service_role`) | `require_gateway_request` (not definer; callable inside the definer RPCs), `create_reward_shares_for_event` (only caller: `confirm_value_event`), `outbox_enqueue`, `outbox_expire`, `gateway_idempotency_purge`, `gateway_audit_maintain`, `gateway_audit_ensure_partitions`, `gateway_audit_lock_partition`, `reward_override_ids`, `reward_payable_at`, `vouch_for_skill`, `normalize_ke_phone`, `payout_tax_record_purge`, `payout_name_check`, `payout_settle_paid`, `consent_policy_version`, `consent_payload_error`, `consent_profile_metadata`, `record_member_consent`, `group_input_error`, `group_is_lead`, `group_is_full`, `group_require_manager`, `group_require_poster`, `group_event_input_error`, `group_event_fill_waitlist`, `group_event_enqueue`, `group_event_enqueue_reminders`, `group_message_body`, `group_message_json`, `group_message_purge`, and every trigger function |

Table privileges:
- `anon`: no privilege on any table, view or sequence in `public`.
- `authenticated`: **SELECT only** (under RLS) on `backing`, `gateway_audit_log` (admin policy), `group`, `group_membership`, `identity_signal`, `invitation`, `joining_edge`, `member`, `member_consent` (own + admin), `member_payout_profile` (own + admin), `member_role`, `opportunity_tracker`, `payout_attempt` (admin policy only), `payout_destination` (own + admin), `payout_tax_record` (admin policy only), `redemption_request`, `reward_share`, `sanction`, `skill_vouch`, `status_history`, `value_event`, `value_event_approval`, the view `my_rewards`; and column-level SELECT on `outbox_job` for every column **except `sealed_secret`** (admin policy). No INSERT/UPDATE/DELETE, TRUNCATE, REFERENCES, TRIGGER, MAINTAIN or sequence privilege anywhere. On hosted, `authenticated` table SELECT is why the Data API toggle must close PostgREST (§4.6).
- No grants at all (RLS on): `crm_sync_state`, `gateway_idempotency_key`, `group_event`, `group_event_rsvp`, `group_message`, `group_message_report`, `group_moderation_log` (read through the definer reads), `reward_share_status_log`, `rule_config` (except `service_role`), every `gateway_audit_log_*` partition.
- `service_role` keeps the Supabase default table grants; the gateway never uses it. Since `reward_share` triggers allow INSERT/UPDATE by the table owner only, `service_role` cannot write shares.

**K4 rule:** no non-trigger SECURITY DEFINER function in `public` is executable by `anon` except `redeem_invitation` and `validate_invitation_token`. Adding to the allowlist needs the owner's written reason. Check after every migration (§5.6).

### §5.3 RPC pattern and invariants

- Every client-visible mutation is a `SECURITY DEFINER` PL/pgSQL RPC that re-derives authorization from `auth.uid()` / `current_member_id()` / `is_admin()`. The client is untrusted.
- **Gateway-only:** every client mutation RPC starts with `PERFORM public.require_gateway_request();` (42501 "This action is available through the Network Tree API only." unless `app.gateway_request = 'on'`, which only `withUser()`/`withAnon()` set) or the equivalent inline marker check. A new client RPC must do the same, join `GATED` in `server/test/phase6-cutover.test.ts` and the migration's detection query. A PostgREST `/rpc` call then gets 403/42501.
- Trigger bypass (`ALTER TABLE … DISABLE TRIGGER`) is a superuser maintenance operation only, never reachable from or wired around in an RPC (a past P0).
- Advisory-lock keys are namespaced strings hashed with `hashtextextended(…, 0)`; reuse a namespace only for the same resource.

**Ledger triggers:**
- `enforce_append_only()` bars UPDATE/DELETE on `value_event`, `reward_share`, `backing`, `joining_edge`, `identity_signal`, `sanction`, `skill_vouch`, `value_event_approval`. It **allows UPDATE whenever `app.ledger_internal_write = 'on'`** in the transaction (set by ledger RPCs via `set_config(…, true)`, and it stays on for the rest of the transaction). It is safe only on tables whose UPDATE no client-reachable role holds.
- `enforce_immutable()` raises 23001 on UPDATE/DELETE unconditionally (and on TRUNCATE as a statement trigger). Used for anything that must never change: `status_history`, `gateway_audit_log` (cloned to every partition, each partition with its own TRUNCATE guard), `reward_share_status_log`.
- `enforce_redemption_lifecycle()`: `redemption_request` financial and snapshot columns immutable (amounts, `destination_*`, `gross_amount`, `tax_*`, `net_amount`); `approved_by`/`approved_at` and `payment_reference` write-once; one-way status graph `pending → processing | rejected`, `processing → paid | rejected`; terminal states immutable; no DELETE. CHECKs: `redemption_request_snapshot_complete`, `_not_self_approved`, `_approval_pair`, `_paid_complete`, `_payment_reference_format` (`^[A-Z0-9][A-Z0-9/-]{5,39}$`, unique).
- `payout_tax_record_guard()`: UPDATE → 23001 always; DELETE → 23001 unless `paid_at` is older than 7 years (only `payout_tax_record_purge()`, monthly cron, deletes); TRUNCATE → `enforce_immutable`.
- `payout_profile_reset_on_change()`: any change of `legal_name` or `kra_pin`, by any role, sets `kyc_status = 'pending'` and clears the decision columns.
- `opportunity_tracker_freeze_attribution()` (`trg_freeze_opportunity_tracker_attribution`): UPDATE of `member_id` or `referred_by_contact_ids` → 23001 for every role, owner included. Status, notes and `erpnext_lead_id` stay updatable. A data fix of a submitter or co-referrer list changes who gets paid: the owner decides.
- `member` has no append-only trigger; it is guarded by `prevent_tampering_member_standing` (immutable `auth_id`) and by grants (§9.1).

**Concurrency locks (never remove):**
- `request_redemption` takes `pg_advisory_xact_lock(hashtextextended('redemption:' || member_id, 0))` **before** reading the balance.
- `confirm_value_event` re-reads the event `FOR UPDATE` after the authorization read.
- `redeem_invitation` reads the invitation `FOR UPDATE`.
- `sync_member_crm_metadata` takes `pg_advisory_xact_lock(hashtextextended('crm-provision:' || member_id, 0))` + `member … FOR UPDATE`. The worker's `provisionMember()` takes the same key with `pg_try_advisory_xact_lock` in one transaction spanning the Frappe calls and the sync call (`SET LOCAL idle_in_transaction_session_timeout = '120s'`); busy → `LockBusyError` → retried in 5 s without charging an attempt.
- `outbox_claim` uses `FOR UPDATE SKIP LOCKED`; `crm_record_opportunity` and `ingest_erpnext_opportunity` lock the tracker row `FOR UPDATE`.
- `process_redemption_request` reads the request `FOR UPDATE`; an approval (`→ processing`) also takes `pg_advisory_xact_lock(hashtextextended('payout-global-day', 0))` before summing the day's approvals.
- `set_payout_destination` takes the member's `redemption:` lock (the same key as `request_redemption`), so a request never races a destination change.
- The share mint reads the event `FOR UPDATE` and the listed members and recipients `FOR SHARE`.
- `dispatch_payout` reads the request `FOR UPDATE`; `resolve_payout_attempt`, `payout_attempt_begin` and `payout_attempt_record_status` read the attempt, then its request, `FOR UPDATE` (always in that order). Unique partial index `payout_attempt_one_live (request_id) WHERE status <> 'failed'` is the last line against a second send.

**Sign-off (`confirm_value_event`, §9.4):** a filled `approver_N_id` slot is a **designation** (who may sign), never a signature. A signature is a `value_event_approval` row whose `approver_id` holds the matching slot. The event confirms, and mints in the same transaction, only when two such rows exist. Rejected events → 23001; an admin cannot take a slot designated to someone else (42501); concurrent slot race → 40001. CHECK `value_event_signoff_consistency` ties confirmed events to filled slots. Inbound payloads never set approver slots (§15).

**Share minting (`create_reward_shares_for_event(uuid)`, owner-only):**
- raises 23001 unless the event is `confirmed` (defence in depth); unknown event → P0002; returns 0 if any share already exists (minted once).
- Standard events: the topological chain, L1 = round(amount × level_1, 4), L2 = min(round(amount × level_2, 4), amount − L1) (rule `reward_percentages`, fallback 0.70/0.30).
- Events with a non-empty `metadata.l1_attribution_override`: the co-referrer split (§12), with four holds (22023, nothing minted, the final signature and its approval row roll back, the event stays `pending_confirmation`, the first signature is kept): actor listed; a listed member not active or unknown; the actor backs a listed member; malformed list.
- `reward_override_ids(jsonb) → uuid[]` (IMMUTABLE, owner-only): NULL when the key is absent, null or empty; dedupes by first occurrence; 22023 on a malformed list.
- A recipient who is not `active` at minting gets the share as `voided` (logged once in `reward_share_status_log`).

**Share trigger `validate_reward_share_rules()` (every INSERT of `reward_share`):**
- the event exists (23503); the recipient is never the event's actor (23514);
- override events: an L1 recipient must be listed, an L2 recipient must back a listed member, L2 needs an L1 row first (23514); standard events: chain alignment and L1 > L2;
- conservation: one share ≤ event amount and Σ existing + NEW ≤ event amount (23514 "Financial Integrity Violation: …");
- uniqueness `reward_share_unique_event_level_recipient UNIQUE (value_event_id, level, recipient_id)`;
- only the table owner may INSERT or UPDATE `reward_share` (42501 on INSERT, 23001 on UPDATE for any other role).

**Business-day maturity:**
- Shares are minted `accrued`. `payable_at` = minting time + N business days in the rule's time zone, same local clock time, skipping Saturdays, Sundays and the rule's holidays. Set by the BEFORE INSERT trigger `trg_reward_share_maturity` (never by the caller), immutable afterwards. CHECK: every non-`payable` share has a `payable_at`.
- Rule `reward_maturity` = `{business_days: 1..12 (default 10), time_zone: IANA (default Africa/Nairobi), holidays: ["YYYY-MM-DD", …]}`, validated by `update_rule_config` (22023). Add no cash clock.
- Status `payable` (with `payable_at` NULL) exists only on legacy rows and owner fixtures (append-only: no back-fill).
- Transitions (`trg_reward_share_transition`, owner only, `status` column only): `accrued`/`reinstated` → `voided` while unmatured; `voided` → `reinstated`. Everything else → 23001 (a matured or legacy `payable` share cannot be voided; accrued → payable is not a transition). `reinstated` is never inserted (23514). Each void and reinstatement writes one immutable `reward_share_status_log` row (`from_status`, `to_status`, `cause`, `changed_by`).
- Standing: a share voided at minting adds nothing; a void subtracts its amount (floored at 0); a reinstatement adds it back. `get_dashboard_summary`'s global confirmed standing excludes voided shares.

**Member lifecycle:**
- `activate_member`: pending → active only.
- `suspend_member(id, reason)` / `revoke_member(id, reason)`: void the member's **unmatured** `accrued`/`reinstated` shares; matured shares stay (earned). Results carry `voided_shares`, `voided_amount`. Maker-checker: the admin who raised the member's open sanction cannot suspend (23001). `revoke_member` refuses self and a live admin.
- `reactivate_member(id, note, reinstate_shares DEFAULT false)`: the suspending admin cannot reactivate (23001). `true` reinstates only the shares voided since the latest suspension; NULL → 22023. Result carries `reinstated_shares`, `reinstated_amount`. A reinstated share keeps its original `payable_at`.
- `backing` edges are **not** ended on suspension (the table has no `active_to`); shares minted to a suspended member are voided instead.

**Invitations:** single-use, 72 h, hashed token bound to the invitee email. `redeem_invitation` never changes credentials of an existing `auth.users` row: for an existing email the caller must be signed in as that account (else 42501) and `p_password` is ignored; a new email needs `p_password` ≥ 12 chars. `p_profile` is the consent payload (below), required for both.

**Consent (`20261120000000`):** `member_consent`: one immutable row per policy (`enforce_immutable`; SELECT own + admin; no client writes). Policies `terms`, `privacy`, `reward_rules`, `acceptable_use`, `age_18`, `invitation_notice` (invitation only), optional `marketing_email` (`accepted` true/false); `version` = `consent_policy_version()` = `POLICY_VERSION` in `frontend/src/lib/policies.ts` (bump both when a text changes); `source` `signup`|`invitation`. Payload `{policy_version, full_name 2..140, phone?, organisation? ≤ 140, accepted:{required policies: true}, marketing_email?}`, checked by `consent_payload_error` (22023 end-user messages). Signup: GoTrue `signUp` with `raw_user_meta_data.signup` = payload; trigger `create_member_on_email_confirmation` creates a **pending** member plus the rows only for a valid payload, else no member (fail closed); an admin activates.

**Invitation e-mail outbox:** the raw token exists only in the inviter's 201 response, the e-mail, and, while the job is `pending`/`running`, `outbox_job.sealed_secret` (base64 RSA-OAEP-SHA256 ciphertext under the worker's public key). Trigger `outbox_wipe_sealed_secret` nulls it on `done`/`dead`; CHECK `outbox_job_sealed_only_while_open` and `outbox_job_sealed_len` (16..2048). `outbox_job.expires_at` = the invitation's expiry: `outbox_claim` never claims an expired job and dead-letters it; `outbox_expire()` (cron) handles the rest. Kind `email.invitation`, dedupe `invitation:<id>`, payload `{invitation_id}`. `queue_invitation_email(invitation, token_hash, sealed)`: caller owns the pending invitation and proves the token (sha256 = `invitation.token_hash`), otherwise one uniform P0002; redeemed/expired → 22023 "This invitation is no longer pending"; returns `queued` or `already_queued`.

**CRM link (`sync_member_crm_metadata(member, party, contact)`):** writes `member.metadata.erpnext_party_id` (Frappe Lead name), `erpnext_party_type='Lead'`, `erpnext_contact_id`, `crm_provisioned_at`, and appends `identity_signal('erpnext_contact_mapped', source 'gateway')`. Write-once (same → `{"status":"unchanged"}`, different → 23001); one contact per member (23505, unique partial index `member_erpnext_contact_id_key`); active members only (22023); names 1..140 printable chars without padding (22023); unknown member P0002. Callers pass only Frappe names the worker created or found by `custom_cygnite_member_id`, never names found by email search (§15).

**Outbox (`outbox_job`):** `kind, dedupe_key, payload, status pending|running|done|dead, attempts, max_attempts=8, run_after, lease_id, locked_until, last_error≤500, expires_at, sealed_secret`. One PENDING job per `dedupe_key` (partial unique index). `outbox_claim(limit, lease_sec, kinds)` increments `attempts` and issues a fresh `lease_id`; an expired lease is re-claimable, and on the final attempt it goes `dead`. `outbox_complete`/`outbox_fail` act only with the current `lease_id`. `outbox_fail(…, p_permanent, p_count_attempt)`: permanent → `dead`; `p_count_attempt=false` gives the attempt back. Kinds: `crm.create_opportunity` (dedupe `opportunity:<tracker id>`), `crm.push_standing` (dedupe `standing:<member id>`), `email.invitation`, `email.payout_destination_changed` (dedupe `payout-destination:<member id>:<version>`, payload `{member_id, version}`), `payout.dispatch` / `payout.check` (dedupe `payout-dispatch:<attempt>` / `payout-check:<attempt>`, payload `{attempt_id}`), `email.group_event` (one job per recipient, dedupe `group-event:<event>:<kind>:<member>`, payload `{event_id, member_id, kind}`).

**Opportunity intake (`submit_opportunity`):** active caller only (42501), gateway transactions only; type A/B/D/E, title 3..200, value 0 < v ≤ 1e12, currency `^[A-Z0-9]{3,10}$`, notes ≤ 2000, co-referrers ≤ 10 distinct existing members, not the caller (all 22023). Inserts the tracker row (status `Submitted`) and enqueues `crm.create_opportunity` in one transaction. Never touches the ledger.

**ERPNext ingest (`ingest_erpnext_opportunity(doc, source webhook|reconcile)`, `webhook_ingest` + `crm_worker`):** the only path into `value_event`.
- Reads only `name`, `status`, `contact_person`, `opportunity_amount`, `currency`, `modified`, `custom_cygnite_tracker_id`; approver, identity and attribution keys in the payload are never read.
- The tracker row moves only if `custom_cygnite_tracker_id` matches a row whose `erpnext_lead_id` is NULL or equals this Opportunity. Status map: Open → In Review, Replied/Quotation → Negotiating, Converted → Converted (terminal), Lost/Closed → Lost.
- `Converted`: existing deal → `duplicate`; actor by exact `member.metadata->>'erpnext_contact_id' = contact_person` (else `unmapped`); member active (else `member_inactive`); amount 0 < a ≤ 1e12 rounded to 4 dp and currency (payload or `active_currency()`), else 22023; `INSERT … ON CONFLICT` on `value_event_erpnext_deal_id_key` DO NOTHING (concurrent deliveries → one row). Approver slots stay NULL. Metadata records `ingest_source`.
- Attribution capture (tracker read `FOR UPDATE`): no tracker → `attribution_source:"none"`; tracker owner ≠ actor → `"none"` + `attribution_note:"tracker_owner_mismatch"`; otherwise `attribution_source:"tracker"` and, for a non-empty list, `l1_attribution_override` = the tracker's ids deduplicated in submission order plus an advisory `l1_attribution_check:{status: ok|hold, unknown_ids, inactive_ids, includes_actor}`. Attribution problems never fail the ingest; the mint re-derives every hold at confirm time. The RPC result carries `attribution` (the webhook route drops it).
- `ingest_erpnext_contact(doc)`: exact contact match on an active member → enqueue `crm.push_standing`, else `ignored`.
- `crm_record_opportunity(tracker, name)` writes the Frappe Opportunity name into `opportunity_tracker.erpnext_lead_id` (the column holds the Opportunity name). Write-once: same → `unchanged`, different → 23001.

**Payout profile and destination (`20261118000000`):**
- `set_payout_profile(legal_name, kra_pin)`: active caller; name trimmed, inner spaces collapsed, 2..140; PIN uppercased, `^[AP][0-9]{9}[A-Z]$` (22023 with an end-user message). Result `saved`/`unchanged`; a change resets KYC to `pending` (trigger).
- `set_payout_destination(method, phone, bank_name, account_number, account_name)`: one row per member. M-Pesa phones go through `normalize_ke_phone` (`07…`/`01…`/`7…`/`+254…`/`254…` → `2547XXXXXXXX`/`2541XXXXXXXX`, else 22023); bank: name 2..100, account `^[0-9A-Z]{4,34}$` after stripping spaces/dashes, holder 2..140. Every real change bumps `version`, sets `changed_at` (the freeze clock, first save included) and enqueues `email.payout_destination_changed`; the same values again → `unchanged`, no job. Result: `status`, `method`, `destination_hint`, `version`, `changed_at`, `payouts_available_at`, `open_requests_affected` (open requests made against an older version, which can then only be rejected).
- `verify_payout_profile(member, decision, note)`: admin only; never the own profile (42501 → 409 `maker_checker`; CHECK `payout_profile_not_self_verified`); `verified` only from `pending`, `rejected` from `pending` or `verified` (a withdrawal); a repeat → 23001; unknown → P0002; note ≤ 1000.
- Freeze waiver: `payout_freeze_ends_at(changed_at, hours, kyc_status, kyc_decided_at)` (IMMUTABLE) = `changed_at + hours`, capped at the KYC decision when the profile is `verified` and was decided at or after `changed_at`; a change after verification waits the full freeze (takeover protection). Every freeze check and `payouts_available_at` use it; reward maturity is unaffected.
- Both tables are erasable by the owner (no ledger row references them); legacy `redemption_request.metadata` payout details from before this migration are immutable (owner maintenance step).

**Payout requests (`request_redemption(request_amount, currency_code)`):** active caller; under the `redemption:` lock, in order: rules `payout_controls` + `payout_tax` exist, not paused, a payout profile exists (any KYC state: a request may wait for verification), a destination exists and its freeze (`destination_freeze_hours`, default 72) is over, the minimum, the §5.4 balance, the currency, `gross = points × conversion_rate` is a **whole** amount (D4), `gross ≤ max_per_payout`, the member's non-rejected requests of the East Africa day + gross ≤ `max_per_member_day`. Every refusal is 22023 with an end-user message. It stores `metadata = '{}'` (no payout personal data), `destination_method`/`destination_hint`/`destination_version` and the money snapshot `gross_amount`, `tax_rate`, `tax_withheld = ceil(gross × rate)` when gross > `threshold` (else 0; never under-withheld), `net_amount = gross − tax`. The company pays transfer fees.

**Payout decisions (`process_redemption_request(id, status, reason, payment_reference)`):** admin only (42501); **an admin never decides their own request** (42501 "Another administrator must decide your own redemption request", checked before the state check), backed by CHECKs `redemption_request_not_self_decided` and `_not_self_approved` (23514). `pending → paid`, `processing → processing` and anything after `paid`/`rejected` → 23001; unknown → P0002; status outside processing/paid/rejected → 22023. `rejected` (from pending or processing, reason optional) always works, also while paused, and refunds by dropping out of the §5.4 deduction. Approval (`→ processing`) and `paid` re-check (22023 each): not a legacy row (`gross_amount` NULL → "predates payout profiles", reject only), not paused, KYC `verified`, the destination version unchanged since the request, the freeze over; the approval then checks the global East Africa day cap (Σ gross of today's approvals + this ≤ `max_global_day`, under the `payout-global-day` lock) and writes `approved_by`/`approved_at`. `paid` needs `payment_reference` (uppercased, `^[A-Z0-9][A-Z0-9/-]{5,39}$`, unique → 23505) and inserts the immutable `payout_tax_record` (legal name, KRA PIN, gross/tax/net, method, hint, reference, approver, payer, `paid_at`). The approver and the payer may be the same admin; neither may be the requester.

**Payout rules (validated by `update_rule_config`, 22023):** `payout_controls = {paused: bool, max_per_payout, max_per_member_day, max_global_day: whole 1..1e9 with per_payout ≤ member_day ≤ global_day, destination_freeze_hours: 24..168}`; `payout_tax = {withholding_rate: 0..0.3, ≤ 4 dp; threshold: whole ≥ 0}`. `get_active_rules()` returns both.

**Groups (`20261203000000`..`20261206000000`):** practice areas; joining, posting and events never touch reward points (§9.2). A **manager** is an admin or an active **lead** of the group (CHECK: a lead row is active; `trg_group_membership_reset_role` sets `member` on any other status).
- `group`: unique `name`, `description` ≤ 500, `admin_only`, `min_standing_score`, `archived_at`, `join_policy` open|request(default)|invite, `capacity` NULL or 1..10000, `visibility` listed|unlisted, `posting_policy` members|leads, `conduct_text` ≤ 4000, `conduct_version` (bumped by every text change). `group_membership`: `pending|invited|active|rejected|left|removed` (one row per member and group), `role`, `conduct_version_accepted`, `invited_by`, `decided_*`.
- `create_group` / `update_group(…, archived)`: admin (42501), whole value, `group_input_error` (22023); duplicate name 23505. Edits remove no one; archived → no requests, approvals, invitations, events or posts (22023). `group_member_count(id)` counts active rows past RLS.
- `request_to_join_group(id, conduct_version)`: active caller, net-positive standing (42501); conduct text → the current version required (22023), and an active/pending caller only records it. Then archived (22023), admin-only and minimum standing (42501); an `invited` row → active (full → 22023); invite-only → 22023; open, not full, not `removed` → active; else pending. Capacity checks hold the `group-capacity:<id>` advisory lock.
- `decide_group_membership(id, approve|reject|remove, reason ≤ 1000)`: approve/reject by a manager, remove by admins (42501); **nobody decides their own membership** (42501 → 409 `maker_checker`); state 23001; archived or full → 22023. `invite_to_group(id, email)`: manager; exactly one active member with that e-mail, not self, not pending, `removed` only by admins (22023); active/invited → `already_*`; the invitation is the approval (`decided_by` = inviter); accept via join, decline via `leave_group`. `set_group_lead`: admin, never own (42501 → 409), active rows (23001). `leave_group`: pending/invited/active → `left`, else P0002.
- `get_group_roster(id)` (not gated): admins and active members (42501): `is_lead`, `can_manage`, `members` (`role`, `is_self`; `membership_id` for managers), and `pending`/`invited` for managers.
- Events (`group_event`, `group_event_rsvp`): `create_group_event` (manager, future start, draft; `group_event_input_error`: title 3..140, description ≤ 2000, end after start within 14 days, in-person location 2..300, online `https://` link ≤ 500, capacity 1..10000), `update_group_event` (not cancelled or started, 23001; re-arms the reminder; promotes the waitlist), `publish_group_event` (draft only; queues `published` to the other active members), `cancel_group_event(reason 3..500)` (unfinished; queues `cancelled` to going/maybe/waitlisted if published), `rsvp_group_event(going|maybe|declined)` (active member, current conduct, published and not started; past capacity → `waitlisted`; leaving `going` promotes the oldest), `set_group_event_attendance` (manager, after the start, existing RSVP else P0002; a record only). `get_group_events` (newest 200; drafts for managers; `meeting_url` only for managers and going/maybe), `get_group_event_rsvps` (`attended` for managers). Cron `group_event_enqueue_reminders()`: one `reminder` per going/maybe member within 24 h of the start. `group_event_email_context` (worker) answers `send`/`skip_reason`; e-mails never carry the meeting link.
- Chat (`group_message`, `group_message_report`, `group_moderation_log`): one channel per group. Posting (`group_require_poster`): active member (42501), not archived, leads-only groups → managers, current conduct (22023); bodies 1..2000 after trim. `edit_group_message` (author; deleted 23001, hidden 22023), `delete_group_message` (author; erases the body), `report_group_message(reason 3..500)` (not own; once per reporter), `moderate_group_message(hide|unhide|pin|unpin|dismiss_reports, reason)` (manager; hide needs a reason 3..500 the author sees and resolves reports; ≤ 3 pins; logged). `get_group_messages(id, before, limit ≤ 100)`: newest first + `pinned`, `can_post`, `can_moderate`; hidden bodies for managers only, `hidden_reason` for managers and the author, `open_reports` for managers. `get_group_message_reports()`: admins. Cron `group_message_purge()`: 12 months.

**Payout dispatch, stage 2 (`20261119000000`, IntaSend M-Pesa B2C + PesaLink):**
- `payout_attempt` (admin SELECT policy only; no client writes): one row per send of a `processing` request, snapshotting channel (`MPESA-B2C`/`PESALINK`), bank code, net amount, currency, destination version + hint, verified legal name + KRA PIN; `idempotency_key = nt-<request>-<attempt_no>` (unique; sent to IntaSend as the transaction key and batch reference). Rows are never deleted; snapshot columns immutable; provider and settlement columns write-once (trigger `payout_attempt_guard`, 23001).
- Lifecycle: `queued → sending | failed`; `sending → sent | failed | unknown`; `sent → sent | succeeded | failed | unknown`; `unknown → succeeded | failed` (admin resolution only); `failed` final. At most one non-`failed` attempt per request.
- `dispatch_payout(request, bank_code)`: admin; own request → 42501 (→ 409 `maker_checker`); then, each 22023 with an end-user message: request `processing`, no live attempt, not legacy, not paused, KYC verified, destination version unchanged and freeze over, KES only; M-Pesa: no bank code, net ≥ 10; bank: bank code `^[0-9]{1,10}$`, account digits only ≤ 24, net 100..999999. Inserts a `queued` attempt and enqueues `payout.dispatch`.
- `payout_attempt_begin(attempt, validated_name)` (worker, before the send, own transaction): re-checks request status, pause, KYC snapshot and destination version; `payout_name_check(legal, provider)` (IMMUTABLE: ≥ 2 provider tokens of ≥ 2 letters, ≥ 2 shared and at most one missing → `match`; < 2 tokens → `unverified`; else `mismatch`); a refusal or `mismatch` → `failed` "not sent: …", else `sending`.
- Classification (`payout_attempt_record_status`): transaction TS100 → `succeeded`; TF103/TF106/TC108 or batch BE111/BF102 → `failed`; TF105 → `unknown`; else stays `sent`. A `succeeded` attempt with `name_check = match` settles at once (`payout_settle_paid`: request → `paid`, `payment_reference = 'IS-' || transaction_id`, `payout_tax_record`, payer = the dispatcher); otherwise it stays unsettled for an admin.
- `resolve_payout_attempt(attempt, outcome, payment_reference, note 10..1000)`: admin, never the requester (42501 → 409). `failed`: only from `queued`/`unknown`, no reference; the request stays `processing` (send again or reject). `paid`: only from `unknown` or an unsettled `succeeded` attempt of a `processing` request; reference defaults to `IS-<transaction id>` (uppercased, the stage 1 format); settles as above with payer = the resolver.
- Trigger `redemption_request_attempt_guard`: → `rejected` refused while an attempt is open or succeeded; → `paid` refused while one is open, and with a succeeded attempt only with that attempt's reference (manual "mark paid" stays for never-sent requests).
- `payout_webhook_nudge(tracking_id)` (`webhook_ingest`): enqueues `payout.check` for a `sent` attempt with that tracking id, else `ignored`; it never changes an attempt. `payout_enqueue_checks(min_age_sec 10..86400)` (worker poll) enqueues checks for up to 200 `sent` attempts.

**Idempotency-Key store (`gateway_idempotency_key`):** PK `(auth_id, scope, key)`; `key ~ '^[!-~]{8,255}$'`; `request_hash` = sha256 hex of the canonical JSON body. `gateway_idempotency_begin(scope, key, hash)` uses `auth.uid()` and `INSERT … ON CONFLICT DO NOTHING`: new → `{state:"new"}`; other hash → `{state:"mismatch"}`; finished → `{state:"replay", status_code, response}`; unfinished or vanished → 40001 (never a second execution). A concurrent transaction with the same key blocks on the PK until the first commits (→ replay) or aborts (→ new). `gateway_idempotency_finish` stores only 2xx (else 22023) on the caller's open row (else P0002). Begin, money write and finish share one transaction. `gateway_idempotency_purge(interval ≥ 1 h, default 24 h)` runs hourly.

### §5.4 The balance formula (single source of truth)

```
liquid_standing / "Available Balance" =
  Σ reward_share.amount   WHERE status = 'payable'
                           OR (status IN ('accrued','reinstated') AND payable_at <= now())
− Σ redemption_request.points_deducted WHERE status IN ('pending','processing','paid')

maturing_balance = Σ reward_share.amount WHERE status IN ('accrued','reinstated') AND payable_at > now()
total_accrued    = Σ reward_share.amount WHERE status <> 'voided'
```

It is enforced twice on purpose: in `request_redemption` (the gate, under the advisory lock) and in the view `my_rewards` (the display; per row also `share_status`, `share_payable_at`, `share_available`, and the member-wide `maturing_balance`). Touch one, re-emit both. `liquid_standing` is not clamped; a void cannot lower it (voids touch only unmatured shares). `rejected` redemptions drop out of the deduction.

### §5.5 Seed data and fixtures

`supabase/seed.sql` creates three dev accounts (password `Password123!`; gateway tests get real tokens by GoTrue password grant), the `value_event_approval` table, test fixtures (pending value events, the backed tree admin1 → admin2 → partner) and, in its §6, the dev-only passwords of the three gateway roles.

| Role | auth (JWT sub) | member id | email |
|---|---|---|---|
| Admin 1 (approver_1) | `a1111111-1111-4111-a111-111111111111` | `b1111111-1111-4111-b111-111111111111` | admin1@networktree.io |
| Admin 2 (approver_2) | `a2222222-2222-4222-a222-222222222222` | `b2222222-2222-4222-b222-222222222222` | admin2@networktree.io |
| Partner (actor) | `a3333333-3333-4333-a333-333333333333` | `b3333333-3333-4333-b333-333333333333` | partner@networktree.io |

- A migrations-only database (hosted) has no seed: no dev accounts, and `value_event_approval` exists only if a migration creates it. A migration that depends on that table must create it.
- `supabase/fixtures/rewards_demo.sql`: optional local demo rewards for the partner and `member2@networktree.io` (raises if member2 does not exist). Neither CI nor the seed runs it.

### §5.6 Database test coverage

There are no SQL test suites. Database behaviour is proven by:
1. **`server/test` integration tests** against the real local stack (§6.8): they call the RPCs through the least-privilege roles and through real PostgREST, so grants, RLS, SQLSTATEs and the ledger rules run end to end. Owners per area: §6.8.
2. **Migration-header detection queries** (§4.5).
3. **CI's fresh replay:** every migration applies to an empty stack and the recorded count equals the file count.
4. **Frontend mock-parity tests** (`reward-split.test.ts`, `reward-maturity.test.ts`) replay the SQL's vectors. The SQL stays the authority.

Without direct coverage today, so add a gateway test whenever you touch one: the K4 allowlist, the exhaustive grant matrix (§5.2a), append-only/immutable triggers under `app.ledger_internal_write`, audit partition locking and retention, business-day arithmetic edge cases, `reward_share` transition rules, the attribution freeze trigger.

**K4 check** (after every migration; expected output exactly `redeem_invitation`, `validate_invitation_token`):

```sql
select p.proname from pg_proc p join pg_namespace n on n.oid = p.pronamespace
where n.nspname = 'public' and p.prosecdef and p.prorettype <> 'trigger'::regtype
  and has_function_privilege('anon', p.oid, 'EXECUTE') order by 1;
```

**Ad-hoc SQL checks:** one transaction, `BEGIN; SELECT set_config('app.gateway_request','on',true);` … `ROLLBACK;`. `auth.uid()` reads `request.jwt.claim.sub` before `request.jwt.claims`, so set both when switching callers. A GUC set by an RPC with `is_local=true` persists for the rest of the transaction.

## §6 NODE GATEWAY (`server/`)

The gateway is the only client data path: a live frontend talks to GoTrue (auth) and the gateway, nothing else. Fastify + Drizzle (transactions and `sql` templates only, §6.9) + zod + Redis, on Node 22. A separate worker process drains the outbox (CRM provisioning, opportunity sync, standing write-back, invitation e-mail) and reconciles Converted deals.

### §6.1 Prime rules (violations = rejected code)

1. **Ledger rules stay in SQL.** Handlers call the definer RPCs. No TypeScript copy of the balance formula, the sign-off state machine, share minting or attribution.
2. **Every user query runs inside `withAccess()` → `withUser()`** (`src/plugins/access.ts`, `src/db/context.ts`): one transaction with transaction-local `set_config('role','authenticated',true)`, `request.jwt.claims` (verified payload), `request.jwt.claim.sub` and `app.gateway_request = 'on'`. `withAnon()` (public join routes) does the same with `SET ROLE anon` and the marker. Never use the raw pool for user data; its only uses are `/readyz` (`select 1`) and the audit write. Webhooks use `withIngest()` on the `webhook_ingest` pool (no role switch, no claims).
3. **Never connect as `service_role`, `postgres`, `supabase_admin` or `authenticator`.** `env.ts` refuses them; boot refuses to start unless `assertRolePosture()` passes for every pool.
4. **Authorization lives in the database.** The JWT supplies identity only. Never read `user_metadata.role`, `app_metadata` or any claim for authorization (local tokens carry a user-editable `user_metadata.role`).
5. **Every `/v1` route is registered with `defineRoute()`** (`src/http/route.ts`) and declares `access`; an `onRoute` hook throws at startup otherwise. Public routes must declare a `public` or `webhook` bucket.
6. Build JSON in SQL (`to_jsonb`, `jsonb_agg`) so numerics and timestamps match PostgREST byte for byte. Response zod schemas use `z.looseObject` + `z.guid()`.

### §6.2 Request pipeline (order is a contract)

| # | Hook | Behaviour |
|---|---|---|
| 1 | `onRequest` CORS (`plugins/cors.ts`) | Exact origin allowlist. Allowed preflight → 204 (`GET, POST, PUT, DELETE`; `authorization, content-type, idempotency-key`; max-age 600). Disallowed/absent origin on preflight → 403. Never `Access-Control-Allow-Credentials`. Exposes `Idempotent-Replayed`. |
| 2 | `onRequest` `ip` bucket | 300/min per client IP on every `/v1` request, before auth. |
| 3 | `onRequest` JWT (`plugins/auth.ts`) | Every `/v1` path except `public` routes, **including unknown paths** (401 everywhere, no route enumeration). |
| 4 | `onRequest` buckets | `user` (120/min per auth id) + the route's buckets. |
| 5 | handler | zod-validate params/query/body (400 with `issues[].path`, never values) → `withAccess` (access check in the same transaction) → RPC/SQL → zod-validate the response (drift → 500, logged, value not leaked) → `{ data }`. |
| 6 | error handler (`plugins/errors.ts`) | SQLSTATE map (§6.4); envelope `{ error: { code, message, request_id, retryable?, issues? } }`. |
| 7 | `onSend` | `x-request-id` (server UUID; inbound ignored), `nosniff`, `X-Frame-Options: DENY`, `Referrer-Policy: no-referrer`, `CSP: default-src 'none'; frame-ancestors 'none'`, `COOP: same-origin`, `CORP: same-origin`, `Cache-Control: no-store`, HSTS in production. |
| 8 | `onResponse` audit (`plugins/audit.ts`) | `gateway_record_audit(...)` via `api_authenticator` for non-GET, admin routes, 401/403/429/5xx: route pattern, method, status, IP, error code, duration, verified auth id. Never URL, query string, body or token. Failures are logged, never surfaced. |

### §6.3 Access levels (`plugins/access.ts`)

| Level | Check (in the handler's transaction) | Failure |
|---|---|---|
| `public` | none (no JWT) | — |
| `user` | valid user JWT; the member row may not exist | 401 |
| `active` | `public.active_caller_member_id()` | 403 `forbidden` |
| `admin` | `public.is_admin()` | **404 with the exact body of an unknown route** (`rbac.test.ts` compares field for field) |

### §6.4 SQLSTATE → HTTP (`mapSqlState`)

`42501` → 403 (404 on admin routes) · `22023` → 422 **with the RPC's message** (the only DB text ever passed through; write 22023 messages for end users) · `23514`/`22P02` → 422 generic · `23505` → 409 · `23001` → 409 · `P0002` → 404 · `40001`/`40P01` → 409 `retryable` · `57014` → 503 `retryable` · anything else → 500 `internal` (request id only). Fastify client errors: 400 malformed JSON (no parser text), 413 body > 64 KiB, 415 unsupported content type.

### §6.5 JWT verification (`plugins/auth.ts`)

`jose.jwtVerify` against the remote JWKS (cooldown 30 s, cache 10 min, timeout 5 s): algorithms **`ES256`, `RS256` only**; `iss = JWT_ISSUER`; `aud = JWT_AUDIENCE`; required claims `sub`, `exp`, `iat`, `role`; clock tolerance 5 s; then `role === "authenticated"`, `is_anonymous !== true`, `sub` is a UUID. Header `Bearer <3-part JWS>` (scheme case-insensitive), ≤ 8192 chars; query-string tokens are never read. Every failure → 401 `unauthorized` + `WWW-Authenticate: Bearer error="invalid_token"`, no detail. `test/tokens.test.ts` covers alg none, HS256 confusion, wrong iss/aud/kid/key, expiry, nbf, missing claims, non-UUID sub, non-`authenticated` roles, anonymous sign-in, oversized tokens and the stack's anon/service_role keys.

### §6.6 Rate-limit buckets (`plugins/rate-limit.ts`; Redis fixed windows, key `rl:<bucket>:<window>:<subject>:<slot>`)

| Bucket | Key | Limit | Redis down |
|---|---|---|---|
| `ip` | client IP | 300/min | fail open |
| `user` | auth id (identity, so a refreshed token does not reset it) | 120/min | fail open |
| `invitations` | auth id | 10/min **and** 50/day | fail closed (503) |
| `opportunity` | auth id | 10/min | fail closed |
| `redemption` | auth id | 3/min (counts every attempt, incl. 400s and replays) | fail closed |
| `public` | client IP | 20/min | fail closed |
| `webhook` | client IP | 120/min (before the signature/challenge check; ERPNext and IntaSend) | fail open |
| `group_post` | auth id | 20/min (post, edit, report) | fail open |

429 carries `Retry-After` + `RateLimit-Limit/Remaining/Reset`; `RATE_LIMIT_MODE=monitor` logs instead.

### §6.7 Routes

| Method + path | Access | Buckets | Wraps | Contract |
|---|---|---|---|---|
| `GET /healthz` | — (not `/v1`) | — | — | process liveness |
| `GET /readyz` | — | — | `select 1` on the API pool | 503 when the DB is unreachable |
| `GET /v1/openapi.json` | public | `public` | route registry | OpenAPI 3.1 (zod → JSON Schema 2020-12); `x-access`, `x-rate-limit-buckets` per operation |
| `GET /v1/me` | user | — | own `member`, `is_admin()`, own `identity_signal` / `status_history` | Explicit filter on `current_member_id()` (admin policies would return everyone's rows). `me.test.ts`. |
| `GET /v1/members?limit=1..200&offset=0..100000` | admin | — | `member` (admin policy, `created_at desc, id`), `open_sanctions()` | `rbac.test.ts` |
| `POST /v1/opportunities` | active | `opportunity` | `submit_opportunity(...)` | 202 `{tracker_id, status, crm_sync:"queued", created_at}`. Body = frontend `opportunitySubmissionSchema` (`opportunity_type`, `opportunity_name`, `amount?`, `currency?`, `notes?`, `referred_by_contact_ids?`). The worker creates the CRM record. `opportunities.test.ts`. |
| `GET /v1/opportunities?limit=1..200&offset` | user | — | own `opportunity_tracker` | Own-only for admins too. `erpnext_lead_id` = Frappe Opportunity name once linked. |
| `POST /v1/webhooks/erpnext/opportunity` | public | `webhook` | `ingest_erpnext_opportunity(doc,'webhook')` via `webhook_ingest` | Raw-body scope (`application/json` only, else 415; > 64 KiB 413). Order: secret configured (else 503) → HMAC over raw bytes (401 `invalid_signature`) → JSON (400) → strict schema (400; unknown keys dropped and their names logged) → `sent_at` window (401 `stale_delivery`) → Redis `SET NX wh:replay:<sha256>` 24 h (seen → 200 `{status:"duplicate",replay:true}`; Redis down → fail open) → RPC. 200 `recorded`/`duplicate`/`ignored`; 422 `unmapped_contact` / `member_inactive`. The replay key is released on any failure. `webhooks.test.ts`. |
| `POST /v1/webhooks/erpnext/contact` | public | `webhook` | `ingest_erpnext_contact(doc)` | Same front half. 200 `queued` or `ignored`. |
| `GET /v1/rewards?limit=1..500(200)&offset` | user | — | view `my_rewards` (`event_created_at desc, reward_id`) | `{rewards, limit, offset}`; the view filters on `current_member_id()`. Balance columns come from the view; never recompute (§5.4). |
| `GET /v1/value-events?status=&limit=1..200(50)&offset` | user | — | `value_event` under `value_event_select_own` (actor, designated approvers; admins all) | `{value_events, total, limit, offset}`, `created_at desc, id`. No own filter: it is the admin sign-off queue. `status` ∈ `pending_confirmation`/`confirmed`/`rejected` (else 400). |
| `GET /v1/value-events/:id` | user | — | `get_value_event_detail(uuid)` | Not visible → 403, unknown → 404, malformed id → 400 `params.id`. |
| `POST /v1/value-events/:id/approvals` | active | — | `confirm_value_event(uuid)` | 200 `{approved_as, fully_confirmed, reward_shares_created, already_approved}`. `active`, not `admin`: designated non-admin approvers sign here too. Actor/undesignated/unknown → 403, rejected → 409, slot race → 409 retryable, split holds → 422 with the RPC's message (nothing minted). `ledger.test.ts`. |
| `GET /v1/network` | user | — | `get_network()` | `{nodes}` |
| `GET /v1/dashboard` | user | — | `get_dashboard_summary()` | global figures null for non-admins |
| `GET /v1/rules` | user | — | `get_active_rules()` | `{rules}` keyed by rule key |
| `PUT /v1/rules/:key` | admin | — | `update_rule_config(key, value::jsonb)` | Key `^[a-z_]{1,64}$` (else 400), body `{value}` (missing → 400 `body.value`). The RPC owns the key allowlist and per-key validation (22023 → 422). Versioned swap. |
| `POST /v1/invitations` | active | `invitations` | `create_invitation(email)` (+ `queue_invitation_email` when `send_email`, default true) | 201 `{invitation_id, token, email, expires_at, email_delivery: queued\|skipped\|disabled}`. Token shown once. Bad email → 400 `body.email`. `invitations.test.ts`. |
| `GET /v1/invitations?limit&offset` | user | — | own `invitation` | `{invitations:[{id,email,status,created_at,expires_at,redeemed_at}], limit, offset}`; `token_hash` never returned. |
| `POST /v1/invitations/:id/email` | active | `invitations` | `queue_invitation_email(id, sha256(token), seal(token))` | Body `{token}`. 202 `{invitation_id, email_delivery: queued\|already_queued}`. Wrong token / foreign / unknown → identical 404. No seal key → 503 `email_disabled`. |
| `POST /v1/join/validate` | public | `public` | `validate_invitation_token(token)` via `withAnon()` | 200 `{valid:true, email, expires_at}`; every other case → uniform 422 "Invalid or expired invitation". |
| `POST /v1/join/redeem` | public | `public` | `redeem_invitation(token, password, profile)` | Body `{token, password?, profile}` (password ≥ 12 chars, ≤ 72 bytes, else 400 `body.password`; common or breached → 422 `weak_password` before the RPC; `profile` = the consent payload, invalid → 422 with the RPC's message). No `Authorization` → `withAnon()` (new e-mail creates the account). With `Authorization` → verified like a user route (invalid → 401) and run under `withUser()` (existing account must be signed in as itself, else 403). Response `{success, member_id, email, joined_via_invitation_id}`. Second redeem → 422. |
| `POST /v1/password-check` | public | `public` | `src/security/password.ts` | Strict body `{password: 1..256}`. Always 200 `{ok, reason?: length\|common\|breached, message?, breach_check?: passed\|skipped}`; used by `/signup` before GoTrue `signUp`. `consent-signup.test.ts`. |
| `POST /v1/redemptions` | active | `redemption` | `request_redemption(amount, currency)` inside `idempotent()` (`plugins/idempotency.ts`) | **`Idempotency-Key` required** (8..255 visible ASCII, a UUID per logical request; else 400 `idempotency_key_required`). Strict body `{request_amount: > 0, ≤ 1e12, ≤ 4 dp; currency_code?: ^[A-Za-z0-9]{3,10}$}`; unknown keys 400; the payout goes to the saved destination. 201 with the RPC result (gross/tax/net, destination hint). Same key + body → stored 201 + `Idempotent-Replayed: true`; same key + other body → 422 `idempotency_key_reuse`; parallel same key → one row. Every refusal of §5.3 "Payout requests" → 422 with the RPC's message. `redemptions.test.ts`, `payouts.test.ts`. |
| `GET /v1/redemptions?limit=1..200(50)&offset` | user | — | own `redemption_request` | `{redemptions, limit, offset}` (rows incl. `metadata`, `{}` since `20261118000000`), `created_at desc, id`. `user`, not `active`: suspended members keep their history. |
| `GET /v1/admin/redemptions?status=&limit&offset` | admin | — | `redemption_request` (admin policy) + `member`, `member_payout_profile`, `payout_destination` | `{redemptions, total, limit, offset}`; `status` ∈ pending/processing/paid/rejected (else 400). Rows add `member_name`, `legal_name`, `kra_pin`, `kyc_status`, `destination` (the current full destination, for sending the money), `destination_current` (its version equals the request's) and `latest_attempt` (the highest-numbered `payout_attempt` or null). |
| `POST /v1/redemptions/:id/decision` | admin | — | `process_redemption_request(id, status, reason, payment_reference)` | Strict body `{status: processing\|paid\|rejected, reason?: 1..1000, payment_reference?: 1..64}`; `payment_reference` is required with `paid` and refused otherwise (400 `body.payment_reference`). 200 `{success, request_id, status, decided_by}`. Own request → **409 `maker_checker`**; repeat/terminal/`pending → paid` → 409 `conflict`; KYC/destination/freeze/pause/cap/legacy refusals → 422 with the RPC's message; duplicate reference → 409; concurrent → one 200, one 409; unknown → 404; malformed id → 400. No Idempotency-Key (23001 refuses repeats). |
| `GET /v1/payout-profile` | user | — | own `member_payout_profile`, `payout_destination`, `get_active_rules()` | `{profile, destination (full, with destination_hint, payouts_available_at = `payout_freeze_ends_at`), controls, tax}`; nulls when unset. `payouts.test.ts`. |
| `PUT /v1/payout-profile` | active | — | `set_payout_profile(legal_name, kra_pin)` | Strict body `{legal_name: 2..140, kra_pin: 11}`. 200 `saved`/`unchanged`; a change resets KYC to pending. Format → 422 with the RPC's message. |
| `PUT /v1/payout-destination` | active | — | `set_payout_destination(...)` | Strict body `{method:"mpesa", phone}` \| `{method:"bank", bank_name, account_number, account_name}`. 200 with the RPC result (§5.3); a change restarts the freeze and queues the change e-mail. |
| `GET /v1/admin/payout-profiles?status=pending(default)\|verified\|rejected&limit=1..200(100)&offset` | admin | — | `member_payout_profile` + member name/e-mail | `{profiles, total, limit, offset}`, oldest first; full name and PIN (checked on iTax) and `pin_shared_with` (other members with the same KRA PIN). |
| `POST /v1/payout-profiles/:memberId/verification` | admin | — | `verify_payout_profile(id, decision, note)` | Strict body `{decision: verified\|rejected, note?: 1..1000}`. 200 `{success, member_id, kyc_status, decided_by}`. Own profile → **409 `maker_checker`**; repeat → 409 `conflict`; unknown → 404. |
| `GET /v1/admin/payouts/tax-report?month=YYYY-MM` | admin | — | `payout_tax_record` (admin policy) | The East Africa Time month: `{month, records, totals[{currency, count, gross_amount, tax_withheld, net_amount}]}`. Malformed month → 400. |
| `POST /v1/redemptions/:id/dispatch` | admin | — | `dispatch_payout(id, bank_code)` | Strict body `{bank_code?: ^[0-9]{1,10}$}` (required for bank destinations, refused for M-Pesa: the RPC decides). 202 `{attempt_id, request_id, attempt_no, status:"queued", channel, amount, currency, destination_hint, dispatched_by}`. `PAYOUT_DISPATCH≠intasend` → 503 `payout_dispatch_disabled`; own request → 409 `maker_checker`; gates → 422 with the RPC's message; a live attempt → 422. `payout-dispatch.test.ts`. |
| `POST /v1/payout-attempts/:id/resolution` | admin | — | `resolve_payout_attempt(...)` | Strict body `{outcome: paid\|failed, payment_reference?: 1..64 (paid only, else 400), note: 10..1000}`. 200 `{attempt_status, request_id, request_status, payment_reference?, resolved_by}`. Works while dispatch is disabled. Own → 409 `maker_checker`; wrong state → 422/409. |
| `GET /v1/admin/payout-banks` | admin | — | IntaSend `GET /send-money/bank-codes/ke/` (public, cached 1 h) | 200 `{dispatch_enabled, banks:[{bank_name, bank_code}]}`; disabled → `{dispatch_enabled:false, banks:[]}`; list unreachable with no cache → 503 `upstream_unavailable`. Malformed rows dropped. |
| `POST /v1/webhooks/intasend` | public | `webhook` | `payout_webhook_nudge(tracking_id)` via `webhook_ingest` | `application/json` only (415). No challenge configured → 503; body `{challenge, topic?, tracking_id?}` (other fields read never, logged never); challenge compared constant-time over sha256 (401 `invalid_challenge`). `send_money_event` (or no topic) with a tracking id → 200 `queued`/`ignored`. The webhook never settles: the worker's status query decides. |
| `POST /v1/members/:id/activate` | admin | — | `activate_member(id)` | Pending → active only: repeat → 422; unknown → 404. `member-actions.test.ts`. |
| `POST /v1/members/:id/suspend` | admin | — | `suspend_member(id, reason)` | Strict body `{reason: 10..1000, trimmed}`. Raiser of the open sanction → **409 `maker_checker`**. Result: `voided_shares`, `voided_amount`. |
| `POST /v1/members/:id/reactivate` | admin | — | `reactivate_member(id, note, reinstate_shares)` | Strict body `{note: 10..1000, reinstate_shares?: boolean (false)}`. Suspending admin → 409 `maker_checker`. Result: `reinstated_shares`, `reinstated_amount`. |
| `POST /v1/members/:id/revoke` | admin | — | `revoke_member(id, reason)` | Strict body `{reason: 10..1000}`. Self / live admin → 409 `conflict`; already revoked or pending → 422. Voids like suspension. |
| `POST /v1/members/:id/flag` | active | — | `flag_member(id, reason)` | 201. Strict body `{reason: 10..1000}`. Opens a sanction raised by the caller. Self / duplicate open flag → 409; non-active target → 422; unknown → 404. |
| `POST /v1/sanctions/:id/decision` | admin | — | `decide_sanction(id, uphold)` | Strict body `{uphold: boolean}`. The raiser deciding → **409 `maker_checker`** (§9.4); already decided → 422; unknown → 404. This is the appeal decision. |
| `POST /v1/members/:id/admin-role` | admin | — | `grant_admin(id)` | Idempotent. Self → 409; inactive target → 422. `is_admin()` is live, so access changes immediately. |
| `POST /v1/members/:id/admin-role/revoke` | admin | — | `revoke_admin(id)` | Not admin → 404; self → 409. Result: `remaining_admins`. |
| `GET /v1/members/:id/vouches` | user | — | `get_skill_vouches(id)` | `{vouches}`; stranger → 403. |
| `POST /v1/members/:id/vouches` | active | — | `record_skill_vouch(id, skill)` | 201. Strict body `{skill: 1..64}`; the allowlist lives in the RPC ("Unsupported skill" 422). Self → 409; outside the caller's backing reach → 403. |
| `GET /v1/groups` · `GET /v1/groups/:id` | user | — | `group` + `group_member_count()` + own `group_membership` | `{groups, memberships}`: archived and unlisted groups only for admins and callers with a row · `{group, membership}`: unlisted opens by link; archived without a row (non-admin) or unknown → 404. `groups.test.ts`. |
| `POST /v1/groups` (201) · `PUT /v1/groups/:id` | admin | — | `create_group` · `update_group` | Strict bodies with the §5.3 rule fields (`PUT`: whole value + `archived`; returns `conduct_version`). Duplicate name → 409. |
| `POST /v1/groups/:id/join-requests` · `…/leave` · `GET …/members` | active · user · user | — | `request_to_join_group` · `leave_group` · `get_group_roster` | Join body `{conduct_version?}`; ineligible → 403; archived, invite-only, full, conduct → 422. Leave with nothing open → 404. Roster outsiders → 403. |
| `POST /v1/groups/:id/invitations` (201) | active | — | `invite_to_group` | `{email}`. Not a manager → 403; refusals → 422. |
| `GET /v1/admin/group-memberships?status=pending(default)\|invited\|active\|rejected\|left\|removed&limit=1..200(100)&offset` | admin | — | `group_membership` + names | `{memberships, total, limit, offset}`, oldest first. |
| `POST /v1/group-memberships/:id/decision` · `…/role` | active · admin | — | `decide_group_membership` · `set_group_lead` | `{action, reason?: 1..1000}` · `{role: member\|lead}`. Own membership → **409 `maker_checker`** (decision: checked first); not admin/lead → 403; wrong state → 409; archived/full → 422. |
| `GET\|POST /v1/groups/:id/events` · `PUT /v1/group-events/:id` · `POST …/publish` · `POST …/cancel` · `POST …/rsvp` · `GET …/rsvps` · `PUT …/attendance/:memberId` | GETs user, writes active | — | the §5.3 event RPCs | Event body `{title, description, starts_at, ends_at (ISO + offset), location_kind, location, meeting_url, capacity}`; create 201; cancel `{reason}`; rsvp `{response}`; attendance `{attended}`. Non-manager → 403, state → 409, validation → 422. `group-events.test.ts`. |
| `GET\|POST /v1/groups/:id/messages?before&limit=1..100(50)` · `PUT\|DELETE /v1/group-messages/:id` · `POST …/reports` · `POST …/moderation` · `GET /v1/admin/group-message-reports` | GET/DELETE user, admin queue admin, others active | `group_post` on POST message, PUT, reports | the §5.3 chat RPCs | `{body: 1..2000}`; post and report 201; `{reason}`; `{action, reason?}`. Not the author → 403. `group-chat.test.ts`. |

Every authenticated-callable ledger RPC has a route except the helpers `active_currency()` / `caller_is_admin()` (covered by `/v1/rules` and `/v1/me`). Non-admins get the unknown-route 404 on every admin route.

**Idempotency-Key contract** (`defineRoute({ idempotencyKey: "required" })`): checked after body validation; OpenAPI marks it required (`x-idempotency-key`). Scoped per caller and route (`scope` = `"POST /v1/redemptions"`), hashed over the sorted-key JSON of the **validated** body, stored in the money transaction (§5.3), kept 24 h.

**Webhook payload contract** (Frappe Webhook doctype, Doc Event `on_change`, JSON Request Body, header `Content-Type: application/json`, Enable Security):

```jinja
{"doctype": {{ doc.doctype | tojson }}, "name": {{ doc.name | tojson }}, "status": {{ doc.status | tojson }},
 "contact_person": {{ doc.contact_person | tojson }}, "opportunity_amount": {{ (doc.opportunity_amount or 0) | string | tojson }},
 "currency": {{ doc.currency | tojson }}, "custom_cygnite_tracker_id": {{ doc.custom_cygnite_tracker_id | tojson }},
 "modified": {{ doc.modified | string | tojson }}, "sent_at": {{ utils.now_datetime() | string | tojson }}}
```
Contact webhook: `{"doctype","name","modified","sent_at"}`.

### §6.7a Outbox worker (`src/worker.ts`, separate process)

- Boot: `loadWorkerEnv()` → pool as `crm_worker` (max 4) → `assertRolePosture(pool, "crm_worker", [])` → loop: `tick()` every `WORKER_POLL_MS`, `reconcile()` every `RECONCILE_INTERVAL_SEC`. SIGTERM/SIGINT finish the current batch, then exit. Several instances may run (SKIP LOCKED + leases).
- `crm.create_opportunity`: tracker context → member must be active → `provisionMember()` if unlinked:
  - advisory try-lock (§5.3);
  - Lead found by `custom_cygnite_member_id` or created with `first_name`/`last_name` only (**no email on the Lead**: ERPNext enforces unique Lead emails);
  - Contact found by member id; else ERPNext's auto-created Contact is adopted when it is the single unclaimed Contact linked to OUR Lead (PUT member id, plus email if it has none); else created with email + Lead link. A 4xx on adoption (e.g. Set Only Once) falls back to create. Existing Contacts are never matched by email or name;
  - `sync_member_crm_metadata` inside the lock transaction;
  - then the Opportunity is found by `custom_cygnite_tracker_id` or created (`opportunity_from: Lead`, party, contact, type A → Qualified Referral, B → Client Engagement, D → Network Introduction, E → Innovation Milestone, title, amount, currency, CRM notes incl. co-referrer ids) → `crm_record_opportunity`.
- `crm.push_standing`: no-op when `ERPNEXT_WRITEBACK_DISABLED`. Reads the Contact through the **list API** (`findOne("Contact", [["name","=",id]], …)`), never a single-doc GET (Frappe v16 omits null fields there). A 417 `DataError` (the doctype lacks the fields) → **dead** (an unconditional PUT would loop through the Contact webhook); Contact not found → dead; equal values → no PUT.
- `email.invitation`: `invitation_email_context` → unseal with `INVITE_SEAL_PRIVATE_KEY` (failure → dead "seal key mismatch") → sha256(token) = the invitation's hash (else dead "sealed secret does not match the invitation") → invitation pending and unexpired (else dead) → inviter active (else dead "inviter not active") → send (`src/email/transport.ts`; inviter name HTML-escaped; Resend with `Idempotency-Key: invitation:<id>`) → `outbox_complete` (wipes the secret). Transport 4xx except 408/429 → dead; network/5xx/429 → retry with the secret kept. Error text carries the HTTP status only.
- `email.payout_destination_changed`: `payout_destination_email_context` (record missing → dead) → a newer destination version than the job's → complete without sending ("superseded"); an older one → dead → member has no e-mail → dead → send the masked hint, the change time and the time payouts resume, with a link to `<APP_BASE_URL>/rewards` (Resend `Idempotency-Key: payout-destination:<member>:<version>`) → complete. Sent to suspended members too (they must learn of a change they did not make). Same transport error rules as invitations.
- `payout.dispatch` (`src/jobs/payout-dispatch.ts`): `payout_dispatch_context` → an attempt already `sending` (a crash or lease expiry mid-send) → `unknown`, **never a second send** → not `queued` → done → wallet check (`GET /wallets/?currency=KES`, `can_disburse` and balance ≥ amount; short → `DeferJobError`, retried in 300 s without charging an attempt) → best-effort `validate-accounts` name → `payout_attempt_begin` (refusal → `failed`, done) → `POST /send-money/initiate/` once (`requires_approval: "NO"`, narrative "NT reward payout", the attempt's idempotency key) → `send_result`: tracking id → `sent`; a 4xx refusal → `failed`; timeout/5xx/no tracking id → `unknown` (admin resolves). POST is never retried.
- `payout.check`: `POST /send-money/status/` → `payout_attempt_record_status`. Batch BF105 (waiting for a top-up) → `POST /send-money/cancel/` so the next check fails it. Every `PAYOUT_POLL_SEC` the loop calls `payout_enqueue_checks(PAYOUT_POLL_SEC)`; the webhook only speeds this up.
- `email.group_event` (`src/jobs/group-event-email.ts`): `group_event_email_context` → `send` false → complete as `skipped: <reason>` → send (published / reminder / cancelled; no meeting link; Resend `Idempotency-Key` = the dedupe key; link `<APP_BASE_URL>/groups/<id>`) → complete. Same transport error rules as invitations.
- Kind filter: `tick()` claims via `outbox_claim(batch, lease, kinds)`: CRM kinds are skipped while the ERPNext circuit is open; e-mail kinds are claimed only when `EMAIL_TRANSPORT ≠ disabled`; `payout.*` kinds only when `PAYOUT_DISPATCH=intasend`.
- Failures: `PermanentJobError` or SQLSTATE 22023/23001/23505/23514/42501/P0002/22P02 → `dead`; `LockBusyError` and open circuit → retry without charging an attempt; everything else (incl. ERPNext 4xx config errors such as `LinkValidationError`) → retry with backoff 30 s·2^(n−1) ≤ 1 h + 20 % jitter, `dead` after 8 attempts. `last_error` is a PII-free summary (`ERPNext HTTP 417 LinkValidationError`, `DB 23505: …`); response bodies are never stored or logged.
- ERPNext client: 8 s timeout, GET/PUT retried ≤ 3x on network/429/5xx, POST never retried in-client, circuit breaker opens after 5 consecutive transport/5xx failures for 60 s, `redirect: "error"`.
- Reconciliation: cursor `crm_sync_state['reconcile:opportunity_converted']`. The first run sets it to the newest Opportunity's `modified` (historical Converted deals are never imported). Then it lists `status = Converted AND modified > cursor` (100/page, ascending) → `ingest_erpnext_opportunity(doc,'reconcile')`; 22023 records are skipped and the cursor advances.

### §6.8 Tests (`server/test`, vitest integration tests; no mocks of Postgres, GoTrue or Redis)

367 tests in 23 files at the last full run. `bun run test` prints the current count. Files (main owners in §5.6): `env`, `db-context` (role posture, no-context 42501, interleaved transactions), `me`, `tokens` (§6.5), `rbac` (404 masking, 401 uniformity, undeclared routes refused), `errors` (SQLSTATEs, 400/413/415, contract drift), `rate-limit`, `http-surface` (CORS, headers, audit, OpenAPI), `webhooks` + `webhook-units`, `opportunities`, `worker` (`fake-frappe.ts`), `ledger`, `invitations`, `redemptions`, `payouts`, `payout-dispatch` (`fake-intasend.ts`), `member-actions`, `groups` + `group-events` + `group-chat`, `consent-signup`, `phase6-cutover` (each `GATED` RPC refused through real PostgREST).

Conventions (keep them, or the tests turn flaky or pollute the dev DB):
- **Isolation:** test apps use a frozen limiter clock and a random Redis key prefix per instance.
- **Connections:** fixtures use an owner connection (`TEST_DATABASE_URL_ADMIN`, default local `postgres`) only for setup and inspection; the code under test uses its least-privilege roles. `tokenFor()` logs the seeded personas in with `TEST_SEED_PASSWORD` (default: the public dev password from `seed.sql`).
- **No fixed password literals** in tests other than that default: generate them (`Pw-${randomUUID()}`, `"x".repeat(5)` for a too-short one), so secret scanners (GitGuardian on PRs) stay quiet.
- **Members:** fresh members per test (`createTestMember`); `loginTestMember` gives a real GoTrue token and sets `raw_user_meta_data = '{}'` so the member-on-confirmation trigger stays idle. The seeded partner is used only where the seed mappings matter.
- **Payable-balance fixture** (`fund()` in `redemptions.test.ts`, as owner): a fresh actor X; `backing(M, X)`; a `confirmed` `value_event` for X with both approver slots filled; a level-1 `reward_share` to M no larger than the event amount.
- **Shared DB:** tests commit real rows, so counts are baseline-relative; fakes tag generated names per instance; test groups (`zz-test … <TAG>`) and fresh admins are removed in `afterAll`.
- **Outbox and cursor:** `isolateOutbox()` parks every pending/running job as `dead` before each worker test. The reconciliation test snapshots and restores the real cursor: never leave a fake cursor, never delete the real one.
- **Env:** run without exporting `server/.env` (`env -u ERPNEXT_WEBHOOK_SECRET`), or "503 when the webhook secret is not configured" fails.
- **Bite check:** prove every new assertion bites (temporarily mutate the source, or run against the previous function body in a rolled-back transaction, and see it fail), then restore and verify the restore (`cmp`/sha256).

### §6.9 Known limitations and deliberate deviations

- No generated Drizzle types (`drizzle-kit pull` emits non-compiling TypeScript for this schema): Drizzle = transactions + `sql` templates; zod validates payloads.
- `gateway_audit_log` retention is 12..13 months via monthly partitions. Rows in `gateway_audit_log_default` (only if maintenance stopped for > 3 months) are never dropped automatically; `gateway_audit_maintain()` warns and an operator moves them.
- Webhook `sent_at` is trusted to second precision in `ERPNEXT_TIME_ZONE`; a wrong zone makes every delivery 401 `stale_delivery` (the `UTC` default is 3 h off for Africa/Nairobi).
- ERPNext v16 Quotation/Sales Order flows set the Opportunity status via `set_status(update=True)` → `on_change` (webhooks fire). A script using plain `frappe.db.set_value` skips them: reconciliation still catches Converted, intermediate statuses could lag.
- Tracker status updates are last-write-wins; out-of-order deliveries can briefly show an older status (Converted is terminal).
- Invitation and group-event e-mails are at-least-once: a crash between provider acceptance and `outbox_complete` re-sends on lease expiry (Resend dedupes on the idempotency key for 24 h; Mailpit does not). The `public` bucket is the only brute-force guard on `/v1/join/*`; tokens are 256-bit, so it is a cost guard, not the security boundary.
- Idempotency keys live 24 h: a retry after that executes again, still under the balance gate.
- Frontend choices: `POST /v1/invitations` is sent with `send_email: false` (the page sends the e-mail with a separate explicit action through `POST /v1/invitations/:id/email`, which reports `queued`); `useValueEvent` maps a gateway 403/404 to `null`.

## §7 FRONTEND (TANSTACK START)

### §7.1 Stack facts

React 19, Tailwind v4 (CSS-first, `@tailwindcss/vite`), TanStack Router + Start (SSR, Nitro/Vite 8), TanStack Query, shadcn-style components in `components/ui` (Radix; `components.json` style "new-york", slate). TypeScript strict-plus (`noUncheckedIndexedAccess`, `exactOptionalPropertyTypes`, `noImplicitReturns`, `noPropertyAccessFromIndexSignature`): expect `Type | undefined`, conditional spreads for optionals, bracket access for index signatures.

### §7.2 `lib/supabase.ts`: auth-only live proxy, mock switch

`supabase` is a Proxy.
- **Live build:** it exposes only `auth` (GoTrue sign-in/out/refresh); any other member (`from`, `rpc`, `functions`, `storage`, …) throws `AUTH_ONLY_MESSAGE`. Every data call goes through the gateway (§7.3).
- **Mock mode** (dev server or `VITE_USE_MOCK_DATA=true` build, `checkIsMockMode()`): it dispatches to `mockSupabase`, which answers `from`/`rpc`. `checkIsMockMode()` starts with `if (!DEV_TOOLS_ENABLED) return false;`.
- Every table/RPC the live schema gains must also exist in the mock engine (§7.8). That is a gate.
- **Transport guards (at call time):** the real client is created lazily (`getRealSupabase()`) with `global: { fetch: guardedFetch }`. `guardedFetch` rejects without calling `fetch` in mock mode (`MOCK_MODE_BLOCKED_MESSAGE`) and for any URL not starting with `supabaseAuthPrefix()` = `<SUPABASE_URL>/auth/v1/` (PostgREST, Storage, Functions and look-alike hosts refused). `gatewayRequest` throws `ApiClientError(…, 0, "mock_mode")` in mock mode before reading a session or calling `fetch`. Proof: `lib/mock-isolation.test.ts`, `e2e/mock-isolation.e2e.ts`. Re-run the e2e after touching `lib/supabase.ts` or `lib/api.ts`.

### §7.3 Data access conventions

- Components never call Supabase or the gateway directly; they call `src/hooks/use-*`.
- Hook idiom: `useQuery` + a zod schema per payload + `staleTime` 15..30 s; `useMutation` + `sonner` toast + targeted `invalidateQueries`.
- **Every hook branches on `gatewayEnabled()`** (= `!checkIsMockMode()`): gateway → `gatewayRequest`, mock → `supabase.from/rpc`; one zod schema validates both.
- `lib/api.ts` `gatewayRequest<T>(path, {method, body, auth: required|optional|none, query, headers})`:
  - builds `<VITE_API_URL origin>/v1<path>`; refuses a path that does not start with `/` or starts with `//`; drops `undefined` query values;
  - `Authorization: Bearer <supabase session token>`: `required` (default) throws 401 "Please sign in before continuing." without a session, before any fetch; `optional` sends it when signed in (`/join/redeem`); `none` never sends it (`/join/validate`);
  - `Content-Type: application/json` only with a body;
  - returns `payload.data`; non-2xx throws `ApiClientError(message, status, code, retryable)` with the envelope's message or "Request failed (<status>)."; a fetch failure → code `network`, retryable; a 2xx without `data` throws;
  - `seg()` = `encodeURIComponent` for every id in a path; without `VITE_API_URL` it throws a clear configuration error.
- Gateway routes per hook: each `use-<domain>.ts` calls its domain's §6.7 routes (`grep -n gatewayRequest src/hooks`); `route-guards` reads `/me`, `routes/join.tsx` `/join/*`. `use-group-chat` polls every 10 s and is the only DELETE caller. Flag and admin-role routes have no frontend caller yet.
- Paging: hooks page until a short page (`/rewards` limit 500; `/invitations`, `/redemptions`, `/admin/redemptions` limit 200) or until `offset + 200 >= total` (`/admin/group-memberships`); `/value-events` is paged by the admin table (limit ≤ 200).
- `POST /v1/redemptions`: the hook generates `Idempotency-Key = crypto.randomUUID()` once per mutation call and sends only `{request_amount}`; the payout goes to the destination saved on Settings (`PayoutSettingsCard`, `#payouts`).
- Payout UI: `RedeemModal` previews refusals and gross/tax/net (the RPC decides); admins get `AdminPayoutQueue` (approve, IntaSend send, mark paid, reject; a live attempt shows only status and Resolve; refetch 10 s), `AdminKycQueue`, `AdminTaxReport` (RFC 4180 CSV, formula cells defused with `'`) on `/rewards` and `AdminPayoutControls` on Settings. Members see "reward points"; the DB and API keep `reward_share`.
- `POST /v1/opportunities` inserts the tracker row itself; `useSubmitOpportunity` inserts no staging row on the gateway path.
- Own-only reads are own-only for admins too; admin queues have their own hooks (`useAdminRedemptions`, `usePendingGroupMemberships`). `requireAdmin` and the confirm-event guard read `GET /v1/me` (`is_admin`, `member.status`).
- Admin-gated queries use `enabled: … && isAdmin === true`, never `enabled: isAdmin`: TanStack Query treats `enabled: undefined` as enabled, which fires admin routes for non-admins while `/v1/me` loads.

### §7.4 Routing and guards

- File-based routing in `src/routes/`; `routeTree.gen.ts` is generated: never hand-edit. Conventions in `src/routes/README.md` (`$id.tsx` dynamic, `{-$param}.tsx` optional, `_layout.tsx` layout, `__root.tsx` app shell). This is not Next.js: no `app/`, no `src/pages/`.
- Protected pages call `requireAuth()` / `requireAdmin()` (`lib/route-guards.ts`) in `beforeLoad`. Both are client-side no-ops during SSR (AppShell re-checks after mount). Admin routes redirect non-admins to `/dashboard` and must not leak admin UX.
- Sign-in and signup: `/auth` sends the magic link with `signInWithOtp({shouldCreateUser:false})`; GoTrue's `otp_disabled` (unknown address) leads to `/signup?email=` (reveals whether an address has an account; accepted for now). `/signup`: password ≥ 12 + `POST /v1/password-check`, `ConsentFields` (required `*`, optional fields), GoTrue `signUp`, then an "awaiting administrator review" card. `/join` adds the invitation notice. `/policies` renders `lib/policies.ts`; the dashboard shows pending members a review card. The mock implements `auth.signUp`, `otp_disabled` and `member_consent`.
- Groups: `/groups` (my groups with invitations to accept or decline, browse/join per policy, `ConductDialog` before joining, admin New/Edit with the rules via `GroupFormDialog`, the request queue, `ReportedMessagesCard`, the leaderboard) and `/groups/$id` (`routes/groups_.$id.tsx`; the `_` keeps it out of the `/groups` layout): Overview (rules, conduct, join/leave, invite for managers) and, for admins and members, Discussion, Events (`.ics` built in the browser) and Members tabs (`components/groups/`). Tabs guard on missing data, not `isLoading` (a query disabled while `useAuth` resolves reports `isLoading: false`).
- `__root.tsx` wires `QueryClientProvider`, `MockSupabaseProvider` and the `sonner` `<Toaster/>`. New global providers go there.

### §7.5 SSR error handling, CSP and security headers

- h3 (Nitro) swallows in-handler throws into a generic 500 `{"unhandled":true,"message":"HTTPError"}`. `src/server.ts` (wired via `tanstackStart.server.entry` in `vite.config.ts`) inspects 500 responses, takes the error `error-capture.ts` recorded out-of-band (a `console.error` wrapper) and renders `error-page.ts`. Keep both, or every SSR crash becomes undiagnosable.
- `server.ts` is the only place that sets SSR security headers (`lib/csp.ts`):
  - per request a nonce (`createNonce()`, 16 random bytes, base64) passed as `handler.fetch(request, { context: { nonce } })`; `router.tsx` reads it via `getGlobalStartContext()` and sets `ssr: { nonce }`, so TanStack Start nonces every script. The page also carries `<meta property="csp-nonce">`.
  - The theme bootstrap (`lib/theme-script.ts`) is allowed by its sha256 (`themeScriptHash()`, follows the script automatically; `csp.test.ts`).
  - `buildCsp`: `default-src 'self'; script-src 'self' 'nonce-…' 'sha256-<theme>'; script-src-attr 'none'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; font-src 'self' data:; connect-src 'self' <VITE_SUPABASE_URL origin>/auth/v1/ <VITE_API_URL origin>; object-src 'none'; base-uri 'self'; form-action 'self'; frame-src 'none'; frame-ancestors 'none'; worker-src 'self'; manifest-src 'self'`. A nonce that could inject a directive is refused.
  - `style-src 'unsafe-inline'` is deliberate (Radix/xyflow and React `style` props). Script injection stays closed.
  - No CSP on the Vite dev server (`cspFor()` returns undefined under `DEV`).
  - `withSecurityHeaders()`: CSP on HTML responses; `BASE_SECURITY_HEADERS` on every response (`nosniff`, `X-Frame-Options: DENY`, `Referrer-Policy: strict-origin-when-cross-origin`, `COOP: same-origin`, `CORP: same-origin`, `Permissions-Policy: camera=(), microphone=(), geolocation=(), payment=(), usb=(), interest-cohort=()`); HSTS only when the request URL is https.
- Static files (`/assets/*`, `robots.txt`, favicon) are served before `server.ts`: `frontend/nitro.config.ts` `routeRules["/**"].headers` = `BASE_SECURITY_HEADERS` + `Strict-Transport-Security: max-age=31536000; includeSubDomains` covers them (node-server sends them; cloudflare/netlify get `.output/public/_headers`). No CSP on static files.

### §7.6 Dev-only tooling

- `components/dev/PersonaSwitcher.tsx` (mock personas, mock/live toggle) and `WebhookEmitter.tsx` (simulated ERPNext webhooks into the mock engine only; reads no secret).
- `DevOnlyWebhookEmitter` renders only under `import.meta.env.DEV`. `PersonaSwitcher` (`AppShell.tsx`) and the "Demo Personas" quick logins (`routes/auth.tsx`) render only when `DEV_TOOLS_ENABLED` (`lib/dev-tools.ts`) = `import.meta.env.DEV || import.meta.env.VITE_USE_MOCK_DATA === "true"`.
- **Read env vars with dot access only** (`import.meta.env.VITE_X`, typed in `src/vite-env.d.ts`). A bracket read inlines the whole env object (every `VITE_*` value) into the bundle and defeats constant folding of the gate.
- A live bundle carries no mock engine, fixtures, provider or demo labels; CI greps for them (§8.1).

### §7.7 Vite config

`vite.config.ts` wraps `@lovable.dev/vite-tanstack-config`, which already bundles TanStack devtools, `tanstackStart`, react, tailwind, tsconfig-paths, nitro, env injection, the `@` alias and dedupe. Do not add those plugins again (duplicate-plugin errors). Extra config goes through `defineConfig({ vite: {...} })`.

`stripMockEngine()` (`enforce: "pre"`): when `config.isProduction` and `VITE_USE_MOCK_DATA !== "true"`, its `load` hook returns stubs for `/src/lib/mock-data-engine.ts`, `/src/lib/mock-supabase-client.ts` and `/src/context/MockSupabaseProvider.tsx` (`moduleSideEffects: false`); any use throws "The mock engine is not part of this build.". A new mock-only module joins that list, and the CI grep must still find 0 hits.

### §7.8 Frontend tests

**Schema-parity guard (`lib/schema-parity.test.ts`, the most important frontend test):** it parses `supabase/migrations/*.sql` for the live column set of each tracked table, drives the mock client through the hooks' select/insert/RPC paths and compares shapes (empty selects are seeded through the mock store first). When a migration lands, update `mock-supabase-client.ts` and `mock-data-engine.ts` first and keep `bun run test` green. The mock also implements RLS scoping, lifecycle guards and RPC validations.

**Mock ledger parity** (mock-mode UI must show what the database would do; the SQL is the authority):
- `lib/reward-split.ts` `planRewardShares()` ports `create_reward_shares_for_event`: the 70/30 chain with the L2 cap, the co-referrer split, the four holds with the database's verbatim 22023 messages, `accrued` vs `voided` by recipient status, arithmetic in BigInt units of 0.0001. `rewardOverrideIds()` ports `reward_override_ids`. `lib/reward-maturity.ts` ports `reward_payable_at`. `lib/payout-format.ts` ports `normalize_ke_phone` and `payout_destination_hint` (shared by the UI and the mock, so it is not stubbed by `stripMockEngine`) plus the EAT day/month helpers and the KRA PIN / payment reference patterns.
- `mock-data-engine.ts` payout dispatch: no worker and no IntaSend, so `dispatchPayout` applies the RPC's gates and answers like the sandbox at once (TS100, `name_check: unverified`, unsettled, transaction `MOCK<hex>`); `resolvePayoutAttempt` and the request attempt guard use the SQL's messages.
- `mock-data-engine.ts`: the dev webhook ingest freezes the tracker's co-referrers; the final confirmation mints through `planRewardShares` and a hold rolls back the final signature; suspend/revoke void unmatured shares; `reactivateMember(id, note, reinstateShares)` refuses the suspending admin and reinstates only voids since the latest suspension; `revokeMember` refuses self and a live admin; `activateMember` accepts pending members only; groups, events and chat mirror `20261203000000`..`20261206000000` with the SQL's messages (no worker: publish/cancel return the notice count only).
- Change the SQL → change the port in the same PR.

**Unit tests** (`bun run test`): 102 in 13 files (`mock-groups` 14; `policies`, `reward-split`, `reward-maturity` and `payout-format` replay the SQL's vectors).

**Playwright e2e (`frontend/e2e`):** against a **built** frontend (the dev server has no CSP). With `E2E_BASE_URL` unset, `playwright.config.ts` starts `node .output/server/index.mjs` on `127.0.0.1:4173` (`E2E_PORT`), which needs a `NITRO_PRESET=node-server` build. Chromium only, 1 worker, service workers blocked, `forbidOnly` in CI. Origins from `e2e/helpers.ts`: `E2E_SUPABASE_URL` (default `http://127.0.0.1:54321`), `E2E_API_URL` (default `http://127.0.0.1:8788`).
- `security-headers.e2e.ts` (4): CSP with `<supabase>/auth/v1/` (never the bare origin), headers on static files, nonced scripts and hydration without violations, an injected inline script does not run. `mock-isolation.e2e.ts` (2): `use_mock_data = "true"` changes nothing in a live build; the only foreign requests go to `<supabase>/auth/v1/` and `<gateway>/v1/`. `live-gateway.e2e.ts` (2, `E2E_LIVE=1`): partner and admin1 against the built gateway: data only through `/v1`, no gateway 4xx, no `/v1/admin/` call for the partner, no CSP violation.
- Expected: 8 of 8 with `E2E_LIVE=1`; without it 6 pass, 2 skip. `bun run typecheck:e2e`: 0 errors.

### §7.9 Types

`src/types/database.ts` is hand-maintained (no codegen). When a migration adds a column the frontend reads, update the interface in the same PR; the hooks' zod schemas are the runtime guard, but the static types must not lie.

## §8 VERIFICATION

### §8.1 The CI gate (`.github/workflows/ci.yml`, job `security-and-build`, on pull requests and pushes to `main`)

Redis service `redis:7-alpine` on 6380. Steps in order:
1. `bunx supabase start` + `bunx supabase db reset` (all migrations + seed on a fresh stack).
2. Migration count: files in `supabase/migrations/*.sql` = rows in `supabase_migrations.schema_migrations`.
3. Node 22; `server/`: `bun install --frozen-lockfile`, `bun run typecheck`, `bun run test`, `bun run build` (no `server/.env` exists in CI; worker tests use the fake Frappe).
4. `bunx supabase db lint || true` (informational).
5. `frontend/`: `bun install --frozen-lockfile && bun run build`, then `bun run test`.
6. Cache `~/.cache/ms-playwright`; `bunx playwright install --with-deps chromium`.
7. Live e2e build: `NITRO_PRESET=node-server`, `VITE_USE_MOCK_DATA=false`, `VITE_SUPABASE_URL=http://127.0.0.1:54321`, `VITE_API_URL=http://127.0.0.1:8788`, `VITE_SUPABASE_ANON_KEY` = the stack's `ANON_KEY` from `bunx supabase status -o env` (empty → the step fails), `bun run build`.
8. Live-bundle grep of `.output/public`, 0 hits each: `admin1@networktree.io`, `emitMockWebhook`, `MockDataStore`, `Mock Engine Active`, `Demo Personas`, `Simulate ERPNext`, `VITE_ERPNEXT_WEBHOOK_SECRET`.
9. `bun run typecheck:e2e`.
10. Built gateway on 8788 from **`server/.env.example` only** (`RECONCILE_INTERVAL_SEC=0`, `CORS_ORIGINS="http://localhost:8080,http://127.0.0.1:4173"`; no real secret, webhooks 503, e-mail disabled, no worker); wait up to 30 s for `/readyz`.
11. `E2E_LIVE=1 bun run test:e2e --reporter=list,json`, then a `node -e` check that fails on any skipped or unexpected test, or on zero tests.
12. Stop the gateway by PID (`if: always()`); on failure upload artifact `e2e-failure` (traces, gateway log, JSON report; 7 days).

A change that passes locally but not this pipeline is not done. Never put a real secret into `ci.yml`.

### §8.2 Local commands

Frontend:

```bash
cd frontend
bun run lint && bun run test && bun run build
# live-bundle check (same list as CI; every count must be 0)
VITE_USE_MOCK_DATA=false VITE_API_URL=http://127.0.0.1:8788 bun run build && for p in 'admin1@networktree.io' 'emitMockWebhook' 'MockDataStore' 'Mock Engine Active' 'Demo Personas' 'Simulate ERPNext' 'VITE_ERPNEXT_WEBHOOK_SECRET'; do echo "$p: $(grep -rlF "$p" .output/public | wc -l)"; done
```

Migrations / RPC / RLS:

```bash
bunx supabase db reset
echo "files=$(ls supabase/migrations/*.sql | wc -l) recorded=$(docker exec supabase_db_network-tree-mvp \
  psql -U postgres -tAc 'select count(*) from supabase_migrations.schema_migrations')"
# then the K4 query (§5.6), the new migration header's detection query, and the gateway tests
```

Gateway:

```bash
docker start network-tree-redis 2>/dev/null || \
  docker run -d --name network-tree-redis -p 127.0.0.1:6380:6379 --restart unless-stopped redis:7-alpine
cd server && bun install --frozen-lockfile && bun run typecheck && env -u ERPNEXT_WEBHOOK_SECRET bun run test && bun run build
# smoke the built server on 8788; exec so the PID is node itself; kill by PID only
(set -a; . ./.env; set +a; PORT=8788 RECONCILE_INTERVAL_SEC=0 exec node dist/server.js) & echo $! > <scratchpad>/gw.pid
curl -s localhost:8788/readyz; kill "$(cat <scratchpad>/gw.pid)"
```

Signed webhook smoke (secret only in the process env; start that gateway with `ERPNEXT_WEBHOOK_SECRET="$SMOKE_SECRET" ERPNEXT_TIME_ZONE=UTC`):

```bash
export SMOKE_SECRET=$(openssl rand -base64 48)
BODY='{"doctype":"Opportunity","name":"SMOKE-1","status":"Converted","contact_person":"CONT-SEED-01","opportunity_amount":"10","currency":"KES","sent_at":"'"$(date -u '+%Y-%m-%d %H:%M:%S')"'"}'
SIG=$(printf '%s' "$BODY" | openssl dgst -sha256 -hmac "$SMOKE_SECRET" -binary | base64)
curl -s -X POST localhost:8788/v1/webhooks/erpnext/opportunity -H 'content-type: application/json' \
  -H "x-frappe-webhook-signature: $SIG" --data-binary "$BODY"
```

Before running the worker against a REAL Frappe site, park queued jobs (tests leave jobs for fresh test members):

```bash
docker exec supabase_db_network-tree-mvp psql -U postgres -d postgres -c \
  "update outbox_job set status='dead', last_error='parked', lease_id=null, locked_until=null where status in ('pending','running')"
```

E2E:

```bash
cd frontend && NITRO_PRESET=node-server VITE_USE_MOCK_DATA=false VITE_SUPABASE_URL=http://127.0.0.1:54321 \
  VITE_API_URL=http://127.0.0.1:8788 bun run build && bun run typecheck:e2e
(cd ../server && set -a && . ./.env && set +a && PORT=8788 RECONCILE_INTERVAL_SEC=0 \
  CORS_ORIGINS="http://localhost:8080,http://127.0.0.1:4173" exec node dist/server.js) & echo $! > <scratchpad>/gw-e2e.pid
E2E_LIVE=1 bun run test:e2e                         # 8/8
kill "$(cat <scratchpad>/gw-e2e.pid)"
```

ZAP (`ghcr.io/zaproxy/zaproxy:stable`, `--network host`, reports to `<scratchpad>/zap`): `zap-baseline.py -t http://127.0.0.1:4173/`; `zap-api-scan.py -t http://127.0.0.1:8788/v1/openapi.json -f openapi`, unauthenticated only, `RATE_LIMIT_MODE=monitor`, jobs parked first. Afterwards only `gateway_audit_log` may have grown.

Invitation seal key pair (never print the private half):

```bash
openssl genpkey -algorithm RSA -pkeyopt rsa_keygen_bits:3072 -out <scratchpad>/invite-seal.pem
echo "INVITE_SEAL_PUBLIC_KEY=$(openssl pkey -in <scratchpad>/invite-seal.pem -pubout -outform DER | base64 -w0)" >> server/.env
echo "INVITE_SEAL_PRIVATE_KEY=$(openssl pkcs8 -topk8 -nocrypt -in <scratchpad>/invite-seal.pem -outform DER | base64 -w0)" >> server/.env
shred -u <scratchpad>/invite-seal.pem
```

Smokes (`server/.env` sourced, gateway on 8788): invitation (worker `EMAIL_TRANSPORT=mailpit` → Mailpit `/api/v1/search?query=to:"<invitee>"` → job `done`, `sealed_secret` NULL); redemption (KYC by another admin; one `Idempotency-Key` twice → 201, then 201 + `Idempotent-Replayed: true`; another admin approves and pays; > 3 POSTs a minute → 429); IntaSend (`PAYOUT_DISPATCH=intasend`: banks list, dispatch → `sent` → `succeeded` → settled, or Resolve); groups (conduct join, lead appointed, event published with waitlist and promotion, chat report/pin/DELETE, archive → post 422, the publish notice in Mailpit without the meeting link).

Auth config changes need `bunx supabase stop && bunx supabase start`.

---

# PART B: THE LEDGER RULES

## §9 PRIME DIRECTIVES

### §9.1 Append-only

Core ledger tables (`member`, `value_event`, `reward_share`, `backing`, `joining_edge`) are append-only. Never write SQL, ORM calls or RPCs that UPDATE/DELETE/TRUNCATE them. New facts are new rows; status changes live in `status_history`, approval tables and scoped RPCs under trigger enforcement.

- `value_event`, `reward_share`, `backing`, `joining_edge` carry `enforce_append_only`. `member` does not: it is guarded by `prevent_tampering_member_standing` (immutable `auth_id`) and by grants (no client UPDATE). The only `member` writers are scoped definer paths: the lifecycle RPCs (`activate_member`, `suspend_member`, `reactivate_member`, `revoke_member` → `status`), the standing trigger (`standing_score`) and `sync_member_crm_metadata` (write-once CRM keys in `metadata`). A new `member` writer needs the same discipline: SECURITY DEFINER, narrow EXECUTE, write-once or audited, gateway test coverage.
- `reward_share.status` is the one sanctioned UPDATE on an append-only ledger table: owner only, through `suspend_member`/`revoke_member` (accrued/reinstated → voided, unmatured only) and `reactivate_member(…, true)` (voided → reinstated). `trg_reward_share_transition` refuses every other column and transition (23001); every change is logged in `reward_share_status_log`. `amount`, `recipient_id`, `level` and `payable_at` never change.

### §9.2 No payment for sign-ups

Kenyan anti-pyramid compliance: rewards (standing or cash) are never issued for inviting. They arise only when a downstream member generates a verified `value_event` backed by an outside party.

### §9.3 Fail closed

Deny by default; explicit grants and policies only; no `anon` writes ever (§5.2).

### §9.4 Maker-checker

No unilateral ledger mutation by one admin: value events need dual sign-off (counted from `value_event_approval` rows only, §5.3; pre-assigning a member to an approver slot never substitutes for that member's own `confirm_value_event` call); the admin who raises a sanction cannot decide it; the admin who suspends cannot reactivate; an admin never decides (approves, pays or rejects) their own redemption and never verifies their own payout profile; every payout needs an approval by an admin who is not the requester before it can be marked paid.

## §10 CRM VS LEDGER

- **CRM (ERPNext, external, mutable):** people, organisations, communication, pipeline. It pushes deal outcomes to the ledger through signed, idempotent webhooks (and reconciliation).
- **Ledger (Postgres, append-only):** trust, standing, reward shares, the financial truth. It pushes read-only standing back to the CRM.

## §11 OPPORTUNITY TRACKER FLOW

Users never write `value_event` directly: `POST /v1/opportunities` → `submit_opportunity` (tracker `Submitted`, co-referrers frozen, `crm.create_opportunity` queued) → the worker creates Lead/Contact/Opportunity (§6.7a) → signed webhooks move the tracker status → a won deal (webhook or reconciliation) → `ingest_erpnext_opportunity` inserts a `pending_confirmation` `value_event` with the frozen attribution → two distinct signers confirm → shares minted in the same transaction.

## §12 VALUE EVENTS AND THE SPLIT

Options A (qualified opportunity, low weight), B (opportunity converted, primary, full weight), D (introduction leads to work, double opt-in + admin), E (innovation funding milestone, high weight). C/F/G are out of scope. Default split (rule `reward_percentages`): **70 % L1 / 30 % L2**, two levels max.

**Standard events** pay the topological `backing` chain (§5.3 pools).

**Co-referrer override:** the submitter's `referred_by_contact_ids` on the tracker (frozen at submission) becomes `metadata.l1_attribution_override` at ingest. It never comes from the webhook payload and is never set at sign-off. On the final signature an event with a non-empty override is paid as follows (pools: L1 = round(amount × level_1, 4), L2 = min(round(amount × level_2, 4), amount − L1)):
- **L1 pool:** split evenly across the listed members in list order (first occurrence wins): each gets `trunc(pool / n, 4)`, the first listed gets the remainder (`pool − part × (n − 1)`).
- **L2 pool:** cut into per-listed-member parts by the same rule; each part goes to that member's `backing` backer. A backer of several listed members gets one combined level-2 share. A listed member without a backer leaves their part unpaid (never minted). The actor's own chain gets nothing.
- **Holds** (22023, nothing minted, the final signature rolls back, the first is kept):
  - the actor is listed → "This event lists its own submitter as a co-referrer. It is held for review.";
  - a listed member is not `active` (incl. unknown ids) → "This event names a co-referrer who is not an active member. It is held for review.";
  - the actor backs a listed member → "This event's submitter backs a listed co-referrer and would share in their own deal. It is held for review." (owner decision: keep this hold);
  - the list is not an array of uuid strings → "This event's co-referrer list is malformed. It is held for review."
- Example (1 KES, list [partner, admin2], tree admin1 → admin2 → partner): L1 partner 0.35, admin2 0.35; L2 admin2 0.15 (partner's backer), admin1 0.15 (admin2's backer). admin2 holds an L1 and an L2 share of one event, hence the uniqueness `(value_event_id, level, recipient_id)`.

## §13 REWARDS AND CASH REDEMPTION

Balance §5.4, contract §5.3 ("Payout …"), routes §6.7. Flow: legal name + KRA PIN + one destination (a change restarts the freeze and e-mails the member; KYC verification by another admin ends it early) → KYC verified → request in matured reward points → a second admin approves and pays (manual code or IntaSend) → 7-year `payout_tax_record`; a rejection refunds. Withholding stays 0 until the tax adviser confirms it; the company pays fees; suspended members cannot redeem.

## §14 SANCTIONS, APPEALS, DECAY

- Rule `score_decay` = `{decay_percent, period_days, vouch_grace_days}` is stored but applied by nothing. Any future use only flags for review; never auto-suspend.
- Flow: a member is flagged (`flag_member`, opens a sanction) → an admin other than the raiser decides it (`decide_sanction`) → suspension by an admin with a written reason (`suspend_member`; the raiser of the open sanction cannot suspend) → unmatured shares voided, matured shares kept, shares minted while suspended are voided → reactivation by an admin other than the suspender (`reactivate_member`), optionally reinstating the voids since the latest suspension.
- `backing` edges are not ended on suspension; the downline keeps its backer, and the suspended member earns nothing while suspended.

## §15 ABUSE MITIGATION AND WEBHOOK CONTRACTS

Controls (do not weaken):
- multi-accounts: `identity_signal` records only `email_verified`, `erpnext_contact_mapped`, `member_activated` and `skill_vouched` (CHECK in `20261023000000`); no device or bank signal is collected and nothing detects two members sharing a payout destination. KYC is a manual admin check (name + KRA PIN against the ID on iTax) recorded through `verify_payout_profile`; the KYC queue flags a KRA PIN used by several members (`pin_shared_with`);
- trading loops: the outside-party requirement for Options B/D/E;
- invitation passing: single-use 72 h hashed token bound to the invitee email;
- score-targeting: shares stay `accrued` for `reward_maturity.business_days` (default 10, max 12) Nairobi business days and are voided if the recipient is suspended or revoked first; plus dual sign-off of every value event, the outside-party requirement, attribution frozen at submission, the split holds, a payout approval by an admin who is not the requester, the per-payout, per-member-day and global-day caps, the pause switch, and the destination-change freeze with its e-mail;
- mass-invite farming: the suspension deduction exceeds the good-member reward;
- rejoining: append-only `joining_edge` (records who invited whom); there is no automated KYC alert on new accounts.

Webhook and CRM contract:
- Signature over the raw bytes before parsing, the `sent_at` window and the replay cache exactly as in §6.7; the database (`value_event_erpnext_deal_id_key`) is the idempotency authority, the replay cache fails open.
- Strict `erpnext_contact_id` actor match. Never fuzzy email matching and never `ALTER TABLE … DISABLE TRIGGER` inside an RPC (a past P0).
- Inbound payloads never set approver slots or any identity, approval or attribution field; the receiver ignores and logs them.
- The `erpnext_contact_id` mapping is unique per member and written only by `sync_member_crm_metadata` (worker, write-once, §5.3) or an owner-approved data fix.
- CRM provisioning (§6.7a) links only Frappe records tagged with the member's `custom_cygnite_member_id`, never an existing Contact found by e-mail or name (CRM staff merge duplicates); Leads carry no e-mail.

---

**END OF DIRECTIVE.** When in doubt: the ledger is append-only, the database is the authority, the client is untrusted, and Bun/Node/CI are the only highways.
