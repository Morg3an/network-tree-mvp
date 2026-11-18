import { z } from "zod";

/**
 * Response contracts for member-facing rows. `looseObject` keeps columns a
 * later migration adds (select * parity with PostgREST); the listed fields
 * are the ones clients may rely on. z.guid() accepts any 8-4-4-4-12 hex id.
 */
export const memberSchema = z.looseObject({
  id: z.guid(),
  auth_id: z.guid(),
  standing_score: z.number(),
  status: z.enum(["active", "suspended", "revoked", "pending"]),
  metadata: z.record(z.string(), z.unknown()),
  created_at: z.string(),
  updated_at: z.string(),
});

export const identitySignalSchema = z.looseObject({
  id: z.guid(),
  member_id: z.guid(),
  signal: z.string(),
  source: z.string(),
  signal_metadata: z.record(z.string(), z.unknown()).nullable(),
  created_at: z.string(),
});

export const statusHistorySchema = z.looseObject({
  id: z.guid(),
  member_id: z.guid(),
  from_status: z.string(),
  to_status: z.string(),
  reason: z.string().nullable(),
  decided_at: z.string(),
});

export const openSanctionSchema = z.object({
  sanction_id: z.guid(),
  member_id: z.guid(),
  state: z.string(),
  reason: z.string(),
  raised_by: z.guid(),
  raised_at: z.string(),
});
