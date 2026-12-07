# Network Tree

Network Tree is Cygnite Africa's referral ledger. A member brings in a business
opportunity. The deal is worked in ERPNext. When it closes and two people sign it
off, the members who made the introduction earn reward points. They can cash those
points out to M-Pesa or a bank account.

Nobody earns anything for signing people up. Points come only from real deals
with an outside party. Most of the rules in this repo exist to keep it that way.

## How the pieces fit

```
browser ──► Supabase Auth (sign-in only)
   │
   └──────► gateway (server/) ──► Postgres (Supabase) ◄── worker (server/)
                  ▲                                          │
                  └──── signed webhooks ──── ERPNext ◄───────┘
```

- **frontend/** is a TanStack Start app (React 19, Tailwind v4). It signs in
  through Supabase Auth and sends every data call to the gateway.
- **server/** holds the gateway (Fastify on Node 22) and a separate worker
  process. The gateway checks the token, applies rate limits and calls the
  database. The worker drains an outbox: it creates records in ERPNext, writes
  standing back to it, sends invitation and payout e-mails and picks up
  converted deals that a webhook missed.
- **supabase/** holds the migrations. The ledger rules live there, in SQL:
  dual sign-off, the reward split, the balance, payout limits. The gateway
  holds no copy of them.
- **ERPNext** is the CRM. It reports deal outcomes through signed webhooks and
  never writes to the ledger directly.

## Repository layout

| Path | What it is |
|---|---|
| `frontend/` | Web app, its own Bun package |
| `server/` | Gateway and worker, its own Bun package |
| `supabase/migrations/` | The schema of record |
| `supabase/seed.sql` | Local dev accounts and fixtures (never run on hosted) |
| `.github/workflows/ci.yml` | The only CI workflow |
| `AGENTS.md` | Architecture, rules and contracts in full |

There is no root `package.json`. Each package installs and runs on its own.

## Requirements

- Docker (for the local Supabase stack and Redis)
- Bun 1.4.x, the only package manager (no npm, yarn or pnpm)
- Node 22.12 or newer, the gateway's runtime
- Supabase CLI 3.2.0, run through `bunx supabase`

## Running it locally

1. Start the database stack and Redis:

   ```bash
   bunx supabase start
   docker run -d --name network-tree-redis -p 127.0.0.1:6380:6379 redis:7-alpine
   ```

   Redis runs on 6380 here, not 6379.

2. Build and start the gateway on port 8787:

   ```bash
   cd server
   cp .env.example .env        # local defaults; fill in the rest as needed
   bun install --frozen-lockfile
   bun run build
   set -a; . ./.env; set +a
   bun run start               # bun run start:worker in a second terminal
   ```

   The worker is optional for most local work. Never point it at a shared
   ERPNext site without parking queued jobs first (`AGENTS.md` section 8.2).

3. Start the frontend:

   ```bash
   cd frontend
   cp .env.example .env        # add VITE_API_URL=http://127.0.0.1:8787 for live data
   bun install --frozen-lockfile
   bun run dev                 # http://localhost:8080
   ```

   The dev server can run against an in-memory mock of the database, so the UI
   works without the gateway. The persona switcher in the corner swaps between
   mock and live.

The seed creates three accounts: `admin1@networktree.io`,
`admin2@networktree.io` and `partner@networktree.io`. Their shared dev password
is in `supabase/seed.sql`.

## Tests

```bash
# gateway: integration tests against the real local stack and Redis
cd server && bun run typecheck && env -u ERPNEXT_WEBHOOK_SECRET bun run test && bun run build

# frontend: lint, unit tests (including the mock/schema parity guard), build
cd frontend && bun run lint && bun run test && bun run build
```

The browser tests run against a built frontend and a gateway on 8788. The
steps are in `AGENTS.md` section 8.2. CI runs all of the above on a fresh stack
for every pull request.

## A few rules before you change anything

- Ledger tables are append-only. New facts are new rows.
- Business rules belong in SQL. A route calls a database function and passes
  the result through.
- Every client write goes through the gateway. The database refuses the same
  call when it arrives any other way.
- One admin can't move value alone. Value events need two signatures, and
  payouts need an admin who isn't the requester.
- No secrets in `VITE_*` variables, in tracked files or in CI.

`AGENTS.md` explains why each of these exists. Read it before your first change.

## Where things stand

- The gateway, the worker and the frontend's move onto them are built and
  tested locally.
- Payouts work end to end as a manual flow. An admin sends the money and
  records the transaction code. Optionally, an admin can instead send it
  through IntaSend, which covers both M-Pesa and bank transfers. This has been
  tested against IntaSend's sandbox only.
- The hosted rollout follows a fixed order: deploy first, then push the last
  three migrations. It is written down in `AGENTS.md` section 4.6.

## Further reading

- `AGENTS.md`: architecture, database, routes, tests and the ledger rules
- `server/README.md`: gateway operator notes
- `frontend/AGENTS.md`: frontend-specific rules
- `CLAUDE.md`: rules for AI coding sessions in this repo
