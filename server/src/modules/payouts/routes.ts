import { sql } from "drizzle-orm";
import { z } from "zod";
import type { FastifyInstance } from "fastify";
import type { Pools } from "../../db/pools.js";
import { firstRow } from "../../db/context.js";
import { withAccess } from "../../plugins/access.js";
import { HttpError, sqlStateOf } from "../../plugins/errors.js";
import { defineRoute } from "../../http/route.js";

/**
 * Payouts, stage 1 (migration 20261118000000, AGENTS.md §13): the member's
 * payout profile (legal name + KRA PIN, verified by another admin) and saved
 * payout destination, the admin KYC queue and the monthly tax report. Every
 * rule (normalisation, the 72 h destination freeze (waived once KYC is verified), maker-checker, caps) lives
 * in the RPCs and the tables' constraints; handlers validate shapes only.
 */
export interface PayoutsModuleDeps {
  pools: Pools;
}

type In<S extends z.ZodType> = z.input<S>;

const ts = z.string();
const numeric = z.number();
const trimmed = (min: number, max: number) => z.string().trim().min(min).max(max);
const kycStatus = z.enum(["pending", "verified", "rejected"]);

const profileSchema = z.looseObject({
  legal_name: z.string(),
  kra_pin: z.string(),
  kyc_status: kycStatus,
  kyc_decided_at: ts.nullable(),
  kyc_note: z.string().nullable(),
  updated_at: ts,
});

const destinationSchema = z.looseObject({
  method: z.enum(["mpesa", "bank"]),
  phone: z.string().nullable(),
  bank_name: z.string().nullable(),
  account_number: z.string().nullable(),
  account_name: z.string().nullable(),
  destination_hint: z.string(),
  version: z.number().int(),
  changed_at: ts,
  payouts_available_at: ts,
});

export const payoutSetupSchema = z.object({
  profile: profileSchema.nullable(),
  destination: destinationSchema.nullable(),
  /** The member-facing part of the rules (payout_controls, payout_tax). */
  controls: z.looseObject({
    paused: z.boolean(),
    max_per_payout: numeric,
    max_per_member_day: numeric,
    destination_freeze_hours: numeric,
  }).nullable(),
  tax: z.looseObject({ withholding_rate: numeric, threshold: numeric }).nullable(),
});

export const profileBodySchema = z.strictObject({
  legal_name: trimmed(2, 140),
  /** Format (A/P + 9 digits + letter, case-insensitive) is checked by the RPC → 422 with its message. */
  kra_pin: trimmed(1, 20),
});

export const profileResultSchema = z.looseObject({
  status: z.enum(["saved", "unchanged"]),
  kyc_status: kycStatus,
});

/** Strict: only these fields are ever stored next to payout PII. */
export const destinationBodySchema = z.discriminatedUnion("method", [
  z.strictObject({ method: z.literal("mpesa"), phone: trimmed(9, 20) }),
  z.strictObject({
    method: z.literal("bank"),
    bank_name: trimmed(2, 100),
    account_number: trimmed(4, 40),
    account_name: trimmed(2, 140),
  }),
]);

export const destinationResultSchema = z.looseObject({
  status: z.enum(["saved", "unchanged"]),
  method: z.enum(["mpesa", "bank"]),
  destination_hint: z.string(),
  version: z.number().int(),
  changed_at: ts,
  payouts_available_at: ts,
  /** Open requests made with an older destination: an admin can no longer approve them. */
  open_requests_affected: z.number().int(),
});

export const adminProfileListSchema = z.object({
  profiles: z.array(
    z.looseObject({
      member_id: z.guid(),
      member_name: z.string().nullable(),
      member_email: z.string().nullable(),
      legal_name: z.string(),
      kra_pin: z.string(),
      kyc_status: kycStatus,
      kyc_decided_by: z.guid().nullable(),
      kyc_decided_at: ts.nullable(),
      kyc_note: z.string().nullable(),
      updated_at: ts,
      /** Other members whose profile carries the same KRA PIN (multi-account signal). */
      pin_shared_with: z.number().int(),
    }),
  ),
  total: z.number().int(),
  limit: z.number().int(),
  offset: z.number().int(),
});

export const verificationBodySchema = z.strictObject({
  decision: z.enum(["verified", "rejected"]),
  note: trimmed(1, 1000).optional(),
});

export const verificationResultSchema = z.looseObject({
  success: z.literal(true),
  member_id: z.guid(),
  kyc_status: z.enum(["verified", "rejected"]),
  decided_by: z.guid(),
});

