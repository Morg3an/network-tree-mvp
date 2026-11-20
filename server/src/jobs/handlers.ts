import type pg from "pg";
import { ErpnextError, type Doc, type ErpnextClient } from "../integrations/erpnext/client.js";
import type { Log } from "./log.js";
import type { EmailContext } from "./invitation-email.js";
import type { PayoutContext } from "./payout-dispatch.js";

/**
 * Outbox job handlers. Every handler is idempotent and safe to re-run after
 * a crash at any point:
 *
 *   - Frappe records are found by OUR unique custom fields before anything is
 *     created (custom_cygnite_member_id on Lead/Contact, custom_cygnite_tracker_id
 *     on Opportunity). A create whose response was lost is found on retry; a
 *     create that races another is caught as a duplicate and looked up.
 *   - Existing Contacts are NEVER linked by email or name search (AGENTS.md §15).
 *     The only pre-existing Contact we adopt is the one ERPNext auto-creates
 *     for the Lead we just created (CRM Settings → Auto Creation of Contact),
 *     and only when it is the single, unclaimed Contact linked to that Lead.
 *   - Database writes go through write-once RPCs (sync_member_crm_metadata,
 *     crm_record_opportunity); the worker role has no table privileges.
 */

export interface JobContext {
  pool: pg.Pool;
  erp: ErpnextClient;
  log: Log;
  writebackDisabled: boolean;
  /** Set when EMAIL_TRANSPORT ≠ disabled; otherwise `email.invitation` jobs stay queued. */
  email?: EmailContext | undefined;
  /** Set when PAYOUT_DISPATCH=intasend; otherwise `payout.*` jobs stay queued. */
  payout?: PayoutContext | undefined;
}

/** Will not succeed on retry (bad data/state): the job is dead-lettered. */
export class PermanentJobError extends Error {
  override name = "PermanentJobError";
}

/** Another worker holds the member's provisioning lock: retry soon, attempt not counted. */
export class LockBusyError extends Error {
  override name = "LockBusyError";
  constructor() {
    super("CRM provisioning lock busy");
  }
}

export const OPPORTUNITY_TYPES: Readonly<Record<string, string>> = {
  A: "Qualified Referral",
  B: "Client Engagement",
  D: "Network Introduction",
  E: "Innovation Milestone",
};

/** Same thresholds as supabase/functions/_shared/erpnext_client.ts. */
export function ratingBadge(score: number): string {
  if (score >= 10000) return "Diamond";
  if (score >= 5000) return "Platinum";
  if (score >= 1000) return "Gold";
  if (score >= 250) return "Silver";
  if (score >= 50) return "Bronze";
  return "Standard";
}

interface MemberCtx {
  member_id: string;
  status: string;
  full_name: string | null;
  email: string | null;
  party_id: string | null;
  contact_id: string | null;
  standing_score: number | string | null;
}

interface TrackerCtx {
  tracker_id: string;
  member_id: string;
  opportunity_type: string;
  title: string;
  estimated_value: number | null;
  currency: string | null;
  notes: string | null;
  referred_by_contact_ids: string[];
  status: string;
  erpnext_opportunity_id: string | null;
}

type Queryable = Pick<pg.Pool, "query"> | Pick<pg.PoolClient, "query">;

async function rpcJson<T>(db: Queryable, text: string, values: unknown[]): Promise<T> {
  try {
    const { rows } = await db.query<{ r: T }>(text, values);
    return rows[0]!.r;
  } catch (err) {
    if ((err as { code?: string }).code === "P0002") throw new PermanentJobError("record not found");
    throw err;
  }
}

const memberContext = (db: Queryable, memberId: string) =>
  rpcJson<MemberCtx>(db, "select public.crm_member_context($1) as r", [memberId]);
const trackerContext = (db: Queryable, trackerId: string) =>
  rpcJson<TrackerCtx>(db, "select public.crm_tracker_context($1) as r", [trackerId]);

/** "Ada Lovelace King" → first "Ada", last "Lovelace King"; unnamed → "Cygnite Member <id8>". */
export function splitName(fullName: string | null, memberId: string): { first_name: string; last_name: string } {
  const parts = (fullName ?? "").trim().split(/\s+/).filter(Boolean);
  if (parts.length === 0) return { first_name: "Cygnite Member", last_name: memberId.slice(0, 8) };
  return { first_name: parts[0]!.slice(0, 140), last_name: parts.slice(1).join(" ").slice(0, 140) };
}

