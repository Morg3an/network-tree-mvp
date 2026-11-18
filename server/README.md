# Network Tree gateway (`server/`)

Fastify + Drizzle gateway that will replace direct browser → PostgREST calls
and the Edge Functions (see the gateway plan). **Bun is the package manager;
Node 22 LTS is the runtime.** Never `npm`/`npx`; never commit a
`package-lock.json`. `bunfig.toml` carries the same supply-chain guards as
`frontend/` (text lockfile, 24 h `minimumReleaseAge`) — never weaken them.

## Rules every module follows

- **Ledger rules stay in SQL.** Handlers call the existing `SECURITY DEFINER`
  RPCs. No TypeScript copy of the balance formula, the sign-off state machine
  or share minting (AGENTS.md §5.4, plan risk R1).
- **Every user query runs inside `withUser()`** (`src/db/context.ts`): one
  transaction, `role = authenticated`, the verified JWT claims in
  `request.jwt.claims`, both transaction-local. RLS and `auth.uid()` then
  behave exactly as through PostgREST.
- **Never connect as `service_role`/`postgres`.** The API pool logs in as
  `api_authenticator` (NOINHERIT, member of `authenticated` only, no direct
  grants). The webhook pool logs in as `webhook_ingest`. `env.ts` refuses
  forbidden users and `server.ts` refuses to boot unless
  `assertRolePosture()` passes for both pools.
- **Authorization lives in the database.** The JWT gives identity only;
  admin status is `is_admin()` evaluated in the request transaction.
- **Every `/v1` route is declared with `defineRoute()`** (`src/http/route.ts`):
  an access level (`public` | `user` | `active` | `admin`), zod schemas for
  params/query/body/response, and optional rate-limit buckets. The app
  refuses to start if a `/v1` route lacks an access level, or a public route
  lacks an IP bucket. Handlers run their queries through `withAccess()`,
  which performs the access check inside the same transaction.

## Request pipeline

`onRequest`: CORS/preflight → `ip` bucket (300/min) → JWT verification
(every `/v1` path except `public` routes, including unknown paths) →
`user` bucket (120/min per auth id) + route buckets → handler
(`withAccess` → RPC) → error mapping → `onResponse` audit row.

- **Errors** use one envelope, `{ error: { code, message, request_id, retryable?, issues? } }`.
  SQLSTATEs map per the plan table; only `22023` passes the RPC's message
  through. Admin routes answer non-admins with the exact body of a missing route.
- **Audit** (`gateway_audit_log`, append-only, admin-readable): non-GET
  requests, admin routes, 401/403/429/5xx. Route pattern only, never the URL,
  query string, body or token.
- **Rate limits** live in Redis (fixed windows). Money and join buckets fail
  closed (503) when Redis is down; the others fail open and log.
  `RATE_LIMIT_MODE=monitor` logs instead of rejecting.
- **Client IP** is the socket address unless `TRUST_PROXY_CIDRS` names the
  load balancer.
- `GET /v1/openapi.json` is the generated OpenAPI 3.1 contract.

## Local run

```bash
bunx supabase start            # repo root; migrations + seed (sets role passwords)
docker run -d --name network-tree-redis -p 127.0.0.1:6380:6379 redis:7-alpine
cd server
cp .env.example .env
bun install
bun run build && set -a && . ./.env && set +a && bun run start   # → http://127.0.0.1:8787
bun run test                   # integration tests against the local stack
```

`GET /healthz` (process), `GET /readyz` (DB reachable), `GET /v1/me`
(Bearer token from GoTrue), `GET /v1/members` (admin),
`GET|POST /v1/opportunities`, `POST /v1/webhooks/erpnext/{opportunity,contact}`
(HMAC-signed), `GET /v1/openapi.json`.

## Outbox worker (second process)

```bash
set -a && . ./.env && set +a && bun run start:worker   # node dist/worker.js
```

The worker connects as `crm_worker`, claims `outbox_job` rows (several
instances may run), creates the member's Frappe Lead/Contact on first use and
the Opportunity for each submission, pushes standing to the Contact, and every
`RECONCILE_INTERVAL_SEC` records Converted Opportunities whose webhook was
missed. It needs `DATABASE_URL_WORKER` and the ERPNext integration user's
`ERPNEXT_URL` / `ERPNEXT_API_KEY` / `ERPNEXT_API_SECRET`; the gateway process
never holds those.

Before pointing a local worker at a real ERPNext site, park jobs that tests
left in the local queue, or it will create those test members in the CRM:

```sql
update outbox_job set status = 'dead', last_error = 'parked', lease_id = null, locked_until = null
 where status in ('pending', 'running');
```

ERPNext prerequisites (Frappe desk): unique Data custom fields
`custom_cygnite_member_id` (Lead, Contact) and `custom_cygnite_tracker_id`
(Opportunity); `custom_standing_score` / `custom_rating_badge` on Contact;
Opportunity Types *Qualified Referral*, *Client Engagement*, *Network
Introduction*, *Innovation Milestone*; a Webhook on Opportunity (`on_change`,
JSON body with `sent_at`, header `Content-Type: application/json`, Enable
Security). Set `ERPNEXT_WEBHOOK_SECRET` and `ERPNEXT_TIME_ZONE` (System
Settings → Time Zone) on the gateway.

## Hosted projects: role passwords

Migrations create `api_authenticator`, `webhook_ingest` and `crm_worker` **without
passwords** (no secrets in migrations; a passwordless role cannot log in over
TCP). After `bunx supabase db push`, set them once from the SQL editor as an
owner role, store them in your secret manager, and build `DATABASE_URL_API` /
`DATABASE_URL_INGEST` / `DATABASE_URL_WORKER` from them:

```sql
ALTER ROLE api_authenticator PASSWORD '<generated, ≥ 32 chars>';
ALTER ROLE webhook_ingest    PASSWORD '<generated, ≥ 32 chars>';
ALTER ROLE crm_worker        PASSWORD '<generated, ≥ 32 chars>';
```

Use a session-mode or direct connection, or the transaction-mode pooler —
`withUser` only uses transaction-local settings, so all three are safe.

## Drizzle

Drizzle is the transaction and SQL-template layer. Migrations stay in
`supabase/migrations/` (AGENTS.md §5.1); never run `drizzle-kit generate` or
`push` here. Table-type introspection was tried and dropped in Phase 1:
`drizzle-kit pull` 0.31.11 emits TypeScript that does not compile for this
schema (`auth.users` references and an `auth` check constraint). RPC
payloads are validated with zod at the module boundary instead.
