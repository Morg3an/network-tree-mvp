import { sql } from "drizzle-orm";
import { z } from "zod";
import type { FastifyInstance } from "fastify";
import type { Pools } from "../../db/pools.js";
import { firstRow } from "../../db/context.js";
import { withAccess } from "../../plugins/access.js";
import { defineRoute } from "../../http/route.js";

export interface OpportunitiesModuleDeps {
  pools: Pools;
}

/** Same contract as frontend/src/lib/api.ts `opportunitySubmissionSchema`. */
export const opportunitySubmissionSchema = z.object({
  opportunity_type: z.string().trim().toUpperCase().pipe(z.enum(["A", "B", "D", "E"])),
  opportunity_name: z.string().trim().min(3).max(200),
  amount: z.number().positive().max(1e12).nullish(),
  currency: z
    .string()
    .trim()
    .toUpperCase()
    .regex(/^[A-Z0-9]{3,10}$/)
    .nullish(),
  notes: z.string().trim().max(2000).nullish(),
  referred_by_contact_ids: z.array(z.guid()).max(10).nullish(),
});

export const submissionResultSchema = z.object({
  tracker_id: z.guid(),
  status: z.string(),
  /** The CRM record is created asynchronously by the outbox worker. */
  crm_sync: z.literal("queued"),
  created_at: z.string(),
});

export const trackerRowSchema = z.looseObject({
  id: z.guid(),
  member_id: z.guid(),
  opportunity_type: z.string(),
  title: z.string(),
  status: z.string(),
  estimated_value: z.number().nullable(),
  currency: z.string().nullable(),
  /** Frappe Opportunity name once the worker has created it (column name predates Phase 3). */
  erpnext_lead_id: z.string().nullable(),
  created_at: z.string(),
});

export const opportunityListSchema = z.object({
  opportunities: z.array(trackerRowSchema),
  limit: z.number().int(),
  offset: z.number().int(),
});

const listQuery = z.object({
  limit: z.coerce.number().int().min(1).max(200).default(50),
  offset: z.coerce.number().int().min(0).max(100_000).default(0),
});

export async function opportunitiesRoutes(app: FastifyInstance, { pools }: OpportunitiesModuleDeps): Promise<void> {
  /**
   * Stage an opportunity (Options A/B/D/E). submit_opportunity() inserts the
   * tracker row and the CRM job in one transaction; the worker creates the
   * Frappe Lead/Contact (if the member has none) and the Opportunity later.
   * A CRM outage therefore never loses a submission. Never writes the ledger.
   */
  defineRoute(app, {
    method: "POST",
    url: "/v1/opportunities",
    summary: "Submit an opportunity to the CRM pipeline (asynchronous)",
    tag: "opportunities",
    access: "active",
    buckets: ["opportunity"],
    body: opportunitySubmissionSchema,
    response: submissionResultSchema,
    successStatus: 202,
    handler: async ({ req, body }) =>
      withAccess(req, pools, async ({ tx }) => {
        const refs = body.referred_by_contact_ids ?? [];
        const result = await tx.execute(sql`
          select public.submit_opportunity(
            ${body.opportunity_type},
            ${body.opportunity_name},
            ${body.amount ?? null}::numeric,
            ${body.currency ?? null},
            ${body.notes ?? null},
            ${`{${refs.join(",")}}`}::uuid[]) as r`);
        return firstRow<{ r: z.input<typeof submissionResultSchema> }>(result)?.r as z.input<typeof submissionResultSchema>;
      }),
  });

  /** The caller's own pipeline, newest first (PostgREST select_own parity). */
  defineRoute(app, {
    method: "GET",
    url: "/v1/opportunities",
    summary: "The caller's opportunity pipeline",
    tag: "opportunities",
    access: "user",
    query: listQuery,
    response: opportunityListSchema,
    handler: async ({ req, query }) =>
      withAccess(req, pools, async ({ tx }) => {
        // Explicit own-member filter: the admin SELECT policy would otherwise
        // return every member's rows to an admin caller.
        const result = await tx.execute(sql`
          select jsonb_build_object(
            'opportunities', coalesce((
                select jsonb_agg(to_jsonb(t) order by t.created_at desc, t.id)
                  from (select * from public.opportunity_tracker
                         where member_id = public.current_member_id()
                         order by created_at desc, id
                         limit ${query.limit} offset ${query.offset}) t), '[]'::jsonb),
            'limit', ${query.limit}::int,
            'offset', ${query.offset}::int) as r`);
        return firstRow<{ r: z.input<typeof opportunityListSchema> }>(result)?.r as z.input<typeof opportunityListSchema>;
      }),
  });
}