async function insertOrFind(erp: ErpnextClient, doctype: string, doc: Doc, key: [string, string]): Promise<Doc> {
  try {
    return await erp.insert(doctype, doc);
  } catch (err) {
    if (err instanceof ErpnextError && err.isDuplicate) {
      const found = await erp.findOne(doctype, [[key[0], "=", key[1]]]);
      if (found) return found;
    }
    throw err;
  }
}

/**
 * Adopts the Contact ERPNext auto-created for `leadName` when it is the only
 * Contact linked to that Lead and carries no member id. Returns null when
 * there is nothing to adopt or Frappe refuses (e.g. the field is Set Only
 * Once on the site) — the caller then creates its own Contact.
 */
async function adoptLeadContact(ctx: JobContext, leadName: string, memberId: string, email: string | null): Promise<Doc | null> {
  const linked = await ctx.erp.list("Contact", {
    filters: [
      ["Dynamic Link", "link_doctype", "=", "Lead"],
      ["Dynamic Link", "link_name", "=", leadName],
    ],
    fields: ["name", "custom_cygnite_member_id"],
    limit: 5,
  });
  const only = linked.length === 1 ? linked[0] : undefined;
  if (!only || only["custom_cygnite_member_id"] || typeof only["name"] !== "string") return null;
  const name = only["name"];
  const patch: Doc = { custom_cygnite_member_id: memberId };
  if (email) {
    const doc = await ctx.erp.getDoc("Contact", name);
    const emails = doc?.["email_ids"];
    if (Array.isArray(emails) && emails.length === 0) patch["email_ids"] = [{ email_id: email, is_primary: 1 }];
  }
  try {
    await ctx.erp.update("Contact", name, patch);
    return { name };
  } catch (err) {
    if (err instanceof ErpnextError && !err.retryable) {
      ctx.log.warn({ lead: leadName, error: err.message }, "could not adopt auto-created Contact; creating one");
      return null;
    }
    throw err;
  }
}

/**
 * Self-healing CRM provisioning (user amendment 1). Holds the per-member
 * advisory lock (same key as sync_member_crm_metadata) in one transaction
 * across the Frappe calls, so two workers never provision one member twice.
 */
export async function provisionMember(ctx: JobContext, memberId: string): Promise<{ party_id: string; contact_id: string }> {
  const pre = await memberContext(ctx.pool, memberId);
  if (pre.status !== "active") throw new PermanentJobError("member is not active");
  if (pre.party_id && pre.contact_id) return { party_id: pre.party_id, contact_id: pre.contact_id };
  if (pre.party_id || pre.contact_id) {
    throw new PermanentJobError("member has a partial CRM link; an admin must complete or clear it");
  }

  const client = await ctx.pool.connect();
  try {
    await client.query("begin");
    await client.query("set local idle_in_transaction_session_timeout = '120s'");
    const { rows } = await client.query<{ ok: boolean }>(
      "select pg_try_advisory_xact_lock(hashtextextended($1, 0)) as ok",
      [`crm-provision:${memberId}`],
    );
    if (!rows[0]?.ok) throw new LockBusyError();

    // Re-read under the lock: another worker may have finished meanwhile.
    const m = await memberContext(client, memberId);
    if (m.party_id && m.contact_id) {
      await client.query("commit");
      return { party_id: m.party_id, contact_id: m.contact_id };
    }

    const names = splitName(m.full_name, memberId);
    const lead =
      (await ctx.erp.findOne("Lead", [["custom_cygnite_member_id", "=", memberId]])) ??
      (await insertOrFind(ctx.erp, "Lead", { ...names, custom_cygnite_member_id: memberId }, ["custom_cygnite_member_id", memberId]));
    const leadName = String(lead["name"]);

    const contact =
      (await ctx.erp.findOne("Contact", [["custom_cygnite_member_id", "=", memberId]])) ??
      (await adoptLeadContact(ctx, leadName, memberId, m.email)) ??
      (await insertOrFind(
        ctx.erp,
        "Contact",
        {
          ...names,
          ...(m.email ? { email_ids: [{ email_id: m.email, is_primary: 1 }] } : {}),
          links: [{ link_doctype: "Lead", link_name: leadName }],
          custom_cygnite_member_id: memberId,
        },
        ["custom_cygnite_member_id", memberId],
      ));
    const contactName = String(contact["name"]);

    await client.query("select public.sync_member_crm_metadata($1, $2, $3)", [memberId, leadName, contactName]);
    await client.query("commit");
    ctx.log.info({ member_id: memberId, lead: leadName, contact: contactName }, "member provisioned in CRM");
    return { party_id: leadName, contact_id: contactName };
  } catch (err) {
    await client.query("rollback").catch(() => undefined);
    throw err;
  } finally {
    client.release();
  }
}

