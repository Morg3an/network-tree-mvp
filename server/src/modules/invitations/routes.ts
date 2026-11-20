import { sql } from "drizzle-orm";
import { z } from "zod";
import type { FastifyInstance } from "fastify";
import type { Env } from "../../env.js";
import type { Pools, Tx } from "../../db/pools.js";
import { firstRow, withAnon, withUser } from "../../db/context.js";
import { withAccess } from "../../plugins/access.js";
import type { Authenticator } from "../../plugins/auth.js";
import { HttpError } from "../../plugins/errors.js";
import { defineRoute } from "../../http/route.js";
import { seal, tokenHash } from "../../crypto/seal.js";
import { PASSWORD_MAX_BYTES, type PasswordCheck } from "../../security/password.js";

/**
 * Invitations and the public join flow (Phase 4, decision D4). Replaces the
 * `create_invitation` / `invitation` PostgREST paths, the
 * `send-invitation-email` Edge Function and the join page's anon RPCs at
 * cutover. Every rule (active inviter, hashed single-use 72 h token bound to
 * the invitee e-mail, existing-account binding) stays in SQL.
 *
 * E-mail: the raw token is sealed with the worker's public key and queued
 * (`queue_invitation_email`) in the SAME transaction that creates the
 * invitation; the worker decrypts, verifies the hash and sends (Mailpit
 * locally, Resend in staging/production).
 */
export interface InvitationsModuleDeps {
  env: Env;
  pools: Pools;
  authenticator: Authenticator;
  passwordCheck: PasswordCheck;
}

const emailField = z.string().trim().toLowerCase().max(254).pipe(z.email());
/** Raw tokens are 43 url-safe chars; the RPCs give every malformed token the uniform 422. */
const tokenField = z.string().trim().min(1).max(256);

const createBody = z.object({
  email: emailField,
  /** false → create the invitation only (the inviter shares the link themselves). */
  send_email: z.boolean().default(true),
});

const deliveryEnum = z.enum(["queued", "already_queued", "disabled", "skipped"]);

export const invitationCreatedSchema = z.object({
  invitation_id: z.guid(),
  email: z.string(),
  expires_at: z.string(),
  /** Shown once. Only its SHA-256 is stored. */
  token: z.string(),
  email_delivery: deliveryEnum,
});

export const invitationRowSchema = z.object({
  id: z.guid(),
  email: z.string(),
  status: z.string(),
  created_at: z.string(),
  expires_at: z.string(),
  redeemed_at: z.string().nullable(),
});

const listSchema = z.object({
  invitations: z.array(invitationRowSchema),
  limit: z.number().int(),
  offset: z.number().int(),
});

const listQuery = z.object({
  limit: z.coerce.number().int().min(1).max(200).default(50),
  offset: z.coerce.number().int().min(0).max(100_000).default(0),
});

const idParams = z.object({ id: z.guid() });
const resendBody = z.object({ token: tokenField });
const resendSchema = z.object({ invitation_id: z.guid(), email_delivery: deliveryEnum });

const validateSchema = z.object({ valid: z.literal(true), email: z.string(), expires_at: z.string() });

const passwordField = z
  .string()
  .min(1)
  .refine((p) => Buffer.byteLength(p, "utf8") <= PASSWORD_MAX_BYTES, "must be at most 72 bytes");

/**
 * The joiner's profile and consents. Shape and rules are checked again by
 * consent_payload_error() in SQL (22023 → 422 with its message); this schema
 * only bounds sizes and types.
 */
const consentProfile = z.strictObject({
  policy_version: z.string().max(20),
  full_name: z.string().max(200),
  phone: z.string().max(40).optional(),
  organisation: z.string().max(200).optional(),
  accepted: z.strictObject({
    terms: z.boolean(),
    privacy: z.boolean(),
    reward_rules: z.boolean(),
    acceptable_use: z.boolean(),
    age_18: z.boolean(),
    invitation_notice: z.boolean(),
  }),
  marketing_email: z.boolean().optional(),
});

const redeemBody = z.object({
  token: tokenField,
  /** Required for a new account: ≥ 12 characters, not common, not breached. bcrypt reads at most 72 bytes, so longer is refused, not truncated. */
  password: passwordField.nullish(),
  profile: consentProfile,
});

const passwordCheckSchema = z.object({
  ok: z.boolean(),
  reason: z.enum(["too_short", "too_long", "common", "breached"]).optional(),
  message: z.string().optional(),
  breach_check: z.enum(["passed", "unavailable", "disabled"]).optional(),
});

export const redeemSchema = z.object({
  success: z.literal(true),
  member_id: z.guid(),
  email: z.string(),
  joined_via_invitation_id: z.guid(),
});

async function queueEmail(tx: Tx, env: Env, invitationId: string, token: string) {
  if (!env.inviteSealKey) throw new Error("queueEmail without a seal key");
  const result = await tx.execute(sql`
    select public.queue_invitation_email(${invitationId}::uuid, ${tokenHash(token)}, ${seal(env.inviteSealKey, token)}) as r`);
  return firstRow<{ r: { email_delivery: "queued" | "already_queued" } }>(result)!.r.email_delivery;
}

