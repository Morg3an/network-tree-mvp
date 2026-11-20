// frontend/src/lib/schema-parity.test.ts
//
// MOCK-TO-LIVE SCHEMA PARITY GUARD (VITE_USE_MOCK_DATA toggle, AGENTS.md §8).
//
// The mock engine's `supabase.*` projections (mock-supabase-client.ts) must
// mirror the live PostgreSQL schema so flipping VITE_USE_MOCK_DATA to false
// requires ZERO component changes. This test derives the live column set from
// the actual SQL migrations (the schema of record for local and hosted
// Supabase) and compares it, column by column, against what the mock client
// really emits, exercised through the same query/insert/RPC paths the
// frontend hooks use.
//
// Failing this test means a migration changed or added columns without the
// mock projection being updated — fix src/lib/mock-supabase-client.ts (and
// mock-data-engine.ts) before touching components.

import { describe, expect, it, beforeAll } from "vitest";
import { readFileSync, readdirSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { join } from "node:path";
import { mockSupabase } from "./mock-supabase-client";
import { mockStore, SEED_USERS } from "./mock-data-engine";
import { POLICY_VERSION } from "./policies";

/* -------------------------------------------------------------------------- */
/* 1. Live schema: columns per table, derived from the migration SQL           */
/* -------------------------------------------------------------------------- */

const REPO_ROOT = fileURLToPath(new URL("../../../", import.meta.url));
const MIGRATIONS_DIR = join(REPO_ROOT, "supabase", "migrations");

type LiveTables = Record<string, Set<string>>;

/**
 * Parses the migration SQL of record and returns the live columns of each
 * tracked table. Handles: CREATE TABLE blocks (skipping constraints), later
 * `ALTER TABLE ... ADD COLUMN [IF NOT EXISTS]`, and `DROP COLUMN`.
 */
function extractLiveColumns(tableNames: readonly string[]): LiveTables {
  // Apply migrations in lexicographic order = chronological order (prefixes).
  const files = readdirSync(MIGRATIONS_DIR)
    .filter((f) => f.endsWith(".sql"))
    .sort();

  const tables: LiveTables = {};
  const tracked = new Set(tableNames);

  for (const file of files) {
    const sql = readFileSync(join(MIGRATIONS_DIR, file), "utf8");
    // Strip comments BEFORE splitting on ';' — comments can contain semicolons
    // and would otherwise slice a CREATE TABLE block in half.
    const cleanSql = sql
      .split("\n")
      .map((line) => line.replace(/--.*$/, ""))
      .join("\n");
    for (const statement of cleanSql.split(";")) {
      const clean = statement;

      // CREATE TABLE [IF NOT EXISTS] public.<name> ( <block> )
      // Names may be quoted (e.g. public."group") — capture and strip quotes.
      const createMatch = clean.match(
        /CREATE\s+TABLE\s+(?:IF\s+NOT\s+EXISTS\s+)?public\.((?:"?\w+"?))\s*\(/i,
      );
      if (createMatch) {
        const name = createMatch[1]!.replaceAll('"', "");
        if (!tracked.has(name)) continue;
        const block = balancedBlock(createMatch.index, clean) ?? "";
        const cols = blockColumns(block);
        const set = (tables[name] ??= new Set<string>());
        cols.forEach((c) => set.add(c));
        continue;
      }

      // ALTER TABLE public.<name> ... ADD COLUMN [IF NOT EXISTS] <col>
      const alterMatch = clean.match(
        /ALTER\s+TABLE\s+(?:ONLY\s+)?public\.("?\w+"?)\b/i,
      );
      if (alterMatch && tracked.has(alterMatch[1]!.replaceAll('"', ""))) {
        const name = alterMatch[1]!.replaceAll('"', "");
        const addCol = clean.match(
          /ADD\s+COLUMN\s+(?:IF\s+NOT\s+EXISTS\s+)?(\w+)/i,
        );
        const dropCol = clean.match(
          /DROP\s+COLUMN\s+(?:IF\s+EXISTS\s+)?(\w+)/i,
        );
        const set = (tables[name] ??= new Set<string>());
        if (addCol) set.add(addCol[1]!);
        if (dropCol) set.delete(dropCol[1]!);
      }
    }
  }
  return tables;
}

/** Returns the parenthesized block starting at `fromIdx`. */
function balancedBlock(fromIdx: number, statement: string): string | null {
  const idx = statement.indexOf("(", fromIdx);
  if (idx < 0) return null;
  let depth = 0;
  for (let i = idx; i < statement.length; i++) {
    if (statement[i] === "(") depth++;
    else if (statement[i] === ")") {
      depth--;
      if (depth === 0) return statement.slice(idx + 1, i);
    }
  }
  return null;
}

/** Top-level column names inside a CREATE TABLE block (ignores constraints). */
function blockColumns(block: string): string[] {
  const cols: string[] = [];
  // Strip line comments first, then split on commas at paren depth 0.
  const cleaned = block
    .split("\n")
    .map((line) => line.replace(/--.*$/, ""))
    .join("\n");
  let depth = 0;
  let current = "";
  const parts: string[] = [];
  for (const ch of cleaned) {
    if (ch === "(") depth++;
    else if (ch === ")") depth--;
    if (ch === "," && depth === 0) {
      parts.push(current);
      current = "";
    } else {
      current += ch;
    }
  }
  parts.push(current);

  for (const part of parts) {
    const name = part.trim().split(/\s+/)[0];
    if (!name) continue;
    if (
      /^(constraint|unique|primary|foreign|check|exclude|like|include)$/i.test(
        name,
      )
    ) {
      continue;
    }
    cols.push(name.toLowerCase());
  }
  return cols;
}

/* -------------------------------------------------------------------------- */
/* 2. Mock shapes: what the mock client ACTUALLY emits per table               */
/* -------------------------------------------------------------------------- */

const TEST_AS_ADMIN = SEED_USERS[0]; // Admin Approver One (admin, active)

async function shapeFromSelect(table: string): Promise<string[]> {
  const { data } = await mockSupabase.from(table).select("*");
  return Object.keys((data as Record<string, unknown>[])[0] ?? {});
}

async function shapeFromInsert(
  table: string,
  values: Record<string, unknown>,
): Promise<string[]> {
  const { data } = await mockSupabase
    .from(table)
    .insert(values as never)
    .select();
  return Object.keys((data as Record<string, unknown>[])[0] ?? {});
}

async function mockProjectionShapes(): Promise<Record<string, string[]>> {
  // Sign in as an admin so RLS-shaped filters (identity_signal, invitation…)
  // behave for reads and admin-granted mutations.
  mockStore.reset();
  mockStore.setCurrentUser(TEST_AS_ADMIN);

  const shapes: Record<string, string[]> = {};
  shapes["member"] = await shapeFromSelect("member");
  shapes["value_event"] = await shapeFromSelect("value_event");
  shapes["value_event_approval"] = await shapeFromSelect(
    "value_event_approval",
  );
  shapes["reward_share"] = await shapeFromSelect("reward_share");
  shapes["rule_config"] = await shapeFromSelect("rule_config");
  shapes["identity_signal"] = await shapeFromSelect("identity_signal");

  // Empty until a mutation exercises them — create through the real paths.
  shapes["opportunity_tracker"] = await shapeFromInsert("opportunity_tracker", {
    member_id: TEST_AS_ADMIN.member_id,
    opportunity_type: "B",
    title: "Parity guard opportunity",
    estimated_value: 1000,
    currency: "KES",
    notes: null,
    referred_by_contact_ids: [],
    status: "Submitted",
  });

  // request_redemption needs liquid standing: redeem as the Partner seed
  // (10,500 KES standing), above the seeded min_points (500). A failed RPC
  // silently yields no rows, so assert success to keep the failure legible.
  const partnerSeed = SEED_USERS.find(
    (u) => u.email === "partner@networktree.io",
  );
  if (!partnerSeed)
    throw new Error("partner@networktree.io missing from SEED_USERS");
  mockStore.setCurrentUser(partnerSeed);
  const redemptionRpc = await mockSupabase.rpc("request_redemption", {
    request_amount: 1000,
    currency_code: null,
  });
  const redemptionError = (redemptionRpc as { error: unknown }).error;
  expect(
    redemptionError,
    "request_redemption RPC failed while building the mock shape",
  ).toBeNull();
  shapes["redemption_request"] = await shapeFromSelect("redemption_request");

  // Payout tables (migration 20261118000000): the Partner's seeded profile and
  // destination, then a second admin approves and pays the request above so
  // the admin-only tax record has a row.
  shapes["member_payout_profile"] = await shapeFromSelect(
    "member_payout_profile",
  );
  shapes["payout_destination"] = await shapeFromSelect("payout_destination");
  const requestId = (redemptionRpc as { data: { request_id: string } }).data
    .request_id;
  mockStore.setCurrentUser(TEST_AS_ADMIN ?? null);
  for (const [status, ref] of [
    ["processing", null],
    ["paid", "PARITY0001"],
  ] as const) {
    const decision = await mockSupabase.rpc("process_redemption_request", {
      p_request_id: requestId,
      p_status: status,
      p_reason: null,
      p_payment_reference: ref,
    });
    expect(
      (decision as { error: unknown }).error,
      `process_redemption_request(${status}) failed while building the mock shape`,
    ).toBeNull();
  }
  shapes["payout_tax_record"] = await shapeFromSelect("payout_tax_record");
  mockStore.setCurrentUser(partnerSeed);

  // Stage 2 (migration 20261119000000): a second request, approved, then
  // sent through the mock IntaSend so the admin-only attempt table has a row.
  const second = await mockSupabase.rpc("request_redemption", {
    request_amount: 1000,
    currency_code: null,
  });
  expect((second as { error: unknown }).error).toBeNull();
  const secondId = (second as { data: { request_id: string } }).data.request_id;
  mockStore.setCurrentUser(TEST_AS_ADMIN ?? null);
  for (const [fn, args] of [
    [
      "process_redemption_request",
      {
        p_request_id: secondId,
        p_status: "processing",
        p_reason: null,
        p_payment_reference: null,
      },
    ],
    ["dispatch_payout", { p_request_id: secondId, p_bank_code: null }],
  ] as const) {
    const res = await mockSupabase.rpc(fn, args);
    expect(
      (res as { error: unknown }).error,
      `${fn} failed while building the mock shape`,
    ).toBeNull();
  }
  shapes["payout_attempt"] = await shapeFromSelect("payout_attempt");
  mockStore.setCurrentUser(partnerSeed);

  // Phase 1b tables (migration 20261102000000): the catalogue plus a live
  // join request so the membership projection has rows to derive from.
  shapes["group"] = await shapeFromSelect("group");
  const joinRpc = await mockSupabase.rpc("request_to_join_group", {
    p_group_id: "c1111111-1111-4111-c111-111111111111",
  });
  const joinError = (joinRpc as { error: unknown }).error;
  expect(
    joinError,
    "request_to_join_group RPC failed while building the mock shape",
  ).toBeNull();
  shapes["group_membership"] = await shapeFromSelect("group_membership");

  mockStore.setCurrentUser(TEST_AS_ADMIN);
  const invitationRpc = await mockSupabase.rpc("create_invitation", {
    p_email: "parity-guard@example.io",
  });
  const invitationError = (invitationRpc as { error: unknown }).error;
  expect(
    invitationError,
    "create_invitation RPC failed while building the mock shape",
  ).toBeNull();
  shapes["invitation"] = await shapeFromSelect("invitation");

  // member_consent (20261120000000): a mock signup records the rows.
  const signup = await mockSupabase.auth.signUp({
    email: "parity-consent@example.io",
    password: "parity-guard-passphrase",
    options: {
      data: {
        signup: {
          policy_version: POLICY_VERSION,
          full_name: "Parity Consent",
          accepted: {
            terms: true,
            privacy: true,
            reward_rules: true,
            acceptable_use: true,
            age_18: true,
          },
          marketing_email: false,
        },
      },
    },
  });
  expect(
    signup.error,
    "mock signUp failed while building the mock shape",
  ).toBeNull();
  shapes["member_consent"] = await shapeFromSelect("member_consent");
  return shapes;
}

/* -------------------------------------------------------------------------- */
/* 3. The parity assertions                                                    */
/* -------------------------------------------------------------------------- */

/** Tables the UI reads through supabase.* — a new migration on these MUST be
 *  mirrored into the mock before components can toggle to live data. */
const TRACKED_TABLES = [
  "member",
  "value_event",
  "value_event_approval",
  "reward_share",
  "opportunity_tracker",
  "redemption_request",
  "identity_signal",
  "invitation",
  "group",
  "group_membership",
  "member_payout_profile",
  "payout_destination",
  "payout_tax_record",
  "payout_attempt",
  "member_consent",
  "rule_config",
] as const;

/**
 * Deliberate mock-only projection keys, each with a documented reason. A new
 * phantom column is drift, not convenience — add the live column to the mock
 * instead, unless it is genuinely unrepresentable, then justify it here.
 */
const ALLOWED_PHASENTOM_COLUMNS: Record<string, string[]> = {
  // Synthetic id for rows back by non-uuid keys (identity_signal upserts).
  identity_signal: ["id"],
};

let liveColumns: LiveTables;
let mockShapes: Record<string, string[]>;

beforeAll(async () => {
  liveColumns = extractLiveColumns(TRACKED_TABLES);
  mockShapes = await mockProjectionShapes();
});

describe("mock-to-live schema parity (VITE_USE_MOCK_DATA toggle)", () => {
  it("derives live columns for every tracked table from the migrations", () => {
    for (const table of TRACKED_TABLES) {
      const cols = liveColumns[table];
      expect(
        cols,
        `table public.${table} not found in migrations`,
      ).toBeDefined();
      expect(
        cols!.size,
        `table public.${table} parsed with zero columns`,
      ).toBeGreaterThan(0);
    }
  });

  it("exposes mock projections mirroring the live columns exactly", async () => {
    for (const table of TRACKED_TABLES) {
      const live = [...liveColumns[table]!];
      const mock = mockShapes[table] ?? [];
      const missing = live.filter((c) => !mock.includes(c));
      expect(
        missing,
        `mock projection of "${table}" is missing live columns — update mock-supabase-client.ts so toggling VITE_USE_MOCK_DATA=false needs no component changes`,
      ).toEqual([]);
      const allowed = ALLOWED_PHASENTOM_COLUMNS[table] ?? [];
      const phantoms = mock.filter(
        (c) => !live.includes(c) && !allowed.includes(c),
      );
      expect(
        phantoms,
        `mock projection of "${table}" exposes columns that do not exist live — remove them from the projection`,
      ).toEqual([]);
    }
  });
});
