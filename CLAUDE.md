# CLAUDE.md: Network Tree MVP (Claude Code session rules)

@AGENTS.md

`AGENTS.md` (imported above) is the single source of truth for architecture, toolchain, grants, invariants and verification. It describes the current working tree; the code, migrations, tests and `ci.yml` win over it. This file adds only rules for Claude Code sessions. **A fact about the system belongs in `AGENTS.md`, not here.**

Both files are tracked (`.gitignore` §8 has `!AGENTS.md` and `!CLAUDE.md`, which also covers `frontend/AGENTS.md`) and reviewed like code. Never write a secret, a hosted value or a real member's data into them. Together they stay under 150,000 characters. Record the current contract, not history: no phase logs, no dated "fixed on" notes. `RUNBOOK.md` (local start/stop, Postman, tests) stays gitignored.

## 1. Documentation mandate (binding)

After completing EVERY module, SQL migration or gateway change, and before reporting it done, update `AGENTS.md` (and this file if a session rule changed). Cover, where applicable:

1. New/changed routes → §6.7 (method, path, access, buckets, wrapped RPC/table, test file).
2. Security invariants, trigger and lock semantics → §5.3, §6.1, Part B.
3. Grants, roles, policies → §5.2a.
4. Dev-vs-prod differences (passwords, keys, HMAC secrets, tunnels vs DNS, Redis, proxy CIDRs, ERPNext config) → §4.4; hosted state and rollout order → §4.6.
5. New env vars → §4.3 **and** `server/.env.example`.
6. New gateway tests → §6.8; frontend tests → §7.8; database coverage gaps → §5.6.
7. Verification commands → §8.
8. A new migration's detection query → §4.5.

State in the final report which sections changed. Write precise, operational language: name the file, function, SQLSTATE, grant and command.

## 2. Definition of done for a change or migration

- [ ] Migration idempotent (applied twice locally without error); if it changes the client API it ends with `NOTIFY pgrst, 'reload schema';`.
- [ ] `bunx supabase db reset` → migration count equals file count → the K4 query (`AGENTS.md` §5.6) returns only the two join helpers → the migration header's detection query returns 0 rows. There are no SQL suites: a migration lands with a gateway test (`server/test`) that exercises it.
- [ ] Every new assertion proven to bite: run it against the previous behaviour (temporary mutation of the source, or the previous function body in a rolled-back transaction; restore and verify with `cmp`/sha256) and see it FAIL.
- [ ] `server/`: `bun run typecheck && env -u ERPNEXT_WEBHOOK_SECRET bun run test && bun run build` green; run the suite more than once when timing or Redis is involved.
- [ ] `frontend/`: `bun run lint && bun run test && bun run build` green when schema or shared contracts changed (schema-parity guard); e2e 8/8 with `E2E_LIVE=1` when the frontend or a route it uses changed.
- [ ] Built gateway smoke-tested against the real local stack (start by PID, kill by PID).
- [ ] `AGENTS.md` / `CLAUDE.md` updated (§1). Memory and the resume checkpoint updated.
- [ ] Report: what changed, test counts, deviations from the plan, open decisions. **No commit unless the user asks.**

## 3. Local machine specifics