export async function createOpportunity(ctx: JobContext, trackerId: string): Promise<string> {
  const t = await trackerContext(ctx.pool, trackerId);
  if (t.erpnext_opportunity_id) return "already_linked";

  const pre = await memberContext(ctx.pool, t.member_id);
  if (pre.status !== "active") throw new PermanentJobError("member is no longer active");
  const link = await provisionMember(ctx, t.member_id);

  const type = OPPORTUNITY_TYPES[t.opportunity_type];
  if (!type) throw new PermanentJobError("unknown opportunity type");

  const notes: Array<{ note: string }> = [];
  if (t.notes) notes.push({ note: t.notes });
  if (t.referred_by_contact_ids.length > 0) {
    notes.push({ note: `Cygnite co-referrer member IDs (internal audit): ${t.referred_by_contact_ids.join(", ")}` });
  }

  const opp =
    (await ctx.erp.findOne("Opportunity", [["custom_cygnite_tracker_id", "=", trackerId]])) ??
    (await insertOrFind(
      ctx.erp,
      "Opportunity",
      {
        opportunity_from: "Lead",
        party_name: link.party_id,
        contact_person: link.contact_id,
        opportunity_type: type,
        status: "Open",
        title: t.title,
        ...(t.estimated_value !== null ? { opportunity_amount: Number(t.estimated_value) } : {}),
        ...(t.currency ? { currency: t.currency } : {}),
        ...(notes.length ? { notes } : {}),
        custom_cygnite_tracker_id: trackerId,
      },
      ["custom_cygnite_tracker_id", trackerId],
    ));
  const oppName = String(opp["name"]);
  await ctx.pool.query("select public.crm_record_opportunity($1, $2)", [trackerId, oppName]);
  ctx.log.info({ tracker_id: trackerId, opportunity: oppName }, "CRM opportunity linked");
  return "linked";
}

/**
 * Pushes standing to the member's Contact. Skips the PUT when ERPNext already
 * holds the same values: a Contact webhook fires on every save, so an
 * unconditional PUT would loop (PUT → webhook → job → PUT …).
 */
export async function pushStanding(ctx: JobContext, memberId: string): Promise<string> {
  if (ctx.writebackDisabled) return "disabled";
  const m = await memberContext(ctx.pool, memberId);
  if (!m.contact_id) return "no_contact";
  // Read through the list API with explicit fields, never GET /api/resource/Contact/<name>:
  // Frappe v16 drops null-valued fields from a single-doc GET, so a Contact whose standing was
  // never set looks exactly like one without the custom fields (live test 2026-11-11). The list
  // API returns requested fields with explicit nulls and answers 417 DataError for a field that
  // does not exist on the doctype.
  let doc: Record<string, unknown> | null;
  try {
    doc = await ctx.erp.findOne("Contact", [["name", "=", m.contact_id]], ["name", "custom_standing_score", "custom_rating_badge"]);
  } catch (err) {
    if (err instanceof ErpnextError && err.status === 417 && err.excType === "DataError") {
      throw new PermanentJobError("ERPNext Contact lacks custom_standing_score / custom_rating_badge fields");
    }
    throw err;
  }
  if (!doc) throw new PermanentJobError("mapped Contact not found in ERPNext");
  const score = Number(m.standing_score ?? 0) || 0;
  const badge = ratingBadge(score);
  if (Number(doc["custom_standing_score"] ?? 0).toFixed(4) === score.toFixed(4) && doc["custom_rating_badge"] === badge) {
    return "unchanged";
  }
  await ctx.erp.update("Contact", m.contact_id, { custom_standing_score: Number(score.toFixed(4)), custom_rating_badge: badge });
  return "pushed";
}