export const taxReportSchema = z.object({
  month: z.string(),
  time_zone: z.literal("Africa/Nairobi"),
  records: z.array(
    z.looseObject({
      request_id: z.guid(),
      member_id: z.guid(),
      legal_name: z.string(),
      kra_pin: z.string(),
      currency: z.string(),
      gross_amount: numeric,
      tax_rate: numeric,
      tax_withheld: numeric,
      net_amount: numeric,
      destination_method: z.enum(["mpesa", "bank"]),
      destination_hint: z.string(),
      payment_reference: z.string(),
      approved_by: z.guid(),
      paid_by: z.guid(),
      paid_at: ts,
    }),
  ),
  totals: z.array(
    z.object({
      currency: z.string(),
      count: z.number().int(),
      gross_amount: numeric,
      tax_withheld: numeric,
      net_amount: numeric,
    }),
  ),
});

const page = (max: number, dflt: number) =>
  z.object({
    limit: z.coerce.number().int().min(1).max(max).default(dflt),
    offset: z.coerce.number().int().min(0).max(100_000).default(0),
  });

export async function payoutsRoutes(app: FastifyInstance, { pools }: PayoutsModuleDeps): Promise<void> {
  /** The caller's payout profile, saved destination and the payout rules they are held to. */
  defineRoute(app, {
    method: "GET",
    url: "/v1/payout-profile",
    summary: "The caller's payout profile and saved payout destination",
    tag: "payouts",
    access: "user",
    response: payoutSetupSchema,
    handler: async ({ req }) =>
      withAccess(req, pools, async ({ tx }) => {
        const result = await tx.execute(sql`
          with rules as (select public.get_active_rules() as r),
               me as (select public.current_member_id() as id)
          select jsonb_build_object(
            'profile', (select jsonb_build_object(
                           'legal_name', p.legal_name, 'kra_pin', p.kra_pin, 'kyc_status', p.kyc_status,
                           'kyc_decided_at', p.kyc_decided_at, 'kyc_note', p.kyc_note, 'updated_at', p.updated_at)
                          from public.member_payout_profile p, me where p.member_id = me.id),
            'destination', (select jsonb_build_object(
                           'method', d.method, 'phone', d.phone, 'bank_name', d.bank_name,
                           'account_number', d.account_number, 'account_name', d.account_name,
                           'destination_hint', public.payout_destination_hint(d.method, d.phone, d.bank_name, d.account_number),
                           'version', d.version, 'changed_at', d.changed_at,
                           'payouts_available_at', public.payout_freeze_ends_at(d.changed_at,
                               (rules.r->'payout_controls'->>'destination_freeze_hours')::int,
                               p.kyc_status, p.kyc_decided_at))
                          from public.payout_destination d
                          cross join me cross join rules
                          left join public.member_payout_profile p on p.member_id = d.member_id
                         where d.member_id = me.id),
            'controls', (select case when r ? 'payout_controls' then jsonb_build_object(
                           'paused', (r->'payout_controls'->>'paused')::boolean,
                           'max_per_payout', (r->'payout_controls'->>'max_per_payout')::numeric,
                           'max_per_member_day', (r->'payout_controls'->>'max_per_member_day')::numeric,
                           'destination_freeze_hours', (r->'payout_controls'->>'destination_freeze_hours')::numeric)
                           end from rules),
            'tax', (select r->'payout_tax' from rules)) as r`);
        return firstRow<{ r: In<typeof payoutSetupSchema> }>(result)?.r as In<typeof payoutSetupSchema>;
      }),
  });

  /** Save the legal name and KRA PIN. A change sends the profile back to `pending` verification. */
  defineRoute(app, {
    method: "PUT",
    url: "/v1/payout-profile",
    summary: "Save the caller's legal name and KRA PIN",
    tag: "payouts",
    access: "active",
    body: profileBodySchema,
    response: profileResultSchema,
    handler: async ({ req, body }) =>
      withAccess(req, pools, async ({ tx }) => {
        const result = await tx.execute(
          sql`select public.set_payout_profile(${body.legal_name}::text, ${body.kra_pin}::text) as r`,
        );
        return firstRow<{ r: In<typeof profileResultSchema> }>(result)?.r as In<typeof profileResultSchema>;
      }),
  });

  /**
   * Save the one payout destination. Every change restarts the
   * payout_controls.destination_freeze_hours wait and queues an e-mail notice
   * to the member (outbox kind email.payout_destination_changed).
   */
  defineRoute(app, {
    method: "PUT",
    url: "/v1/payout-destination",
    summary: "Save the caller's payout destination (M-Pesa or bank)",
    tag: "payouts",
    access: "active",
    body: destinationBodySchema,
    response: destinationResultSchema,
    handler: async ({ req, body }) =>
      withAccess(req, pools, async ({ tx }) => {
        const mpesa = body.method === "mpesa" ? body : null;
        const bank = body.method === "bank" ? body : null;
        const result = await tx.execute(
          sql`select public.set_payout_destination(${body.method}::text, ${mpesa?.phone ?? null}::text,
                ${bank?.bank_name ?? null}::text, ${bank?.account_number ?? null}::text,
                ${bank?.account_name ?? null}::text) as r`,
        );
        return firstRow<{ r: In<typeof destinationResultSchema> }>(result)?.r as In<typeof destinationResultSchema>;
      }),
  });

  /** Admin KYC queue (oldest first). Full name and PIN: the admin checks them on iTax. */
  defineRoute(app, {
    method: "GET",
    url: "/v1/admin/payout-profiles",
    summary: "Payout profiles by verification status (admin KYC queue)",
    tag: "payouts",
    access: "admin",
    query: page(200, 100).extend({ status: kycStatus.default("pending") }),
    response: adminProfileListSchema,
    handler: async ({ req, query }) =>
      withAccess(req, pools, async ({ tx }) => {
        const result = await tx.execute(sql`
          with visible as (
            select * from public.member_payout_profile where kyc_status = ${query.status}::text)
          select jsonb_build_object(
            'profiles', coalesce((
                select jsonb_agg(to_jsonb(p) || jsonb_build_object(
                         'member_name', m.metadata->>'full_name',
                         'member_email', m.metadata->>'email',
                         'pin_shared_with', (select count(*) from public.member_payout_profile o
                                              where o.kra_pin = p.kra_pin and o.member_id <> p.member_id))
                         order by p.updated_at, p.member_id)
                  from (select * from visible order by updated_at, member_id
                         limit ${query.limit} offset ${query.offset}) p
                  left join public.member m on m.id = p.member_id), '[]'::jsonb),
            'total', (select count(*) from visible)::int,
            'limit', ${query.limit}::int,
            'offset', ${query.offset}::int) as r`);
        return firstRow<{ r: In<typeof adminProfileListSchema> }>(result)?.r as In<typeof adminProfileListSchema>;
      }),
  });

  /**
   * Verify or reject a payout profile (admin). Never your own → 409
   * `maker_checker` (the RPC raises 42501, which admin routes would mask as
   * 404; the admin check already passed in this transaction). Already in that
   * state → 409 conflict; unknown → 404.
   */
  defineRoute(app, {
    method: "POST",
    url: "/v1/payout-profiles/:memberId/verification",
    summary: "Verify or reject a member's legal name and KRA PIN (admin; never your own)",
    tag: "payouts",
    access: "admin",
    params: z.object({ memberId: z.guid() }),
    body: verificationBodySchema,
    response: verificationResultSchema,
    handler: async ({ req, params, body }) =>
      withAccess(req, pools, async ({ tx }) => {
        try {
          const result = await tx.execute(
            sql`select public.verify_payout_profile(${params.memberId}::uuid, ${body.decision}::text,
                  ${body.note ?? null}::text) as r`,
          );
          return firstRow<{ r: In<typeof verificationResultSchema> }>(result)?.r as In<
            typeof verificationResultSchema
          >;
        } catch (err) {
          if (sqlStateOf(err) === "42501") {
            throw new HttpError(409, "maker_checker", "Another administrator must verify your own payout profile");
          }
          throw err;
        }
      }),
  });

  /** Paid payouts of one East Africa Time month, with per-currency totals (remittance report). */
  defineRoute(app, {
    method: "GET",
    url: "/v1/admin/payouts/tax-report",
    summary: "Monthly payout and withholding-tax report (admin)",
    tag: "payouts",
    access: "admin",
    query: z.object({ month: z.string().regex(/^20[0-9]{2}-(0[1-9]|1[0-2])$/) }),
    response: taxReportSchema,
    handler: async ({ req, query }) =>
      withAccess(req, pools, async ({ tx }) => {
        const result = await tx.execute(sql`
          with bounds as (
            select (to_date(${query.month}::text, 'YYYY-MM')::timestamp at time zone 'Africa/Nairobi') as lo,
                   ((to_date(${query.month}::text, 'YYYY-MM') + interval '1 month')::timestamp
                      at time zone 'Africa/Nairobi') as hi),
          rows as (
            select t.* from public.payout_tax_record t, bounds b
             where t.paid_at >= b.lo and t.paid_at < b.hi)
          select jsonb_build_object(
            'month', ${query.month}::text,
            'time_zone', 'Africa/Nairobi',
            'records', coalesce((select jsonb_agg(to_jsonb(r) order by r.paid_at, r.request_id) from rows r), '[]'::jsonb),
            'totals', coalesce((
                select jsonb_agg(jsonb_build_object('currency', currency, 'count', n, 'gross_amount', g,
                                                    'tax_withheld', t, 'net_amount', net) order by currency)
                  from (select currency, count(*)::int n, sum(gross_amount) g, sum(tax_withheld) t,
                               sum(net_amount) net from rows group by currency) s), '[]'::jsonb)) as r`);
        return firstRow<{ r: In<typeof taxReportSchema> }>(result)?.r as In<typeof taxReportSchema>;
      }),
  });
}
