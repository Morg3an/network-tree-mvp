import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { sql } from "drizzle-orm";
import { assertRolePosture, createPools, type Pools } from "../src/db/pools.js";
import { firstRow, withUser, type Principal } from "../src/db/context.js";
import { PERSONAS, testEnv } from "./helpers.js";

let pools: Pools;

const principal = (authId: string): Principal => ({
  authId,
  claims: { sub: authId, role: "authenticated", aud: "authenticated" },
});

beforeAll(() => {
  pools = createPools(testEnv());
});
afterAll(async () => {
  await pools.close();
});

describe("role posture (risk R2)", () => {
  it("api pool is api_authenticator: NOINHERIT, no bypass, member of anon + authenticated only", async () => {
    await expect(assertRolePosture(pools.raw.api, "api_authenticator", ["anon", "authenticated"])).resolves.toBeUndefined();
  });

  it("ingest pool is webhook_ingest with no memberships", async () => {
    await expect(assertRolePosture(pools.raw.ingest, "webhook_ingest", [])).resolves.toBeUndefined();
  });

  it("posture check fails when the expectation differs", async () => {
    await expect(assertRolePosture(pools.raw.api, "webhook_ingest", [])).rejects.toThrow(/posture check failed/);
  });
});

describe("queries without request context fail closed", () => {
  it.each(["public.member", "public.value_event", "public.reward_share", "public.my_rewards"])(
    "api_authenticator cannot read %s directly",
    async (table) => {
      await expect(pools.raw.api.query(`select 1 from ${table} limit 1`)).rejects.toMatchObject({ code: "42501" });
    },
  );

  it("api_authenticator cannot call ledger RPCs directly", async () => {
    await expect(pools.raw.api.query("select public.is_admin()")).rejects.toMatchObject({ code: "42501" });
  });

  it("webhook_ingest cannot read the ledger", async () => {
    await expect(pools.raw.ingest.query("select 1 from public.member limit 1")).rejects.toMatchObject({
      code: "42501",
    });
  });
});

describe("withUser", () => {
  it("runs as authenticated with the caller's auth.uid()", async () => {
    const row = await withUser(pools.api, principal(PERSONAS.partner.authId), async (tx) =>
      firstRow<{ who: string; uid: string }>(await tx.execute(sql`select current_user::text as who, auth.uid()::text as uid`)),
    );
    expect(row).toEqual({ who: "authenticated", uid: PERSONAS.partner.authId });
  });

  it("RLS applies: the partner sees only their own member row", async () => {
    const rows = await withUser(pools.api, principal(PERSONAS.partner.authId), async (tx) =>
      (await tx.execute(sql`select auth_id::text from public.member`)).rows,
    );
    expect(rows).toEqual([{ auth_id: PERSONAS.partner.authId }]);
  });

  it("settings never leak between pooled requests (risk R3)", async () => {
    const ids = Object.values(PERSONAS).map((p) => p.authId);
    // 60 interleaved transactions over a 10-connection pool.
    const results = await Promise.all(
      Array.from({ length: 60 }, (_, i) => {
        const id = ids[i % ids.length]!;
        return withUser(pools.api, principal(id), async (tx) => {
          await tx.execute(sql`select pg_sleep(0.005)`);
          const r = firstRow<{ uid: string }>(await tx.execute(sql`select auth.uid()::text as uid`));
          return { expected: id, got: r?.uid };
        });
      }),
    );
    for (const r of results) expect(r.got).toBe(r.expected);

    // After the transactions, every pooled connection is back to the bare login role.
    const after = await Promise.all(
      Array.from({ length: 20 }, () =>
        pools.raw.api.query<{ who: string; claims: string | null }>(
          "select current_user::text as who, nullif(current_setting('request.jwt.claims', true), '') as claims",
        ),
      ),
    );
    for (const r of after) expect(r.rows[0]).toEqual({ who: "api_authenticator", claims: null });
  });

  it("a stale session-level claim.sub cannot override the verified caller", async () => {
    const client = await pools.raw.api.connect();
    try {
      // Simulate a polluted pooled connection.
      await client.query("select set_config('request.jwt.claim.sub', $1, false)", [PERSONAS.admin1.authId]);
      const db = (await import("drizzle-orm/node-postgres")).drizzle({ client });
      const uid = await withUser(db as never, principal(PERSONAS.partner.authId), async (tx) =>
        firstRow<{ uid: string }>(await tx.execute(sql`select auth.uid()::text as uid`))?.uid,
      );
      expect(uid).toBe(PERSONAS.partner.authId);
    } finally {
      await client.query("select set_config('request.jwt.claim.sub', '', false)");
      client.release();
    }
  });

  it("rolls back and resets context when the callback throws", async () => {
    await expect(
      withUser(pools.api, principal(PERSONAS.partner.authId), async () => {
        throw new Error("boom");
      }),
    ).rejects.toThrow("boom");
    const r = await pools.raw.api.query<{ who: string }>("select current_user::text as who");
    expect(r.rows[0]?.who).toBe("api_authenticator");
  });
});
