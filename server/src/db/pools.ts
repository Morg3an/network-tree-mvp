import pg from "pg";
import { drizzle, type NodePgDatabase } from "drizzle-orm/node-postgres";
import type { Env } from "../env.js";

export type Db = NodePgDatabase<Record<string, never>>;
export type Tx = Parameters<Parameters<Db["transaction"]>[0]>[0];

export interface Pools {
  /** api_authenticator: every user request, always inside withUser(). */
  api: Db;
  /** webhook_ingest: ERPNext inbound only (Phase 3). */
  ingest: Db;
  raw: { api: pg.Pool; ingest: pg.Pool };
  close(): Promise<void>;
}

export function createPools(env: Env): Pools {
  const common = {
    idleTimeoutMillis: 30_000,
    connectionTimeoutMillis: 5_000,
  } satisfies pg.PoolConfig;

  const api = new pg.Pool({
    ...common,
    connectionString: env.DATABASE_URL_API,
    max: env.DB_POOL_MAX,
    application_name: "gateway-api",
  });
  const ingest = new pg.Pool({
    ...common,
    connectionString: env.DATABASE_URL_INGEST,
    max: Math.min(4, env.DB_POOL_MAX),
    application_name: "gateway-ingest",
  });

  return {
    api: drizzle({ client: api }),
    ingest: drizzle({ client: ingest }),
    raw: { api, ingest },
    async close() {
      await Promise.allSettled([api.end(), ingest.end()]);
    },
  };
}

interface RolePosture {
  current_user: string;
  rolsuper: boolean;
  rolbypassrls: boolean;
  rolinherit: boolean;
  rolcreaterole: boolean;
  rolcreatedb: boolean;
  member_of: string[];
  reads_member: boolean;
}

/**
 * Boot assertion (risk R2): the pool's login role must be exactly the
 * expected least-privilege role, hold no bypass attributes, be a member of
 * nothing beyond `allowedMemberships`, and have no direct table access.
 * Throws — the process must not start otherwise.
 */
export async function assertRolePosture(
  pool: pg.Pool,
  expectedUser: string,
  allowedMemberships: readonly string[],
): Promise<void> {
  const { rows } = await pool.query<RolePosture>(`
    select current_user::text as current_user,
           r.rolsuper, r.rolbypassrls, r.rolinherit, r.rolcreaterole, r.rolcreatedb,
           array(select b.rolname::text
                   from pg_auth_members m
                   join pg_roles b on b.oid = m.roleid
                  where m.member = r.oid
                  order by 1) as member_of,
           has_table_privilege(current_user, 'public.member', 'SELECT') as reads_member
      from pg_roles r
     where r.rolname = current_user`);
  const p = rows[0];
  const problems: string[] = [];
  if (!p) throw new Error(`DB posture check: no pg_roles row for current_user`);
  if (p.current_user !== expectedUser) problems.push(`connected as ${p.current_user}, expected ${expectedUser}`);
  if (p.rolsuper) problems.push("role is SUPERUSER");
  if (p.rolbypassrls) problems.push("role has BYPASSRLS");
  if (p.rolinherit) problems.push("role must be NOINHERIT");
  if (p.rolcreaterole || p.rolcreatedb) problems.push("role has CREATEROLE/CREATEDB");
  const extra = p.member_of.filter((r) => !allowedMemberships.includes(r));
  if (extra.length) problems.push(`unexpected role memberships: ${extra.join(", ")}`);
  if (p.reads_member) problems.push("role can read public.member without request context");
  if (problems.length) {
    throw new Error(`DB posture check failed for ${expectedUser}:\n  - ${problems.join("\n  - ")}`);
  }
}
