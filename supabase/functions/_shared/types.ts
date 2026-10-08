// supabase/functions/_shared/types.ts

/**
 * Public schema ledger types
 */
export type MemberStatus = 'active' | 'suspended' | 'revoked';

export interface MemberRecord {
  id: string;
  auth_id: string;
  standing_score: number;
  status: MemberStatus | string;
  metadata: Record<string, unknown>;
  created_at?: string;
  updated_at?: string;
}

export type ValueEventStatus = 'pending_confirmation' | 'confirmed' | 'rejected';

export interface ValueEventRecord {
  id: string;
  actor_id: string;
  amount: number;
  currency: string;
  approver_1_id: string | null;
  approver_2_id: string | null;
  status?: ValueEventStatus | string;
  metadata: Record<string, unknown>;
  created_at: string;
}

export interface JoiningEdgeRecord {
  id: string;
  inviter_id: string;
  invitee_id: string;
  metadata?: Record<string, unknown>;
  created_at: string;
}

export interface BackingRecord {
  id: string;
  backer_id: string;
  backed_id: string;
  stake_amount: number;
  created_at: string;
}

export interface RewardShareRecord {
  id: string;
  event_id: string;
  beneficiary_id: string;
  amount: number;
  depth: number;
  created_at: string;
}

/**
 * ERPNext Frappe REST & Webhook types
 */
export interface ERPNextDoc extends Record<string, unknown> {
  doctype?: string;
  name?: string;
  id?: string;
  status?: string;
  opportunity_status?: string;
  deal_status?: string;
  stage?: string;
  workflow_state?: string;
  amount?: number | string;
  deal_value?: number | string;
  opportunity_amount?: number | string;
  currency?: string;
  contact_email?: string;
  email_id?: string;
  email?: string;
  contact_id?: string;
  contact?: string;
  contact_person?: string;
  party_name?: string;
  actor_id?: string;
  member_id?: string;
  approver_1_id?: string;
  approver_2_id?: string;
  is_won?: boolean;
  won?: boolean;
  confirmed?: boolean;
}

export interface ERPNextWebhookPayload extends Record<string, unknown> {
  doc?: ERPNextDoc;
  data?: ERPNextDoc;
  doctype?: string;
  name?: string;
  status?: string;
  amount?: number | string;
  currency?: string;
  email?: string;
  event?: string;
  event_type?: string;
  event_reference?: string;
  deal_id?: string;
}

/**
 * Standard Webhook Success/Error Response Payloads
 */
export interface WebhookSuccessResponse {
  success: boolean;
  message?: string;
  duplicate?: boolean;
  event_id?: string;
  deal_id?: string;
  actor_id?: string;
  amount?: number;
  currency?: string;
  status?: string;
  action?: string;
  contact_id?: string;
  member_id?: string;
  standing_score?: number;
  rating_badge?: string;
  erpnext_write_back?: Record<string, unknown>;
  erpnext_response?: unknown;
}

export interface WebhookErrorResponse {
  error: string;
  code?: string | number;
}