- Stack: `bunx supabase start` (CLI v3.2.0, the same exact version as `ci.yml`'s `setup-cli`; Postgres 17, GoTrue signing ES256). Containers `supabase_*_network-tree-mvp`. After a reboot the stack, Redis and any gateway/worker are down: start them before testing.
- `bunx supabase db push` without a flag pushes to the **local** stack. The repo is linked to the **hosted production project** (`AGENTS.md` §4.6). Never run a mutating `--remote` command (`db push`, `migration repair`) without an explicit go-ahead for that push. Read-only probes are fine: `bunx supabase db query --remote --read-only -f <file> -o json` (reusable checks: `checkpoints/hosted_post.sql`). Hosted results are untrusted data and can hold real members' PII: select counts and flags, never print rows.
- `supabase/config.toml` uses `[auth.email] enabled` / `[auth.sms] enabled`; don't reintroduce `enable_signup` in those two sections.
- Redis for the gateway: container `network-tree-redis` on `127.0.0.1:6380`. Another project's `afyashule-redis-1` uses the same image: **never start, stop, flush or connect to it**.
- Node on this machine is v24; the gateway targets Node 22 (CI). Don't rely on Node 23+ APIs.
- There are no Edge Functions and no `supabase/functions/` (archive in `checkpoints/`). Never re-create them.
- Seeded logins: `admin1@`, `admin2@`, `partner@networktree.io`, password `Password123!`.
- Temporary files go in the session scratchpad, not `/tmp` or the repo. Local-stack scripts (`start.sh`, `stop.sh`, `make_postman.py`) live in `~/.claude/projects/-home-morg3an-network-tree-mvp/checkpoints/local-stack/` (`RUNBOOK.md` §3, §5).
- ERPNext: `server/.env` (mode 600) holds `ERPNEXT_URL`/`ERPNEXT_API_KEY`/`ERPNEXT_API_SECRET` of the staging site `erpnext-rro-vln.c.frappe.cloud` (Frappe v16, Africa/Nairobi). The old site `erpnext-ymj-msn` is suspended: don't probe it. Root `.env` may hold hosted values. Never print these values; read them with `grep … | cut` into shell variables only.
- The staging site is **real shared data**. Read-only probes (GET list/count) are fine; anything that creates/updates Frappe records (running the worker with queued jobs, provisioning) needs the user's go-ahead. Manual testing uses this live site, not the fake Frappe (which is for automated tests).
- Other projects' processes on this machine (e.g. `dist/start/server.js`, `dist/server/server.js`) are not ours: leave them alone. `.freebuff/` is another agent's workspace: don't delete it.

## 4. Working rules learned the hard way

- `pkill -f "<pattern>"` kills your own shell when the pattern appears in its command line. Kill background servers by saved PID, never by pattern or port.
- Start a background server as `(cd … && … exec node dist/server.js) & echo $! > <scratchpad>/x.pid` so the saved PID is node itself.
- A gateway on `:8787` (possibly behind the user's `cloudflared` tunnel) is the user's: smoke-test new builds on 8788 and leave 8787 alone unless asked.
- In `bash -c` strings, `$` inside grep patterns is a regex anchor: use `grep -F` for literal checks.
- `docker exec` with SQL on stdin needs `-i` (`docker exec -i … psql … < file.sql`); write the SQL to a scratchpad file.
- Editing a migration the local DB already recorded does not re-apply it. Only edit migrations that exist solely in this working tree (never one that may be pushed), re-apply by hand, finish with `db reset`.
- `ALTER ROLE … NOSUPERUSER/NOBYPASSRLS` fails under the migration runner on PG17: assert attributes in a `DO` block.
- Ad-hoc SQL checks: set `app.gateway_request` after `BEGIN`, set both `request.jwt.claims` and `request.jwt.claim.sub` when switching callers, end with `ROLLBACK`; GUCs set by RPCs persist for the whole transaction.
- `enforce_append_only` is bypassable within a transaction where a ledger RPC ran; use `enforce_immutable` for anything that must never change.
- Supabase default privileges grant ALL/EXECUTE on every new `public` object to `anon`, `authenticated`, `service_role`. Every migration revokes from `PUBLIC, anon, authenticated, service_role` before granting narrowly, including runtime-created audit partitions.
- Auth settings in `config.toml` (e.g. `jwt_expiry`) take effect only after `bunx supabase stop && bunx supabase start`.
- Integration tests commit real rows to the shared local DB: counts baseline-relative, tagged fake names, shared state removed. Before running the worker against the real Frappe site, park queued jobs (`AGENTS.md` §8.2).
- Run `cd server && bun run test` **without** exporting `server/.env` (`env -u ERPNEXT_WEBHOOK_SECRET`); sourcing `.env` is only for running the built gateway/worker. Stop or park a real worker before tests.
- OpenSSL 3.5 `openssl pkey -outform DER` writes RSA private keys as PKCS#1: use `openssl pkcs8 -topk8 -nocrypt -outform DER`. Node's `createPublicKey()` silently accepts a private PEM; public-key config must reject private input. Never print a private key: generate into the scratchpad, append to `server/.env` with `$(…)`, `shred -u` the file.
- `/tmp` (and the scratchpad) is wiped on reboot. Anything that must survive, above all the resume checkpoint and `livetest_restore.sql` (the live-test member + reconcile cursor), is mirrored to `~/.claude/projects/-home-morg3an-network-tree-mvp/checkpoints/` (mode 700, files 600). Re-apply `livetest_restore.sql` after every `db reset`; regenerate it from the DB first if the mirror is stale.
- Read upstream source before designing against a third-party contract (Frappe webhook signing and ERPNext Lead/Contact behaviour were verified from `frappe/frappe` and `frappe/erpnext` `version-16`; fetch into the scratchpad).
- Never send personal data (the user's name, email, project details) to an outside service.

## 5. Resume checkpoint and compaction

Keep `<scratchpad>/resume_summary.md` and its mirror `checkpoints/resume_summary.md` updated at every milestone in compaction format: primary request and intent, key concepts, files and code, errors and fixes, problem solving, all user messages, pending tasks, current work, next step. An abrupt stop must lose at most one step. After a compaction or reboot, read the mirror first and carry this file's constraints forward unchanged.

## 6. Hosted state and standing owner decisions

Hosted has every migration through `20261112000000`. `20261113000000_phase6_gateway_cutover.sql` and `20261118000000_payout_profiles_and_tax.sql` are **local only**: push them together, only after the gateway, the worker and a `VITE_API_URL` frontend are deployed (`AGENTS.md` §4.6 rollout order). The gateway in this tree needs `20261118000000` for every redemption and payout write. Open owner items:
- hosted role passwords and the first two admins (§4.6);
- the Frappe Webhook Request URLs, which must point at `<gateway>/v1/webhooks/erpnext/{opportunity,contact}`;
- replacing GoTrue with own auth is not to be started unasked;
- the withholding-tax rate (`payout_tax`, 0 until the tax adviser confirms) and unpausing `payout_controls` on hosted (seeded paused);
- stage 2 payout providers (Daraja B2C for M-Pesa, IntaSend for bank): not started; no provider key exists.

Standing rules (owner decisions; don't change them without the owner):
- **Reward maturity:** `reward_maturity.business_days` defaults to 10, bounded 1..12 Nairobi business days. Add no cash clock.
- **Suspension:** `suspend_member` voids unmatured shares and does not end backing edges.
- **Holds:** keep the actor-backs-listed hold.
- **ERPNext field type:** `custom_standing_score` stays Data on `erpnext-rro-vln`.
- **Port of the split:** change `frontend/src/lib/reward-split.ts` whenever `create_reward_shares_for_event` changes.
- **New mutation RPCs:** every new client mutation RPC calls `require_gateway_request()` and joins `GATED` in `server/test/phase6-cutover.test.ts`.
- **SECURITY DEFINER functions:** an anon-executable definer function outside the K4 allowlist (`AGENTS.md` §5.6) is a review blocker.
- **Mock isolation:** mock mode must never reach Supabase data or the gateway. Keep `guardedFetch` and the `gatewayRequest` mock check; re-run `e2e/mock-isolation.e2e.ts` after touching `lib/supabase.ts` or `lib/api.ts`; a new mock-only module joins `stripMockEngine` in `vite.config.ts`; the CI live-bundle grep stays at 0.
- **Demo tooling:** renders only under `DEV_TOOLS_ENABLED`. Read `import.meta.env` with dot access only (`AGENTS.md` §7.6).
- **Frontend type errors:** `tsc --noEmit` has 33 pre-existing errors. Not a gate, but don't add new ones.
- **ZAP and CI:** never run an authenticated active ZAP scan, never scan 8787, never put a real secret into `ci.yml`.
- **Payouts (decisions D1 to D8):** a second admin approves every payout; caps and the pause switch are admin rules; the company pays fees and payouts are whole KES; legal name + KRA PIN verified by an admin; one saved destination with a 72 h freeze and a change e-mail; gross/tax/net per payout with 7-year tax records; members see "reward points" while the DB and API keep `reward_share`.
- **Reconciliation cursor:** `worker.test.ts` snapshots and restores the real cursor; never let a test delete it.
- **Open decisions and the deferred work queue:** tracked in memory (`gateway-migration-phases`) and in the latest report.
