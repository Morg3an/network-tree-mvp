import type { JobContext } from "./handlers.js";

/**
 * Safety net for missed webhooks (plan §4, risk R5): lists Opportunities with
 * status Converted modified after a stored cursor and feeds them to the same
 * ingest RPC the webhook uses. Duplicates are harmless (unique deal id).
 *
 * First run: the cursor starts at the newest Opportunity's `modified`, so
 * deals converted BEFORE the worker existed are never imported into the
 * ledger by accident. Cursor values are Frappe's own naive `modified`
 * strings and only ever compared by Frappe.
 */
export const RECONCILE_CURSOR = "reconcile:opportunity_converted";
const PAGE = 100;

export interface ReconcileResult {
  initialized: boolean;
  scanned: number;
  recorded: number;
  cursor: string | null;
}

export async function reconcileConvertedOpportunities(ctx: JobContext): Promise<ReconcileResult> {
  const { rows } = await ctx.pool.query<{ v: string | null }>("select public.crm_state_get($1) as v", [RECONCILE_CURSOR]);
  let cursor = rows[0]?.v ?? null;

  if (!cursor) {
    const newest = await ctx.erp.list("Opportunity", { fields: ["modified"], orderBy: "modified desc", limit: 1 });
    cursor = typeof newest[0]?.["modified"] === "string" ? (newest[0]["modified"] as string) : "1970-01-01 00:00:00";
    await ctx.pool.query("select public.crm_state_set($1, $2)", [RECONCILE_CURSOR, cursor]);
    ctx.log.info({ cursor }, "reconciliation cursor initialized");
    return { initialized: true, scanned: 0, recorded: 0, cursor };
  }

  const docs = await ctx.erp.list("Opportunity", {
    // Strictly after the cursor: the initial cursor IS a pre-existing deal.
    // Frappe `modified` has microsecond resolution, so ties are not a concern.
    filters: [
      ["status", "=", "Converted"],
      ["modified", ">", cursor],
    ],
    fields: ["name", "status", "contact_person", "opportunity_amount", "currency", "modified", "custom_cygnite_tracker_id"],
    orderBy: "modified asc",
    limit: PAGE,
  });

  let recorded = 0;
  for (const doc of docs) {
    try {
      const { rows: r } = await ctx.pool.query<{ r: { status: string } }>(
        "select public.ingest_erpnext_opportunity($1::jsonb, 'reconcile') as r",
        [JSON.stringify({ ...doc, doctype: "Opportunity" })],
      );
      const status = r[0]?.r.status;
      if (status === "recorded") {
        recorded += 1;
        ctx.log.warn({ deal: doc["name"] }, "reconciliation recorded a deal the webhook missed");
      }
    } catch (err) {
      // 22023 = this record is malformed for the ledger (e.g. no amount); it
      // will not improve by retrying, so skip it and keep the cursor moving.
      if ((err as { code?: string }).code !== "22023") throw err;
      ctx.log.warn({ deal: doc["name"], error: (err as Error).message }, "reconciliation skipped an invalid deal");
    }
    if (typeof doc["modified"] === "string") cursor = doc["modified"];
  }
  if (cursor) await ctx.pool.query("select public.crm_state_set($1, $2)", [RECONCILE_CURSOR, cursor]);
  return { initialized: false, scanned: docs.length, recorded, cursor };
}