export async function invitationsRoutes(app: FastifyInstance, { env, pools, authenticator, passwordCheck }: InvitationsModuleDeps): Promise<void> {
  defineRoute(app, {
    method: "POST",
    url: "/v1/invitations",
    summary: "Invite someone by e-mail (token shown once; e-mail sent asynchronously)",
    tag: "invitations",
    access: "active",
    buckets: ["invitations"],
    body: createBody,
    response: invitationCreatedSchema,
    successStatus: 201,
    handler: async ({ req, body }) =>
      withAccess(req, pools, async ({ tx }) => {
        const created = firstRow<{ r: { invitation_id: string; token: string; email: string; expires_at: string } }>(
          await tx.execute(sql`select public.create_invitation(${body.email}) as r`),
        )!.r;
        let delivery: z.infer<typeof deliveryEnum> = "skipped";
        if (body.send_email) {
          delivery = env.inviteSealKey ? await queueEmail(tx, env, created.invitation_id, created.token) : "disabled";
        }
        return { ...created, email_delivery: delivery };
      }),
  });

  /** The caller's invitations, newest first. token_hash is never returned. */
  defineRoute(app, {
    method: "GET",
    url: "/v1/invitations",
    summary: "The caller's invitations",
    tag: "invitations",
    access: "user",
    query: listQuery,
    response: listSchema,
    handler: async ({ req, query }) =>
      withAccess(req, pools, async ({ tx }) => {
        const result = await tx.execute(sql`
          select jsonb_build_object(
            'invitations', coalesce((
                select jsonb_agg(jsonb_build_object(
                         'id', i.id, 'email', i.email, 'status', i.status, 'created_at', i.created_at,
                         'expires_at', i.expires_at, 'redeemed_at', i.redeemed_at)
                       order by i.created_at desc, i.id)
                  from (select * from public.invitation
                         where inviter_id = public.current_member_id()
                         order by created_at desc, id
                         limit ${query.limit} offset ${query.offset}) i), '[]'::jsonb),
            'limit', ${query.limit}::int,
            'offset', ${query.offset}::int) as r`);
        return firstRow<{ r: z.input<typeof listSchema> }>(result)!.r;
      }),
  });

  /**
   * (Re)send the e-mail of a pending invitation. The caller proves the token
   * (shown to them at creation); unknown, foreign and wrong-token requests
   * all answer the same 404.
   */
  defineRoute(app, {
    method: "POST",
    url: "/v1/invitations/:id/email",
    summary: "Queue the invitation e-mail again",
    tag: "invitations",
    access: "active",
    buckets: ["invitations"],
    params: idParams,
    body: resendBody,
    response: resendSchema,
    successStatus: 202,
    handler: async ({ req, params, body }) => {
      if (!env.inviteSealKey) {
        throw new HttpError(503, "email_disabled", "Invitation e-mail is not configured");
      }
      return withAccess(req, pools, async ({ tx }) => ({
        invitation_id: params.id,
        email_delivery: await queueEmail(tx, env, params.id, body.token),
      }));
    },
  });

  /** Join pre-flight (public): confirms the link and shows the bound e-mail. */
  defineRoute(app, {
    method: "POST",
    url: "/v1/join/validate",
    summary: "Check an invitation token before joining",
    tag: "join",
    access: "public",
    buckets: ["public"],
    body: z.object({ token: tokenField }),
    response: validateSchema,
    handler: async ({ body }) =>
      withAnon(pools.api, async (tx) =>
        firstRow<{ r: z.input<typeof validateSchema> }>(
          await tx.execute(sql`select public.validate_invitation_token(${body.token}) as r`),
        )!.r,
      ),
  });

  /**
   * Redeem an invitation (public). New e-mail → account created with
   * `password`. Existing account → the caller must send that account's
   * Bearer token (verified exactly like any user route; invalid → 401).
   */
  defineRoute(app, {
    method: "POST",
    url: "/v1/join/redeem",
    summary: "Redeem an invitation",
    tag: "join",
    access: "public",
    buckets: ["public"],
    body: redeemBody,
    response: redeemSchema,
    handler: async ({ req, body }) => {
      if (body.password) {
        const verdict = await passwordCheck(body.password);
        if (!verdict.ok) throw new HttpError(422, "weak_password", verdict.message);
      }
      const run = async (tx: Tx) => {
        const r = firstRow<{ r: Record<string, unknown> }>(
          await tx.execute(
            sql`select public.redeem_invitation(${body.token}, ${body.password ?? null}, ${JSON.stringify(body.profile)}::jsonb) as r`,
          ),
        )!.r;
        // Narrowed on purpose: auth_user_id / inviter_id stay server-side.
        return {
          success: r["success"] as true,
          member_id: String(r["member_id"]),
          email: String(r["email"]),
          joined_via_invitation_id: String(r["joined_via_invitation_id"]),
        };
      };
      if (req.headers.authorization !== undefined) {
        req.principal = await authenticator.verify(req.headers.authorization);
        return withUser(pools.api, req.principal, run);
      }
      return withAnon(pools.api, run);
    },
  });

  /**
   * Password pre-check for the signup page (public). Same rules as the join
   * route; the page calls it before GoTrue signUp. Always 200 with a verdict.
   */
  defineRoute(app, {
    method: "POST",
    url: "/v1/password-check",
    summary: "Check a new password against the length, common-password and breach rules",
    tag: "join",
    access: "public",
    buckets: ["public"],
    body: z.strictObject({ password: z.string().min(1).max(256) }),
    response: passwordCheckSchema,
    handler: async ({ body }) => passwordCheck(body.password),
  });
}
