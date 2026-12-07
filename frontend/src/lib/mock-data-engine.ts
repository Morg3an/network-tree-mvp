// frontend/src/lib/mock-data-engine.ts
//
// Mock Data Engine: Perfectly replicates the database state from supabase/fixtures/rewards_demo.sql.
// Provides in-memory persistence, RPC simulation, and authentication simulation
// for admin1@networktree.io, partner@networktree.io, and member2@networktree.io.

import {
  DEFAULT_REWARD_MATURITY,
  rewardPayableAt,
  shareAvailable,
  shareMaturing,
  type RewardMaturityRule,
} from "./reward-maturity";
import { planRewardShares, type MemberStatus } from "./reward-split";
import {
  POLICY_VERSION,
  consentItems,
  consentProfileError,
  type ConsentProfile,
} from "./policies";
import {
  formatEat,
  nairobiDayStart,
  normalizeKePhone,
  payoutDestinationHint,
  payoutFreezeEndsAt,
} from "./payout-format";

export function safeUuid(): string {
  if (
    typeof crypto !== "undefined" &&
    typeof crypto.randomUUID === "function"
  ) {
    return crypto.randomUUID();
  }
  return "xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx".replace(/[xy]/g, (c) => {
    const r = (Math.random() * 16) | 0;
    const v = c === "x" ? r : (r & 0x3) | 0x8;
    return v.toString(16);
  });
}

export interface MockUser {
  id: string; // Auth UUID
  member_id: string; // Member UUID
  email: string;
  full_name: string;
  role: "admin" | "member";
  standing_score: number;
  /** Initial lifecycle status (default active); changes live in the store. */
  status?: MemberStatus;
}

/** status_history row (lifecycle decisions). */
export interface MockStatusChange {
  member_id: string;
  from_status: MemberStatus;
  to_status: MemberStatus;
  reason: string;
  decided_by: string;
  decided_at: string;
}

/** reward_share_status_log row (20261112000000): every void and reinstatement. */
export interface MockShareStatusChange {
  reward_share_id: string;
  from_status: MockRewardShare["status"] | null;
  to_status: MockRewardShare["status"];
  cause: string;
  changed_by: string | null;
  changed_at: string;
}

/** member_consent row (20261120000000): immutable, one per policy. */
export interface MockConsent {
  id: number;
  member_id: string;
  policy: string;
  version: string;
  accepted: boolean;
  source: "signup" | "invitation";
  recorded_at: string;
}

export interface MockInvitation {
  id: string;
  inviter_id: string;
  /** SHA-256-style digest of the one-time token — the raw token is never stored. */
  token_hash: string;
  email: string;
  status: "pending" | "redeemed" | "revoked" | string;
  created_at: string;
  expires_at: string;
  redeemed_by_auth_id: string | null;
  redeemed_at: string | null;
}

export interface MockBacking {
  backer_id: string;
  backed_id: string;
}

export interface MockValueEvent {
  id: string;
  actor_id: string;
  amount: number;
  currency: string;
  approver_1_id: string | null;
  approver_2_id: string | null;
  status: "pending_confirmation" | "confirmed" | "rejected";
  metadata: Record<string, unknown>;
  created_at: string;
}

export interface MockApproval {
  id: string;
  value_event_id: string;
  approver_id: string;
  approval_slot: "approver_1_id" | "approver_2_id";
  approval_type: "admin" | "designated";
  created_at: string;
}

export interface MockRewardShare {
  id: string;
  value_event_id: string;
  recipient_id: string;
  level: 1 | 2;
  amount: number;
  /** Maturity flag driving the redeemable (liquid) balance. */
  status: "payable" | "accrued" | "voided" | "reinstated";
  /** Business-day maturity (20261112000000): NULL only for legacy `payable` rows. */
  payable_at: string | null;
  created_at: string;
}

export interface MockRedemptionRequest {
  id: string;
  member_id: string;
  points_deducted: number;
  fiat_value: number;
  currency: string;
  status: "pending" | "processing" | "paid" | "rejected";
  created_at: string;
  decided_at: string | null;
  decided_by: string | null;
  decided_reason: string | null;
  /** '{}' since 20261118000000; legacy rows carried the payout details here. */
  metadata: Record<string, unknown>;
  // Payout snapshot (20261118000000): NULL only on legacy rows.
  destination_method: "mpesa" | "bank" | null;
  destination_hint: string | null;
  destination_version: number | null;
  gross_amount: number | null;
  tax_rate: number | null;
  tax_withheld: number | null;
  net_amount: number | null;
  approved_by: string | null;
  approved_at: string | null;
  payment_reference: string | null;
}

/** member_payout_profile row (legal name + KRA PIN, verified by another admin). */
export interface MockPayoutProfile {
  member_id: string;
  legal_name: string;
  kra_pin: string;
  kyc_status: "pending" | "verified" | "rejected";
  kyc_decided_by: string | null;
  kyc_decided_at: string | null;
  kyc_note: string | null;
  created_at: string;
  updated_at: string;
}

/** payout_destination row: one saved destination per member. */
export interface MockPayoutDestination {
  member_id: string;
  method: "mpesa" | "bank";
  phone: string | null;
  bank_name: string | null;
  account_number: string | null;
  account_name: string | null;
  version: number;
  changed_at: string;
  created_at: string;
}

/** payout_tax_record row: one immutable row per paid request. */
export interface MockPayoutTaxRecord {
  request_id: string;
  member_id: string;
  legal_name: string;
  kra_pin: string;
  currency: string;
  gross_amount: number;
  tax_rate: number;
  tax_withheld: number;
  net_amount: number;
  destination_method: "mpesa" | "bank";
  destination_hint: string;
  payment_reference: string;
  approved_by: string;
  approved_at: string;
  paid_by: string;
  paid_at: string;
}

/** payout_attempt row (20261119000000): one IntaSend send attempt of a processing request. */
export interface MockPayoutAttempt {
  id: string;
  request_id: string;
  attempt_no: number;
  provider: "intasend";
  channel: "MPESA-B2C" | "PESALINK";
  bank_code: string | null;
  amount: number;
  currency: string;
  idempotency_key: string;
  destination_version: number;
  destination_hint: string;
  legal_name: string;
  kra_pin: string;
  dispatched_by: string;
  status: "queued" | "sending" | "sent" | "succeeded" | "failed" | "unknown";
  name_check: "match" | "mismatch" | "unverified" | null;
  validated_name: string | null;
  tracking_id: string | null;
  file_id: string | null;
  transaction_id: string | null;
  batch_status_code: string | null;
  tx_status_code: string | null;
  status_description: string | null;
  provider_reference: string | null;
  provider_account_name: string | null;
  charge: number | null;
  payment_reference: string | null;
  failure_reason: string | null;
  last_checked_at: string | null;
  settled_at: string | null;
  resolved_by: string | null;
  resolved_at: string | null;
  resolution_note: string | null;
  created_at: string;
  updated_at: string;
}

/**
 * opportunity_tracker row (AGENTS.md §5.6): the ONLY deal-related table that
 * may change freely. Ledger writes still happen exclusively via the
 * erpnext-webhook path.
 */
export interface MockOpportunity {
  id: string;
  member_id: string;
  opportunity_type: "A" | "B" | "D" | "E";
  title: string;
  estimated_value: number | null;
  currency: string | null;
  notes: string | null;
  referred_by_contact_ids: string[];
  status: string;
  /** Live schema column (webhook reconciliation target), mirrors PostgreSQL. */
  erpnext_lead_id: string | null;
  created_at: string;
  updated_at: string;
}

// -----------------------------------------------------------------------------
// SEED IDENTIFIERS (Exact matches from supabase/fixtures/rewards_demo.sql & seed.sql)
// -----------------------------------------------------------------------------
export const SEED_USERS: MockUser[] = [
  {
    id: "a1111111-1111-4111-a111-111111111111",
    member_id: "b1111111-1111-4111-b111-111111111111",
    email: "admin1@networktree.io",
    full_name: "Admin Approver One",
    role: "admin",
    standing_score: 9500, // 5000 initial + 1500 (M1 L2) + 3000 (M2 L2)
  },
  {
    id: "a2222222-2222-4222-a222-222222222222",
    member_id: "b2222222-2222-4222-b222-222222222222",
    email: "admin2@networktree.io",
    full_name: "Admin Approver Two",
    role: "admin",
    standing_score: 11000, // 5000 initial + 6000 (P1 L2)
  },
  {
    id: "a3333333-3333-4333-a333-333333333333",
    member_id: "b3333333-3333-4333-b333-333333333333",
    email: "partner@networktree.io",
    full_name: "Partner Merchant",
    role: "member",
    standing_score: 17000, // 14000 (P1 L1) + 3000 (P2 L2)
  },
  {
    id: "a4444444-4444-4444-a444-444444444444",
    member_id: "b4444444-4444-4444-b444-444444444444",
    email: "member2@networktree.io",
    full_name: "Member Two",
    role: "member",
    standing_score: 10500, // 3500 (M1 L1) + 7000 (M2 L1)
  },
  // Downstream actors
  {
    id: "c1111111-1111-4111-c111-111111111111",
    member_id: "d1111111-1111-4111-d111-111111111111",
    email: "newmember@networktree.io",
    full_name: "New member",
    role: "member",
    standing_score: 0,
  },
  {
    id: "c2222222-2222-4222-c222-222222222222",
    member_id: "d2222222-2222-4222-d222-222222222222",
    email: "client@partner.io",
    full_name: "Acme Partner Client",
    role: "member",
    standing_score: 0,
  },
  {
    id: "c3333333-3333-4333-c333-333333333333",
    member_id: "d3333333-3333-4333-d333-333333333333",
    email: "sub@partner.io",
    full_name: "Beta Sub-Partner",
    role: "member",
    standing_score: 7000, // 7000 (P2 L1)
  },
  {
    id: "c4444444-4444-4444-c444-444444444444",
    member_id: "d4444444-4444-4444-d444-444444444444",
    email: "retail@partner.io",
    full_name: "Retail Merchant",
    role: "member",
    standing_score: 0,
  },
];

// Backing chains from supabase/fixtures/rewards_demo.sql:
// Chain 1: Admin 1 -> Member Two -> New Member
// Chain 2: Admin 2 -> Partner -> Client Alpha
// Chain 3: Partner -> Sub-Partner -> Retail Merchant
export const SEED_BACKING: MockBacking[] = [
  {
    backer_id: "b1111111-1111-4111-b111-111111111111", // Admin 1
    backed_id: "b4444444-4444-4444-b444-444444444444", // Member Two
  },
  {
    backer_id: "b4444444-4444-4444-b444-444444444444", // Member Two
    backed_id: "d1111111-1111-4111-d111-111111111111", // New Member
  },
  {
    backer_id: "b2222222-2222-4222-b222-222222222222", // Admin 2
    backed_id: "b3333333-3333-4333-b333-333333333333", // Partner
  },
  {
    backer_id: "b3333333-3333-4333-b333-333333333333", // Partner
    backed_id: "d2222222-2222-4222-d222-222222222222", // Acme Client Alpha
  },
  {
    backer_id: "b3333333-3333-4333-b333-333333333333", // Partner
    backed_id: "d3333333-3333-4333-d333-333333333333", // Sub-Partner
  },
  {
    backer_id: "d3333333-3333-4333-d333-333333333333", // Sub-Partner
    backed_id: "d4444444-4444-4444-d444-444444444444", // Retail Merchant
  },
];

// Value Events from supabase/fixtures/rewards_demo.sql:
// M1: 5,000 KES (Confirmed, Member Two L1 3,500)
// M2: 10,000 KES (Confirmed, Member Two L1 7,000)
// P1: 20,000 KES (Confirmed, Partner L1 14,000)
// P2: 10,000 KES (Confirmed, Partner L2 3,000, Sub-Partner L1 7,000)
// P3: 15,000 KES (Pending, Admin 1 signed, awaiting Admin 2 co-signer, Partner L1 10,500)
export const SEED_EVENTS: MockValueEvent[] = [
  {
    id: "f1111111-1111-4111-f111-111111111111",
    actor_id: "d1111111-1111-4111-d111-111111111111", // New member
    amount: 5000,
    currency: "KES",
    approver_1_id: "b1111111-1111-4111-b111-111111111111",
    approver_2_id: "b2222222-2222-4222-b222-222222222222",
    status: "confirmed",
    metadata: {
      event_reference: "DEAL-M1-5K",
      description: "New member seeded deal 1",
      erpnext_deal_id: "DEAL-M1-5K",
      actor_name: "New member",
    },
    created_at: new Date(Date.now() - 2 * 86400000).toISOString(),
  },
  {
    id: "f2222222-2222-4222-f222-222222222222",
    actor_id: "d1111111-1111-4111-d111-111111111111", // New member
    amount: 10000,
    currency: "KES",
    approver_1_id: "b1111111-1111-4111-b111-111111111111",
    approver_2_id: "b2222222-2222-4222-b222-222222222222",
    status: "confirmed",
    metadata: {
      event_reference: "DEAL-M2-10K",
      description: "New member seeded deal 2",
      erpnext_deal_id: "DEAL-M2-10K",
      actor_name: "New member",
    },
    created_at: new Date(Date.now() - 86400000).toISOString(),
  },
  {
    id: "f3333333-3333-4333-f333-333333333333",
    actor_id: "d2222222-2222-4222-d222-222222222222", // Acme Client
    amount: 20000,
    currency: "KES",
    approver_1_id: "b1111111-1111-4111-b111-111111111111",
    approver_2_id: "b2222222-2222-4222-b222-222222222222",
    status: "confirmed",
    metadata: {
      event_reference: "DEAL-P1-20K",
      description: "Acme Enterprise Platform License",
      erpnext_deal_id: "DEAL-P1-20K",
      actor_name: "Acme Partner Client",
    },
    created_at: new Date(Date.now() - 3 * 86400000).toISOString(),
  },
  {
    id: "f4444444-4444-4444-f444-444444444444",
    actor_id: "d4444444-4444-4444-d444-444444444444", // Retail Merchant
    amount: 10000,
    currency: "KES",
    approver_1_id: "b1111111-1111-4111-b111-111111111111",
    approver_2_id: "b2222222-2222-4222-b222-222222222222",
    status: "confirmed",
    metadata: {
      event_reference: "DEAL-P2-10K",
      description: "Retail Expansion Milestone",
      erpnext_deal_id: "DEAL-P2-10K",
      actor_name: "Retail Merchant",
    },
    created_at: new Date(Date.now() - 2 * 86400000).toISOString(),
  },
  {
    id: "f5555555-5555-4555-f555-555555555555",
    actor_id: "d2222222-2222-4222-d222-222222222222", // Acme Client
    amount: 15000,
    currency: "KES",
    approver_1_id: "b1111111-1111-4111-b111-111111111111", // Admin 1 signed
    approver_2_id: null, // Awaiting co-signer (Admin 2)
    status: "pending_confirmation",
    metadata: {
      event_reference: "DEAL-P3-15K",
      description: "Hardware Pilot Integration",
      erpnext_deal_id: "DEAL-P3-15K",
      actor_name: "Acme Partner Client",
    },
    created_at: new Date(Date.now() - 4 * 3600000).toISOString(),
  },
];

export const SEED_APPROVALS: MockApproval[] = [
  {
    id: "10000000-0000-0000-0000-000000000001",
    value_event_id: "f1111111-1111-4111-f111-111111111111",
    approver_id: "b1111111-1111-4111-b111-111111111111",
    approval_slot: "approver_1_id",
    approval_type: "admin",
    created_at: new Date(Date.now() - 2 * 86400000).toISOString(),
  },
  {
    id: "10000000-0000-0000-0000-000000000002",
    value_event_id: "f1111111-1111-4111-f111-111111111111",
    approver_id: "b2222222-2222-4222-b222-222222222222",
    approval_slot: "approver_2_id",
    approval_type: "admin",
    created_at: new Date(Date.now() - 2 * 86400000).toISOString(),
  },
  {
    id: "10000000-0000-0000-0000-000000000003",
    value_event_id: "f2222222-2222-4222-f222-222222222222",
    approver_id: "b1111111-1111-4111-b111-111111111111",
    approval_slot: "approver_1_id",
    approval_type: "admin",
    created_at: new Date(Date.now() - 86400000).toISOString(),
  },
  {
    id: "10000000-0000-0000-0000-000000000004",
    value_event_id: "f2222222-2222-4222-f222-222222222222",
    approver_id: "b2222222-2222-4222-b222-222222222222",
    approval_slot: "approver_2_id",
    approval_type: "admin",
    created_at: new Date(Date.now() - 86400000).toISOString(),
  },
  {
    id: "10000000-0000-0000-0000-000000000005",
    value_event_id: "f3333333-3333-4333-f333-333333333333",
    approver_id: "b1111111-1111-4111-b111-111111111111",
    approval_slot: "approver_1_id",
    approval_type: "admin",
    created_at: new Date(Date.now() - 3 * 86400000).toISOString(),
  },
  {
    id: "10000000-0000-0000-0000-000000000006",
    value_event_id: "f3333333-3333-4333-f333-333333333333",
    approver_id: "b2222222-2222-4222-b222-222222222222",
    approval_slot: "approver_2_id",
    approval_type: "admin",
    created_at: new Date(Date.now() - 3 * 86400000).toISOString(),
  },
  {
    id: "10000000-0000-0000-0000-000000000007",
    value_event_id: "f4444444-4444-4444-f444-444444444444",
    approver_id: "b1111111-1111-4111-b111-111111111111",
    approval_slot: "approver_1_id",
    approval_type: "admin",
    created_at: new Date(Date.now() - 2 * 86400000).toISOString(),
  },
  {
    id: "10000000-0000-0000-0000-000000000008",
    value_event_id: "f4444444-4444-4444-f444-444444444444",
    approver_id: "b2222222-2222-4222-b222-222222222222",
    approval_slot: "approver_2_id",
    approval_type: "admin",
    created_at: new Date(Date.now() - 2 * 86400000).toISOString(),
  },
  {
    id: "10000000-0000-0000-0000-000000000009",
    value_event_id: "f5555555-5555-4555-f555-555555555555",
    approver_id: "b1111111-1111-4111-b111-111111111111",
    approval_slot: "approver_1_id",
    approval_type: "admin",
    created_at: new Date(Date.now() - 4 * 3600000).toISOString(),
  },
];

export const SEED_REWARD_SHARES: MockRewardShare[] = [
  // M1 (5,000 KES): Member Two L1 3,500; Admin 1 L2 1,500
  {
    id: "20000000-0000-0000-0000-000000000001",
    value_event_id: "f1111111-1111-4111-f111-111111111111",
    recipient_id: "b4444444-4444-4444-b444-444444444444", // Member Two
    level: 1,
    amount: 3500,
    status: "payable",
    payable_at: null,
    created_at: new Date(Date.now() - 2 * 86400000).toISOString(),
  },
  {
    id: "20000000-0000-0000-0000-000000000002",
    value_event_id: "f1111111-1111-4111-f111-111111111111",
    recipient_id: "b1111111-1111-4111-b111-111111111111", // Admin 1
    level: 2,
    amount: 1500,
    status: "payable",
    payable_at: null,
    created_at: new Date(Date.now() - 2 * 86400000).toISOString(),
  },
  // M2 (10,000 KES): Member Two L1 7,000; Admin 1 L2 3,000
  {
    id: "20000000-0000-0000-0000-000000000003",
    value_event_id: "f2222222-2222-4222-f222-222222222222",
    recipient_id: "b4444444-4444-4444-b444-444444444444", // Member Two
    level: 1,
    amount: 7000,
    status: "payable",
    payable_at: null,
    created_at: new Date(Date.now() - 86400000).toISOString(),
  },
  {
    id: "20000000-0000-0000-0000-000000000004",
    value_event_id: "f2222222-2222-4222-f222-222222222222",
    recipient_id: "b1111111-1111-4111-b111-111111111111", // Admin 1
    level: 2,
    amount: 3000,
    status: "payable",
    payable_at: null,
    created_at: new Date(Date.now() - 86400000).toISOString(),
  },
  // P1 (20,000 KES): Partner L1 14,000; Admin 2 L2 6,000
  {
    id: "20000000-0000-0000-0000-000000000005",
    value_event_id: "f3333333-3333-4333-f333-333333333333",
    recipient_id: "b3333333-3333-4333-b333-333333333333", // Partner
    level: 1,
    amount: 14000,
    status: "payable",
    payable_at: null,
    created_at: new Date(Date.now() - 3 * 86400000).toISOString(),
  },
  {
    id: "20000000-0000-0000-0000-000000000006",
    value_event_id: "f3333333-3333-4333-f333-333333333333",
    recipient_id: "b2222222-2222-4222-b222-222222222222", // Admin 2
    level: 2,
    amount: 6000,
    status: "payable",
    payable_at: null,
    created_at: new Date(Date.now() - 3 * 86400000).toISOString(),
  },
  // P2 (10,000 KES): Sub-Partner L1 7,000; Partner L2 3,000
  {
    id: "20000000-0000-0000-0000-000000000007",
    value_event_id: "f4444444-4444-4444-f444-444444444444",
    recipient_id: "d3333333-3333-4333-d333-333333333333", // Sub-Partner
    level: 1,
    amount: 7000,
    status: "payable",
    payable_at: null,
    created_at: new Date(Date.now() - 2 * 86400000).toISOString(),
  },
  {
    id: "20000000-0000-0000-0000-000000000008",
    value_event_id: "f4444444-4444-4444-f444-444444444444",
    recipient_id: "b3333333-3333-4333-b333-333333333333", // Partner
    level: 2,
    amount: 3000,
    status: "payable",
    payable_at: null,
    created_at: new Date(Date.now() - 2 * 86400000).toISOString(),
  },
  // P3 (15,000 KES): Partner L1 10,500 (seeded pending share from supabase/fixtures/rewards_demo.sql lines 207-210)
  {
    id: "20000000-0000-0000-0000-000000000009",
    value_event_id: "f5555555-5555-4555-f555-555555555555",
    recipient_id: "b3333333-3333-4333-b333-333333333333", // Partner
    level: 1,
    amount: 10500,
    status: "payable",
    payable_at: null,
    created_at: new Date(Date.now() - 4 * 3600000).toISOString(),
  },
];

export const SEED_RULES: Record<string, unknown> = {
  currency_default: "KES",
  reward_percentages: { level_1: 0.7, level_2: 0.3 },
  score_decay: { decay_percent: 0.05, period_days: 30, vouch_grace_days: 14 },
  cash_redemption: { conversion_rate: 1.0, min_points: 500 },
  reward_maturity: DEFAULT_REWARD_MATURITY,
  // Migrations seed payout_controls PAUSED; the demo (like seed.sql) unpauses it.
  payout_controls: {
    paused: false,
    max_per_payout: 50000,
    max_per_member_day: 100000,
    max_global_day: 500000,
    destination_freeze_hours: 72,
  },
  payout_tax: { withholding_rate: 0, threshold: 0 },
};

/** The Partner can redeem in the demo: verified profile, destination past its freeze. */
export const SEED_PAYOUT_PROFILES: MockPayoutProfile[] = [
  {
    member_id: "b3333333-3333-4333-b333-333333333333",
    legal_name: "Partner Demo Member",
    kra_pin: "A000000001Z",
    kyc_status: "verified",
    kyc_decided_by: "b1111111-1111-4111-b111-111111111111",
    kyc_decided_at: "2026-10-25T09:00:00.000Z",
    kyc_note: null,
    created_at: "2026-10-24T09:00:00.000Z",
    updated_at: "2026-10-25T09:00:00.000Z",
  },
];

export const SEED_PAYOUT_DESTINATIONS: MockPayoutDestination[] = [
  {
    member_id: "b3333333-3333-4333-b333-333333333333",
    method: "mpesa",
    phone: "254700000001",
    bank_name: null,
    account_number: null,
    account_name: null,
    version: 1,
    changed_at: "2026-10-24T09:00:00.000Z",
    created_at: "2026-10-24T09:00:00.000Z",
  },
];

export interface MockGroup {
  id: string;
  name: string;
  description: string | null;
  admin_only: boolean;
  min_standing_score: number | null;
  created_at: string;
  archived_at: string | null;
  join_policy: "open" | "request" | "invite";
  capacity: number | null;
  visibility: "listed" | "unlisted";
  posting_policy: "members" | "leads";
  conduct_text: string | null;
  conduct_version: number;
}

export interface MockGroupMembership {
  id: string;
  group_id: string;
  member_id: string;
  status: "pending" | "invited" | "active" | "rejected" | "left" | "removed";
  created_at: string;
  decided_at: string | null;
  decided_by: string | null;
  decided_reason: string | null;
  role: "member" | "lead";
  conduct_version_accepted: number | null;
  invited_by: string | null;
}

/** create_group / update_group input (20261204000000). */
export interface GroupRulesInput {
  name: string;
  description?: string | null;
  admin_only?: boolean;
  min_standing_score?: number | null;
  join_policy: "open" | "request" | "invite";
  capacity?: number | null;
  visibility: "listed" | "unlisted";
  posting_policy: "members" | "leads";
  conduct_text?: string | null;
}

/** public.group_event (20261205000000), minus reminder bookkeeping. */
export interface MockGroupEvent {
  id: string;
  group_id: string;
  title: string;
  description: string | null;
  starts_at: string;
  ends_at: string;
  location_kind: "in_person" | "online";
  location: string | null;
  meeting_url: string | null;
  capacity: number | null;
  status: "draft" | "published" | "cancelled";
  cancel_reason: string | null;
  created_by: string;
  created_at: string;
  updated_at: string;
  published_at: string | null;
  cancelled_at: string | null;
  cancelled_by: string | null;
}

export interface GroupEventInput {
  title: string;
  description: string | null;
  starts_at: string;
  ends_at: string;
  location_kind: "in_person" | "online";
  location: string | null;
  meeting_url: string | null;
  capacity: number | null;
}

export interface MockGroupEventRsvp {
  event_id: string;
  member_id: string;
  status: "going" | "waitlisted" | "maybe" | "declined";
  responded_at: string;
  attended: boolean | null;
  attendance_marked_by: string | null;
  attendance_marked_at: string | null;
}

/** public.group_message (20261206000000). */
export interface MockGroupMessage {
  id: string;
  group_id: string;
  author_id: string;
  body: string | null;
  created_at: string;
  edited_at: string | null;
  deleted_at: string | null;
  hidden_at: string | null;
  hidden_by: string | null;
  hidden_reason: string | null;
  pinned_at: string | null;
  pinned_by: string | null;
}

export interface MockGroupMessageReport {
  id: string;
  message_id: string;
  reporter_id: string;
  reason: string;
  created_at: string;
  resolved_at: string | null;
  resolved_by: string | null;
  resolution: "hidden" | "dismissed" | null;
}

const GROUP_RULE_DEFAULTS = {
  join_policy: "request",
  capacity: null,
  visibility: "listed",
  posting_policy: "members",
  conduct_text: null,
  conduct_version: 0,
} as const;

export const SEED_GROUPS: MockGroup[] = [
  {
    id: "c1111111-1111-4111-c111-111111111111",
    name: "Software Engineering",
    description:
      "Practice area for build squads, delivery guilds and peer mentorship.",
    admin_only: false,
    min_standing_score: null,
    created_at: "2026-10-24T09:00:00.000Z",
    archived_at: null,
    ...GROUP_RULE_DEFAULTS,
  },
  {
    id: "c2222222-2222-4222-c222-222222222222",
    name: "Cloud & Infrastructure",
    description: "Practice area for platform, DevOps and cloud members.",
    admin_only: false,
    min_standing_score: 0,
    created_at: "2026-10-24T09:00:00.000Z",
    archived_at: null,
    ...GROUP_RULE_DEFAULTS,
  },
];

/** ERPNext status values are preserved in mock tracker rows for UI coverage. */
export const SEED_OPPORTUNITIES: MockOpportunity[] = [
  {
    id: "30000000-0000-4000-8000-000000000001",
    member_id: "b3333333-3333-4333-b333-333333333333",
    opportunity_type: "B",
    title: "Enterprise platform expansion",
    estimated_value: 250000,
    currency: "KES",
    notes: "Signed engagement received through ERPNext.",
    referred_by_contact_ids: [],
    status: "Converted",
    erpnext_lead_id: "OPP-SEED-CONVERTED-001",
    created_at: "2026-10-20T09:00:00.000Z",
    updated_at: "2026-10-21T14:30:00.000Z",
  },
];

// -----------------------------------------------------------------------------
// IN-MEMORY MOCK STORE
// -----------------------------------------------------------------------------
class MockDataStore {
  users: MockUser[] = [...SEED_USERS];
  backing: MockBacking[] = [...SEED_BACKING];
  events: MockValueEvent[] = [...SEED_EVENTS];
  approvals: MockApproval[] = [...SEED_APPROVALS];
  rewardShares: MockRewardShare[] = [...SEED_REWARD_SHARES];
  rules: Record<string, unknown> = { ...SEED_RULES };
  redemptions: MockRedemptionRequest[] = [];
  payoutProfiles: MockPayoutProfile[] = SEED_PAYOUT_PROFILES.map((p) => ({
    ...p,
  }));
  payoutDestinations: MockPayoutDestination[] = SEED_PAYOUT_DESTINATIONS.map(
    (d) => ({ ...d }),
  );
  payoutTaxRecords: MockPayoutTaxRecord[] = [];
  payoutAttempts: MockPayoutAttempt[] = [];
  invitations: MockInvitation[] = [];
  groups: MockGroup[] = SEED_GROUPS.map((g) => ({ ...g }));
  groupMemberships: MockGroupMembership[] = [];
  groupEvents: MockGroupEvent[] = [];
  groupEventRsvps: MockGroupEventRsvp[] = [];
  groupMessages: MockGroupMessage[] = [];
  groupMessageReports: MockGroupMessageReport[] = [];
  opportunities: MockOpportunity[] = [...SEED_OPPORTUNITIES];
  /** Lifecycle status overrides (seed objects stay untouched). */
  memberStatuses = new Map<string, MemberStatus>();
  statusHistory: MockStatusChange[] = [];
  shareStatusLog: MockShareStatusChange[] = [];
  consents: MockConsent[] = [];
  skillVouches: {
    id: string;
    member_id: string;
    vouched_by_member_id: string;
    skill: string;
    created_at: string;
  }[] = [];
  signals: {
    member_id: string;
    signal: string;
    source: string;
    created_at: string;
  }[] = [
    {
      member_id: "b1111111-1111-4111-b111-111111111111",
      signal: "email_verified",
      source: "auth",
      created_at: new Date().toISOString(),
    },
    {
      member_id: "b2222222-2222-4222-b222-222222222222",
      signal: "email_verified",
      source: "auth",
      created_at: new Date().toISOString(),
    },
    {
      member_id: "b3333333-3333-4333-b333-333333333333",
      signal: "email_verified",
      source: "auth",
      created_at: new Date().toISOString(),
    },
    {
      member_id: "b3333333-3333-4333-b333-333333333333",
      signal: "erpnext_contact_mapped",
      source: "webhook",
      created_at: new Date().toISOString(),
    },
    {
      member_id: "b4444444-4444-4444-b444-444444444444",
      signal: "email_verified",
      source: "auth",
      created_at: new Date().toISOString(),
    },
    {
      member_id: "b4444444-4444-4444-b444-444444444444",
      signal: "erpnext_contact_mapped",
      source: "webhook",
      created_at: new Date().toISOString(),
    },
  ];

  currentUser: MockUser | null = null;
  private listeners: (() => void)[] = [];

  constructor() {
    // Restore or default to Member Two or Partner
    const storedUserId =
      typeof window !== "undefined"
        ? localStorage.getItem("mock_current_auth_id")
        : null;
    if (storedUserId) {
      this.currentUser = this.users.find((u) => u.id === storedUserId) ?? null;
    }
  }

  subscribe(listener: () => void) {
    this.listeners.push(listener);
    return () => {
      this.listeners = this.listeners.filter((l) => l !== listener);
    };
  }

  private notify() {
    this.listeners.forEach((l) => l());
  }

  reset() {
    this.users = [...SEED_USERS];
    this.backing = [...SEED_BACKING];
    this.events = [...SEED_EVENTS];
    this.approvals = [...SEED_APPROVALS];
    this.rewardShares = [...SEED_REWARD_SHARES];
    this.rules = { ...SEED_RULES };
    this.redemptions = [];
    this.payoutProfiles = SEED_PAYOUT_PROFILES.map((p) => ({ ...p }));
    this.payoutDestinations = SEED_PAYOUT_DESTINATIONS.map((d) => ({ ...d }));
    this.payoutTaxRecords = [];
    this.payoutAttempts = [];
    this.invitations = [];
    this.groups = SEED_GROUPS.map((g) => ({ ...g }));
    this.groupMemberships = [];
    this.groupEvents = [];
    this.groupEventRsvps = [];
    this.groupMessages = [];
    this.groupMessageReports = [];
    this.opportunities = [...SEED_OPPORTUNITIES];
    this.skillVouches = [];
    this.memberStatuses = new Map();
    this.statusHistory = [];
    this.shareStatusLog = [];
    this.consents = [];
    this.notify();
  }

  /** member.status, as the live table would return it. */
  memberStatus(memberId: string): MemberStatus | undefined {
    const user = this.users.find((u) => u.member_id === memberId);
    if (!user) return undefined;
    return this.memberStatuses.get(memberId) ?? user.status ?? "active";
  }

  setCurrentUser(userOrEmail: MockUser | string | null) {
    if (typeof userOrEmail === "string") {
      this.currentUser =
        this.users.find((u) => u.email === userOrEmail.toLowerCase().trim()) ??
        null;
    } else {
      this.currentUser = userOrEmail;
    }

    if (typeof window !== "undefined") {
      if (this.currentUser) {
        localStorage.setItem("mock_current_auth_id", this.currentUser.id);
      } else {
        localStorage.removeItem("mock_current_auth_id");
      }
    }
    this.notify();
  }

  // RPC: is_admin
  isAdmin(authId?: string): boolean {
    const id = authId ?? this.currentUser?.id;
    const user = this.users.find((u) => u.id === id);
    // Live is_admin(): an active member with an admin role.
    return (
      user?.role === "admin" && this.memberStatus(user.member_id) === "active"
    );
  }

  // RPC: confirm_value_event
  confirmValueEvent(eventId: string, callerAuthId?: string) {
    const authId = callerAuthId ?? this.currentUser?.id;
    const caller = this.users.find((u) => u.id === authId);
    if (!caller) throw new Error("Authentication required");
    if (!this.isAdmin(caller.id))
      throw new Error(
        "Not authorized: only administrators can sign off value events",
      );

    const event = this.events.find((e) => e.id === eventId);
    if (!event) throw new Error("Value event not found");
    if (event.actor_id === caller.member_id)
      throw new Error("You cannot approve your own value event");

    if (event.status === "confirmed") {
      return {
        success: true,
        message: "This event is already fully confirmed",
        event_id: eventId,
        fully_confirmed: true,
        reward_shares_created: 0,
      };
    }

    // Check if already approved by caller
    const existing = this.approvals.find(
      (a) => a.value_event_id === eventId && a.approver_id === caller.member_id,
    );
    if (existing) {
      return {
        success: true,
        message: "You have already approved this event",
        event_id: eventId,
        already_approved: true,
        fully_confirmed:
          event.approver_1_id !== null && event.approver_2_id !== null,
        reward_shares_created: 0,
      };
    }

    const field: "approver_1_id" | "approver_2_id" = event.approver_1_id
      ? "approver_2_id"
      : "approver_1_id";
    const fullyConfirmed =
      field === "approver_2_id" || event.approver_2_id !== null;

    // Plan the mint BEFORE touching the slot or the approval: a hold (22023)
    // rolls back the final signature in the database, so nothing may change.
    const alreadyMinted = this.rewardShares.some(
      (rs) => rs.value_event_id === eventId,
    );
    const planned =
      fullyConfirmed && !alreadyMinted
        ? planRewardShares({
            actorId: event.actor_id,
            amount: event.amount,
            metadata: event.metadata,
            backerOf: (id) =>
              this.backing.find((b) => b.backed_id === id)?.backer_id,
            statusOf: (id) => this.memberStatus(id),
            percentages: this.rules["reward_percentages"],
          })
        : [];

    event[field] = caller.member_id;
    this.approvals.push({
      id: safeUuid(),
      value_event_id: eventId,
      approver_id: caller.member_id,
      approval_slot: field,
      approval_type: "admin",
      created_at: new Date().toISOString(),
    });

    let sharesCreated = 0;
    if (fullyConfirmed) {
      event.status = "confirmed";
      const mintedAt = new Date();
      const payableAt = rewardPayableAt(
        mintedAt,
        this.rules["reward_maturity"] as RewardMaturityRule | undefined,
      ).toISOString();
      for (const share of planned) {
        const id = safeUuid();
        this.rewardShares.push({
          id,
          value_event_id: eventId,
          recipient_id: share.recipient_id,
          level: share.level,
          amount: share.amount,
          status: share.status,
          payable_at: payableAt,
          created_at: mintedAt.toISOString(),
        });
        if (share.status === "voided") {
          this.shareStatusLog.push({
            reward_share_id: id,
            from_status: null,
            to_status: "voided",
            cause: "minted_to_inactive_recipient",
            changed_by: caller.member_id,
            changed_at: mintedAt.toISOString(),
          });
        }
        sharesCreated++;
      }
    }

    this.notify();
    return {
      success: true,
      message: "Value event approved successfully",
      event_id: eventId,
      approved_as: field,
      approved_by: caller.member_id,
      fully_confirmed: fullyConfirmed,
      reward_shares_created: sharesCreated,
    };
  }

  emitMockWebhook(
    actorId: string | undefined,
    amount: number,
    reference: string,
    currency: string,
    trackerId?: string,
  ) {
    const actor =
      this.users.find((user) => user.member_id === actorId) ??
      this.users.find((user) => user.role === "member");
    if (!actor) throw new Error("No mock actor is available");
    if (!Number.isFinite(amount) || amount <= 0)
      throw new Error("Amount must be greater than zero");
    const event: MockValueEvent = {
      id: safeUuid(),
      actor_id: actor.member_id,
      amount,
      currency,
      approver_1_id: null,
      approver_2_id: null,
      status: "pending_confirmation",
      metadata: {
        event_reference: reference,
        description: "ERPNext webhook: Deal won",
        erpnext_deal_id: reference,
        actor_name: actor.full_name,
        ...this.captureAttribution(actor.member_id, trackerId),
      },
      created_at: new Date().toISOString(),
    };
    this.events.unshift(event);
    this.notify();
    return event;
  }

  /**
   * D3 (20261109000003): co-referrers are frozen from the tracker the deal
   * names, never from the payload. Same keys as ingest_erpnext_opportunity.
   */
  private captureAttribution(
    actorId: string,
    trackerId: string | undefined,
  ): Record<string, unknown> {
    const tracker = trackerId
      ? this.opportunities.find((o) => o.id === trackerId)
      : undefined;
    if (!tracker) return { attribution_source: "none" };
    if (tracker.member_id !== actorId)
      return {
        attribution_source: "none",
        attribution_note: "tracker_owner_mismatch",
      };
    const ids = [...new Set(tracker.referred_by_contact_ids.filter(Boolean))];
    if (ids.length === 0) return { attribution_source: "tracker" };
    const unknown = ids.filter((id) => this.memberStatus(id) === undefined);
    const inactive = ids.filter((id) => {
      const status = this.memberStatus(id);
      return status !== undefined && status !== "active";
    });
    const includesActor = ids.includes(actorId);
    return {
      attribution_source: "tracker",
      l1_attribution_override: ids,
      l1_attribution_check: {
        status:
          unknown.length || inactive.length || includesActor ? "hold" : "ok",
        unknown_ids: unknown,
        inactive_ids: inactive,
        includes_actor: includesActor,
      },
    };
  }

  // RPC: get_dashboard_summary. Pending rewards are projections only; this
  // method intentionally does not add a reward share for a pending event.
  getDashboardSummary(callerAuthId?: string) {
    const authId = callerAuthId ?? this.currentUser?.id;
    const caller = this.users.find((u) => u.id === authId);
    if (!caller) throw new Error("Authentication required");
    const percentages = this.rules["reward_percentages"] as
      { level_1?: number; level_2?: number } | undefined;
    const l1 = percentages?.level_1 ?? 0.7;
    const l2 = percentages?.level_2 ?? 0.3;
    let personalPending = 0;
    let globalPending = 0;

    for (const event of this.events.filter(
      (event) => event.status === "pending_confirmation",
    )) {
      const first = this.backing.find((b) => b.backed_id === event.actor_id);
      if (!first) continue;
      const second = this.backing.find((b) => b.backed_id === first.backer_id);
      if (first.backer_id === caller.member_id)
        personalPending += event.amount * l1;
      if (second?.backer_id === caller.member_id)
        personalPending += event.amount * l2;
      globalPending += event.amount * l1;
      if (second) globalPending += event.amount * l2;
    }

    const globalConfirmed = this.rewardShares.reduce((sum, share) => {
      const event = this.events.find(
        (candidate) => candidate.id === share.value_event_id,
      );
      // Voided shares are not standing (20261112000000, get_dashboard_summary).
      return event?.status === "confirmed" && share.status !== "voided"
        ? sum + share.amount
        : sum;
    }, 0);

    return {
      is_admin: caller.role === "admin",
      personal_pending_forecast: personalPending,
      global_confirmed_standing:
        caller.role === "admin" ? globalConfirmed : null,
      global_pending_forecast: caller.role === "admin" ? globalPending : null,
    };
  }

  // RPC: get_network
  getNetwork(callerAuthId?: string) {
    const authId = callerAuthId ?? this.currentUser?.id;
    const caller = this.users.find((u) => u.id === authId);
    if (!caller) throw new Error("Authentication required");

    const isAdmin = caller.role === "admin";
    const result: Array<{
      member_id: string;
      full_name: string;
      email: string;
      standing_score: number;
      status: string;
      backer_id: string | null;
      depth: number;
    }> = [];

    if (isAdmin) {
      // Global network
      const roots = this.users.filter(
        (u) => !this.backing.some((b) => b.backed_id === u.member_id),
      );
      const visited = new Set<string>();

      const traverse = (nodeId: string, depth: number) => {
        if (visited.has(nodeId)) return;
        visited.add(nodeId);
        const user = this.users.find((u) => u.member_id === nodeId);
        if (!user) return;
        const parentBacking = this.backing.find((b) => b.backed_id === nodeId);
        result.push({
          member_id: user.member_id,
          full_name: user.full_name,
          email: user.email,
          standing_score: this.calculateMemberStanding(user.member_id),
          status: "active",
          backer_id: parentBacking?.backer_id ?? null,
          depth,
        });

        const children = this.backing.filter((b) => b.backer_id === nodeId);
        for (const child of children) {
          traverse(child.backed_id, depth + 1);
        }
      };

      for (const root of roots) {
        traverse(root.member_id, 0);
      }
    } else {
      // Partner scope: depth <= 2
      const callerBacking = this.backing.find(
        (b) => b.backed_id === caller.member_id,
      );
      result.push({
        member_id: caller.member_id,
        full_name: caller.full_name,
        email: caller.email,
        standing_score: this.calculateMemberStanding(caller.member_id),
        status: "active",
        backer_id: callerBacking?.backer_id ?? null,
        depth: 0,
      });

      // L1
      const l1 = this.backing.filter((b) => b.backer_id === caller.member_id);
      for (const b1 of l1) {
        const u1 = this.users.find((u) => u.member_id === b1.backed_id);
        if (u1) {
          result.push({
            member_id: u1.member_id,
            full_name: u1.full_name,
            email: u1.email,
            standing_score: this.calculateMemberStanding(u1.member_id),
            status: "active",
            backer_id: caller.member_id,
            depth: 1,
          });

          // L2
          const l2 = this.backing.filter((b) => b.backer_id === u1.member_id);
          for (const b2 of l2) {
            const u2 = this.users.find((u) => u.member_id === b2.backed_id);
            if (u2) {
              result.push({
                member_id: u2.member_id,
                full_name: u2.full_name,
                email: u2.email,
                standing_score: this.calculateMemberStanding(u2.member_id),
                status: "active",
                backer_id: u1.member_id,
                depth: 2,
              });
            }
          }
        }
      }
    }

    return result;
  }

  calculateMemberStanding(memberId: string): number {
    const user = this.users.find((u) => u.member_id === memberId);
    if (!user) return 0;
    // Calculate confirmed reward shares
    const confirmedShares = this.rewardShares
      .filter((rs) => rs.recipient_id === memberId && rs.status !== "voided")
      .reduce((sum, rs) => {
        const ev = this.events.find((e) => e.id === rs.value_event_id);
        return ev?.status === "confirmed" ? sum + rs.amount : sum;
      }, 0);

    const baseScore = user.role === "admin" ? 5000 : 0;
    const pointsDeducted = this.redemptions
      .filter((r) => r.member_id === memberId && r.status !== "rejected")
      .reduce((sum, r) => sum + r.points_deducted, 0);

    return Math.max(0, baseScore + confirmedShares - pointsDeducted);
  }

  // View: my_rewards
  getMyRewards(callerAuthId?: string) {
    const authId = callerAuthId ?? this.currentUser?.id;
    const caller = this.users.find((u) => u.id === authId);
    if (!caller) return [];

    const memberId = caller.member_id;
    const callerShares = this.rewardShares.filter(
      (rs) => rs.recipient_id === memberId,
    );
    const callerActorEvents = this.events.filter(
      (e) => e.actor_id === memberId,
    );

    // Same aggregates as the live view (20261112000000): voided shares never
    // count; only matured (or legacy payable) shares are redeemable.
    const now = new Date();
    const totalAccrued = callerShares
      .filter((rs) => rs.status !== "voided")
      .reduce((sum, rs) => sum + rs.amount, 0);
    const availableShares = callerShares
      .filter((rs) => shareAvailable(rs.status, rs.payable_at, now))
      .reduce((sum, rs) => sum + rs.amount, 0);
    const maturingBalance = callerShares
      .filter((rs) => shareMaturing(rs.status, rs.payable_at, now))
      .reduce((sum, rs) => sum + rs.amount, 0);

    const pointsDeducted = this.redemptions
      .filter((r) => r.member_id === memberId && r.status !== "rejected")
      .reduce((sum, r) => sum + r.points_deducted, 0);

    const liquidStanding = availableShares - pointsDeducted;

    const result = callerShares.map((rs) => {
      const ev = this.events.find((e) => e.id === rs.value_event_id)!;
      return {
        reward_id: rs.id,
        value_event_id: ev.id,
        recipient_id: rs.recipient_id,
        level: rs.level,
        amount: rs.amount,
        event_amount: ev.amount,
        currency: ev.currency,
        event_status: ev.status,
        actor_id: ev.actor_id,
        event_created_at: ev.created_at,
        event_reference: (ev.metadata["event_reference"] as string) ?? null,
        event_description: (ev.metadata["description"] as string) ?? null,
        incoming: true,
        total_accrued: totalAccrued,
        points_deducted: pointsDeducted,
        liquid_standing: liquidStanding,
        share_status: rs.status as string,
        share_payable_at: rs.payable_at,
        share_available: shareAvailable(rs.status, rs.payable_at, now),
        maturing_balance: maturingBalance,
      };
    });

    // Also include events where caller is actor
    for (const ev of callerActorEvents) {
      if (!result.some((r) => r.value_event_id === ev.id)) {
        result.push({
          reward_id: safeUuid(),
          value_event_id: ev.id,
          recipient_id: memberId,
          level: 1,
          amount: 0,
          event_amount: ev.amount,
          currency: ev.currency,
          event_status: ev.status,
          actor_id: ev.actor_id,
          event_created_at: ev.created_at,
          event_reference: (ev.metadata["event_reference"] as string) ?? null,
          event_description: (ev.metadata["description"] as string) ?? null,
          incoming: false,
          total_accrued: totalAccrued,
          points_deducted: pointsDeducted,
          liquid_standing: liquidStanding,
          share_status: "payable",
          share_payable_at: null,
          share_available: false,
          maturing_balance: maturingBalance,
        });
      }
    }

    return result.sort(
      (a, b) =>
        new Date(b.event_created_at).getTime() -
        new Date(a.event_created_at).getTime(),
    );
  }

  // RPC: get_value_event_detail
  getValueEventDetail(eventId: string, callerAuthId?: string) {
    const authId = callerAuthId ?? this.currentUser?.id;
    const caller = this.users.find((u) => u.id === authId);
    if (!caller) throw new Error("Authentication required");

    const event = this.events.find((e) => e.id === eventId);
    if (!event) throw new Error("Value event not found");

    const isAdmin = caller.role === "admin";
    const isActor = event.actor_id === caller.member_id;
    const isApprover =
      event.approver_1_id === caller.member_id ||
      event.approver_2_id === caller.member_id;
    const isRecipient = this.rewardShares.some(
      (rs) =>
        rs.value_event_id === eventId && rs.recipient_id === caller.member_id,
    );

    if (!isAdmin && !isActor && !isApprover && !isRecipient) {
      throw new Error(
        "Not authorized: this event is not visible to your network position",
      );
    }

    const actor = this.users.find((u) => u.member_id === event.actor_id);
    const a1 = this.users.find((u) => u.member_id === event.approver_1_id);
    const a2 = this.users.find((u) => u.member_id === event.approver_2_id);

    const approvals = this.approvals
      .filter((a) => a.value_event_id === eventId)
      .map((a) => {
        const approver = this.users.find((u) => u.member_id === a.approver_id);
        return {
          id: a.id,
          approver_id: a.approver_id,
          approver_name: approver?.full_name ?? a.approver_id,
          approval_slot: a.approval_slot,
          approval_type: a.approval_type,
          created_at: a.created_at,
        };
      });

    const shares = this.rewardShares
      .filter((rs) => rs.value_event_id === eventId)
      .map((rs) => {
        const recipient = this.users.find(
          (u) => u.member_id === rs.recipient_id,
        );
        return {
          reward_id: rs.id,
          recipient_id: rs.recipient_id,
          recipient_name: recipient?.full_name ?? null,
          level: rs.level,
          amount: rs.amount,
        };
      });

    return {
      event: {
        id: event.id,
        actor_id: event.actor_id,
        amount: event.amount,
        currency: event.currency,
        status: event.status,
        approver_1_id: event.approver_1_id,
        approver_2_id: event.approver_2_id,
        metadata: event.metadata,
        created_at: event.created_at,
      },
      actor_name: actor?.full_name ?? null,
      actor_email: actor?.email ?? null,
      approver_1_name: a1?.full_name ?? null,
      approver_2_name: a2?.full_name ?? null,
      approvals,
      shares,
    };
  }

  // RPC: vouch_for_skill
  vouchForSkill(targetMemberId: string, callerAuthId?: string) {
    const authId = callerAuthId ?? this.currentUser?.id;
    const caller = this.users.find((u) => u.id === authId);
    if (!caller) throw new Error("Authentication required");
    if (caller.member_id === targetMemberId)
      throw new Error("You cannot vouch for yourself");

    const already = this.signals.some(
      (s) => s.member_id === targetMemberId && s.signal === "skill_vouched",
    );

    if (!already) {
      this.signals.push({
        member_id: targetMemberId,
        signal: "skill_vouched",
        source: "app",
        created_at: new Date().toISOString(),
      });
      this.notify();
    }

    return {
      success: true,
      member_id: targetMemberId,
      already_vouched: already,
    };
  }

  recordSkillVouch(
    targetMemberId: string,
    skill: string,
    callerAuthId?: string,
  ) {
    const allowedSkills = new Set([
      "Sales",
      "Partnerships",
      "Integration",
      "Support",
      "Leadership",
    ]);
    if (!allowedSkills.has(skill)) throw new Error("Unsupported skill");
    const base = this.vouchForSkill(targetMemberId, callerAuthId);
    const caller = this.users.find(
      (user) => user.id === (callerAuthId ?? this.currentUser?.id),
    );
    if (!caller) throw new Error("Authentication required");
    this.skillVouches.unshift({
      id: safeUuid(),
      member_id: targetMemberId,
      vouched_by_member_id: caller.member_id,
      skill,
      created_at: new Date().toISOString(),
    });
    this.notify();
    return { success: true, member_id: base.member_id, skill };
  }

  getSkillVouches(targetMemberId: string, callerAuthId?: string) {
    const caller = this.users.find(
      (user) => user.id === (callerAuthId ?? this.currentUser?.id),
    );
    if (!caller) throw new Error("Authentication required");
    const visible = this.getNetwork(caller.id).some(
      (member) => member.member_id === targetMemberId,
    );
    if (!visible && caller.member_id !== targetMemberId) {
      throw new Error(
        "Not authorized: member is invisible to your network position",
      );
    }
    return this.skillVouches
      .filter((vouch) => vouch.member_id === targetMemberId)
      .map((vouch) => ({
        ...vouch,
        vouched_by_name:
          this.users.find(
            (user) => user.member_id === vouch.vouched_by_member_id,
          )?.full_name ?? null,
      }));
  }

  /** Live RPCs resolve the caller as an ACTIVE member (auth_id → member). */
  private activeCaller(callerAuthId?: string): MockUser {
    const authId = callerAuthId ?? this.currentUser?.id;
    const caller = this.users.find((u) => u.id === authId);
    if (!caller) throw new Error("Authentication required");
    if (this.memberStatus(caller.member_id) !== "active") {
      throw new Error("No active member record found for this user");
    }
    return caller;
  }

  private payoutControls():
    | {
        paused: boolean;
        max_per_payout: number;
        max_per_member_day: number;
        max_global_day: number;
        destination_freeze_hours: number;
      }
    | undefined {
    return this.rules["payout_controls"] as never;
  }

  // payout_freeze_ends_at (20261120000000): verification ends the freeze early.
  private freezeEndsAt(dest: MockPayoutDestination): Date {
    const profile = this.payoutProfiles.find(
      (p) => p.member_id === dest.member_id,
    );
    return payoutFreezeEndsAt(
      dest.changed_at,
      this.payoutControls()?.destination_freeze_hours ?? 72,
      profile?.kyc_status,
      profile?.kyc_decided_at,
    );
  }

  // RPC: set_payout_profile(p_legal_name, p_kra_pin) — 20261118000000
  setPayoutProfile(
    legalName: string | null | undefined,
    kraPin: string | null | undefined,
    callerAuthId?: string,
  ) {
    const caller = this.activeCaller(callerAuthId);
    const name = (legalName ?? "").trim().replace(/\s+/g, " ");
    const pin = (kraPin ?? "").replace(/\s/g, "").toUpperCase();
    // eslint-disable-next-line no-control-regex
    if (name.length < 2 || name.length > 140 || /[\x00-\x1f\x7f]/.test(name)) {
      throw new Error(
        "Enter your full legal name as it appears on your ID (2 to 140 characters)",
      );
    }
    if (!/^[AP][0-9]{9}[A-Z]$/.test(pin)) {
      throw new Error(
        "Enter a KRA PIN such as A012345678Z (a letter, nine digits, a letter)",
      );
    }
    const now = new Date().toISOString();
    const old = this.payoutProfiles.find(
      (p) => p.member_id === caller.member_id,
    );
    if (old && old.legal_name === name && old.kra_pin === pin) {
      return { status: "unchanged" as const, kyc_status: old.kyc_status };
    }
    if (old) {
      // payout_profile_reset_on_change: a new name or PIN is verified again.
      Object.assign(old, {
        legal_name: name,
        kra_pin: pin,
        kyc_status: "pending",
        kyc_decided_by: null,
        kyc_decided_at: null,
        kyc_note: null,
        updated_at: now,
      });
    } else {
      this.payoutProfiles.push({
        member_id: caller.member_id,
        legal_name: name,
        kra_pin: pin,
        kyc_status: "pending",
        kyc_decided_by: null,
        kyc_decided_at: null,
        kyc_note: null,
        created_at: now,
        updated_at: now,
      });
    }
    this.notify();
    return { status: "saved" as const, kyc_status: "pending" as const };
  }

  // RPC: set_payout_destination(method, phone, bank_name, account_number, account_name)
  setPayoutDestination(
    method: string,
    phone?: string | null,
    bankName?: string | null,
    accountNumber?: string | null,
    accountName?: string | null,
    callerAuthId?: string,
  ) {
    const caller = this.activeCaller(callerAuthId);
    let v: Pick<
      MockPayoutDestination,
      "phone" | "bank_name" | "account_number" | "account_name"
    >;
    if (method === "mpesa") {
      v = {
        phone: normalizeKePhone(phone),
        bank_name: null,
        account_number: null,
        account_name: null,
      };
    } else if (method === "bank") {
      const bank = (bankName ?? "").trim().replace(/\s+/g, " ");
      const account = (accountNumber ?? "").replace(/[\s-]/g, "").toUpperCase();
      const holder = (accountName ?? "").trim().replace(/\s+/g, " ");
      if (bank.length < 2 || bank.length > 100) {
        throw new Error("Enter the bank name (2 to 100 characters)");
      }
      if (!/^[0-9A-Z]{4,34}$/.test(account)) {
        throw new Error("Enter the account number (4 to 34 letters or digits)");
      }
      if (holder.length < 2 || holder.length > 140) {
        throw new Error("Enter the name on the account (2 to 140 characters)");
      }
      v = {
        phone: null,
        bank_name: bank,
        account_number: account,
        account_name: holder,
      };
    } else {
      throw new Error("Payout method must be mpesa or bank");
    }

    const now = new Date().toISOString();
    let row = this.payoutDestinations.find(
      (d) => d.member_id === caller.member_id,
    );
    const unchanged =
      !!row &&
      row.method === method &&
      row.phone === v.phone &&
      row.bank_name === v.bank_name &&
      row.account_number === v.account_number &&
      row.account_name === v.account_name;
    if (!unchanged) {
      if (row) {
        Object.assign(row, {
          method,
          ...v,
          version: row.version + 1,
          changed_at: now,
        });
      } else {
        row = {
          member_id: caller.member_id,
          method: method as "mpesa" | "bank",
          ...v,
          version: 1,
          changed_at: now,
          created_at: now,
        };
        this.payoutDestinations.push(row);
      }
      // Live: outbox email.payout_destination_changed (no mail in the mock).
      this.notify();
    }
    const dest = row!;
    return {
      status: unchanged ? ("unchanged" as const) : ("saved" as const),
      method: dest.method,
      destination_hint: payoutDestinationHint(
        dest.method,
        dest.phone,
        dest.bank_name,
        dest.account_number,
      ),
      version: dest.version,
      changed_at: dest.changed_at,
      payouts_available_at: this.freezeEndsAt(dest).toISOString(),
      open_requests_affected: this.redemptions.filter(
        (r) =>
          r.member_id === caller.member_id &&
          (r.status === "pending" || r.status === "processing") &&
          r.destination_version !== dest.version,
      ).length,
    };
  }

  // RPC: verify_payout_profile(p_member_id, p_decision, p_note) — admin, never own
  verifyPayoutProfile(
    memberId: string,
    decision: string,
    note?: string | null,
    callerAuthId?: string,
  ) {
    const authId = callerAuthId ?? this.currentUser?.id;
    const caller = this.users.find((u) => u.id === authId);
    if (!caller || !this.isAdmin(caller.id)) {
      throw new Error(
        "Not authorized: only administrators can verify payout profiles",
      );
    }
    if (decision !== "verified" && decision !== "rejected") {
      throw new Error("Decision must be verified or rejected");
    }
    const trimmedNote = (note ?? "").trim() || null;
    if (trimmedNote && trimmedNote.length > 1000) {
      throw new Error("The note is limited to 1000 characters");
    }
    const row = this.payoutProfiles.find((p) => p.member_id === memberId);
    if (!row) throw new Error("Payout profile not found");
    if (memberId === caller.member_id) {
      throw new Error(
        "Another administrator must verify your own payout profile",
      );
    }
    if (
      row.kyc_status === decision ||
      (decision === "verified" && row.kyc_status !== "pending")
    ) {
      throw new Error(`This payout profile is already ${row.kyc_status}`);
    }
    const now = new Date().toISOString();
    Object.assign(row, {
      kyc_status: decision,
      kyc_decided_by: caller.member_id,
      kyc_decided_at: now,
      kyc_note: trimmedNote,
      updated_at: now,
    });
    this.notify();
    return {
      success: true as const,
      member_id: memberId,
      kyc_status: decision,
      decided_by: caller.member_id,
    };
  }

  // RPC: request_redemption(request_amount, currency_code) — 20261118000000
  requestRedemption(
    requestAmount: number,
    currencyCode?: string | null,
    callerAuthId?: string,
  ) {
    const caller = this.activeCaller(callerAuthId);
    if (requestAmount == null || !(requestAmount > 0))
      throw new Error("The requested amount must be greater than zero");

    const controls = this.payoutControls();
    const tax = this.rules["payout_tax"] as
      { withholding_rate?: number; threshold?: number } | undefined;
    if (!controls || !tax) {
      throw new Error(
        "Payouts are not configured yet. Please try again later.",
      );
    }
    if (controls.paused) {
      throw new Error(
        "Payouts are paused at the moment. Your balance is safe; please try again later.",
      );
    }
    if (!this.payoutProfiles.some((p) => p.member_id === caller.member_id)) {
      throw new Error(
        "Add your legal name and KRA PIN before requesting a payout",
      );
    }
    const dest = this.payoutDestinations.find(
      (d) => d.member_id === caller.member_id,
    );
    if (!dest)
      throw new Error("Add a payout destination before requesting a payout");
    const availableAt = this.freezeEndsAt(dest);
    if (availableAt.getTime() > Date.now()) {
      throw new Error(
        `Your payout destination changed recently. Payouts resume at ${formatEat(availableAt)} (East Africa Time).`,
      );
    }

    const rewards = this.getMyRewards(caller.id);
    const liquidStanding = rewards[0]?.liquid_standing ?? 0;
    const maturing =
      (rewards[0] as { maturing_balance?: number } | undefined)
        ?.maturing_balance ?? 0;

    const cashRule = this.rules["cash_redemption"] as
      { conversion_rate?: number; min_points?: number } | undefined;
    const minPoints = cashRule?.min_points ?? 0;
    const rate = cashRule?.conversion_rate ?? 1.0;
    if (requestAmount < minPoints)
      throw new Error(`Minimum redeemable points is ${minPoints}`);
    if (requestAmount > liquidStanding) {
      throw new Error(
        maturing > 0
          ? `Insufficient available balance: ${liquidStanding}. Requested ${requestAmount}. A further ${maturing} becomes available as your rewards mature.`
          : `Insufficient available balance: ${liquidStanding}. Requested ${requestAmount}.`,
      );
    }
    const currency = (this.rules["currency_default"] as string) ?? "KES";
    if (currencyCode && currencyCode.trim().toUpperCase() !== currency) {
      throw new Error(
        `Currency mismatch: payouts are issued in ${currency} only`,
      );
    }

    const fiatValue = Math.round(requestAmount * rate * 10000) / 10000;
    if (!Number.isInteger(fiatValue)) {
      throw new Error(
        `Payouts are made in whole ${currency} amounts: ${requestAmount} points convert to ${fiatValue.toFixed(4)} ${currency}. Choose an amount that converts to a whole number.`,
      );
    }
    if (fiatValue > controls.max_per_payout) {
      throw new Error(
        `A single payout is limited to ${controls.max_per_payout} ${currency}`,
      );
    }
    const dayStart = nairobiDayStart().getTime();
    const memberToday = this.redemptions
      .filter(
        (r) =>
          r.member_id === caller.member_id &&
          r.status !== "rejected" &&
          new Date(r.created_at).getTime() >= dayStart,
      )
      .reduce((sum, r) => sum + r.fiat_value, 0);
    if (memberToday + fiatValue > controls.max_per_member_day) {
      const left = Math.floor(
        Math.max(controls.max_per_member_day - memberToday, 0),
      );
      throw new Error(
        `Payout requests are limited to ${controls.max_per_member_day} ${currency} per day; ${left} ${currency} remain today.`,
      );
    }

    const taxRate = tax.withholding_rate ?? 0;
    const taxWithheld =
      fiatValue > (tax.threshold ?? 0) ? Math.ceil(fiatValue * taxRate) : 0;
    const hint = payoutDestinationHint(
      dest.method,
      dest.phone,
      dest.bank_name,
      dest.account_number,
    );
    const req: MockRedemptionRequest = {
      id: safeUuid(),
      member_id: caller.member_id,
      points_deducted: requestAmount,
      fiat_value: fiatValue,
      currency,
      status: "pending",
      created_at: new Date().toISOString(),
      decided_at: null,
      decided_by: null,
      decided_reason: null,
      metadata: {},
      destination_method: dest.method,
      destination_hint: hint,
      destination_version: dest.version,
      gross_amount: fiatValue,
      tax_rate: taxRate,
      tax_withheld: taxWithheld,
      net_amount: fiatValue - taxWithheld,
      approved_by: null,
      approved_at: null,
      payment_reference: null,
    };

    this.redemptions.unshift(req);
    this.notify();

    return {
      success: true as const,
      request_id: req.id,
      request_amount: requestAmount,
      points_deducted: requestAmount,
      fiat_value: fiatValue,
      currency,
      status: "pending" as const,
      gross_amount: fiatValue,
      tax_withheld: taxWithheld,
      net_amount: fiatValue - taxWithheld,
      destination_hint: hint,
    };
  }

  // RPC: process_redemption_request(id, status, reason, payment_reference)
  processRedemptionRequest(
    requestId: string,
    status: "processing" | "paid" | "rejected",
    reason?: string | null,
    paymentReference?: string | null,
    callerAuthId?: string,
  ) {
    const authId = callerAuthId ?? this.currentUser?.id;
    const caller = this.users.find((u) => u.id === authId);
    if (!caller || !this.isAdmin(caller.id)) {
      throw new Error(
        "Not authorized: only administrators can process redemption requests",
      );
    }
    if (!["processing", "paid", "rejected"].includes(status)) {
      throw new Error("Target status must be processing, paid, or rejected");
    }
    const req = this.redemptions.find((r) => r.id === requestId);
    if (!req) throw new Error("Redemption request not found");
    if (req.member_id === caller.member_id) {
      throw new Error(
        "Another administrator must decide your own redemption request",
      );
    }
    if (
      req.status === "paid" ||
      req.status === "rejected" ||
      (req.status === "processing" && status === "processing") ||
      (req.status === "pending" && status === "paid")
    ) {
      throw new Error(
        `Request ${req.id} cannot move from ${req.status} to ${status}`,
      );
    }
    const now = new Date().toISOString();
    const decide = () => {
      req.status = status;
      req.decided_at = now;
      req.decided_by = caller.member_id;
      req.decided_reason = reason ?? null;
    };
    if (status === "rejected") {
      this.attemptGuard(req.id, "rejected", null);
      decide();
      this.notify();
      return {
        success: true as const,
        request_id: req.id,
        status,
        decided_by: caller.member_id,
      };
    }

    if (req.gross_amount == null) {
      throw new Error(
        "This request predates payout profiles. Reject it and ask the member to request again.",
      );
    }
    const controls = this.payoutControls();
    if (!controls || controls.paused) {
      throw new Error(
        "Payouts are paused. Unpause payout_controls before approving or paying.",
      );
    }
    const profile = this.payoutProfiles.find(
      (p) => p.member_id === req.member_id,
    );
    if (!profile || profile.kyc_status !== "verified") {
      throw new Error(
        "The member's legal name and KRA PIN are not verified yet",
      );
    }
    const dest = this.payoutDestinations.find(
      (d) => d.member_id === req.member_id,
    );
    if (!dest || dest.version !== req.destination_version) {
      throw new Error(
        "The member changed their payout destination after this request. Reject it; they can request again.",
      );
    }
    if (this.freezeEndsAt(dest).getTime() > Date.now()) {
      throw new Error(
        "The member's payout destination is still in its waiting period",
      );
    }

    if (status === "processing") {
      const dayStart = nairobiDayStart().getTime();
      const globalToday = this.redemptions
        .filter(
          (r) =>
            (r.status === "processing" || r.status === "paid") &&
            r.approved_at != null &&
            new Date(r.approved_at).getTime() >= dayStart,
        )
        .reduce((sum, r) => sum + (r.gross_amount ?? 0), 0);
      if (globalToday + req.gross_amount > controls.max_global_day) {
        const left = Math.floor(
          Math.max(controls.max_global_day - globalToday, 0),
        );
        throw new Error(
          `Today's payout limit of ${controls.max_global_day} ${req.currency} is reached; ${left} ${req.currency} remain. Approve it tomorrow or raise payout_controls.max_global_day.`,
        );
      }
      decide();
      req.approved_by = caller.member_id;
      req.approved_at = now;
      this.notify();
      return {
        success: true as const,
        request_id: req.id,
        status,
        decided_by: caller.member_id,
      };
    }

    const ref = (paymentReference ?? "").trim().toUpperCase();
    if (!/^[A-Z0-9][A-Z0-9/-]{5,39}$/.test(ref)) {
      throw new Error(
        "Enter the payment reference (the M-Pesa or bank transaction code, 6 to 40 letters or digits)",
      );
    }
    if (this.redemptions.some((r) => r.payment_reference === ref)) {
      // UNIQUE redemption_request_payment_reference_key → 23505 live.
      throw new Error("This payment reference is already recorded");
    }
    this.attemptGuard(req.id, "paid", ref);
    decide();
    req.payment_reference = ref;
    this.payoutTaxRecords.push({
      request_id: req.id,
      member_id: req.member_id,
      legal_name: profile.legal_name,
      kra_pin: profile.kra_pin,
      currency: req.currency,
      gross_amount: req.gross_amount,
      tax_rate: req.tax_rate ?? 0,
      tax_withheld: req.tax_withheld ?? 0,
      net_amount: req.net_amount ?? req.gross_amount,
      destination_method: req.destination_method ?? dest.method,
      destination_hint: req.destination_hint ?? "",
      payment_reference: ref,
      approved_by: req.approved_by ?? caller.member_id,
      approved_at: req.approved_at ?? now,
      paid_by: caller.member_id,
      paid_at: now,
    });
    this.notify();
    return {
      success: true as const,
      request_id: req.id,
      status,
      decided_by: caller.member_id,
      payment_reference: ref,
    };
  }

  /** The IntaSend attempt that is not failed (at most one per request). */
  liveAttempt(requestId: string): MockPayoutAttempt | undefined {
    return this.payoutAttempts.find(
      (a) => a.request_id === requestId && a.status !== "failed",
    );
  }

  // trg_redemption_request_attempt_guard (20261119000000): a request sent
  // through IntaSend is rejected or paid only through its attempt.
  private attemptGuard(
    requestId: string,
    to: "rejected" | "paid",
    reference: string | null,
  ) {
    const live = this.liveAttempt(requestId);
    if (!live) return;
    if (to === "rejected") {
      throw new Error(
        `This payout was sent through IntaSend (attempt ${live.attempt_no}, ${live.status}). Resolve the attempt before rejecting the request.`,
      );
    }
    if (live.status !== "succeeded") {
      throw new Error(
        `This payout has an IntaSend attempt in progress (${live.status}). Wait for it or resolve it.`,
      );
    }
    if (
      live.payment_reference == null ||
      live.payment_reference !== reference
    ) {
      throw new Error(
        "This payout was sent through IntaSend. Record it with Resolve on its attempt.",
      );
    }
  }

  // payout_settle_paid (owner-only in SQL): the request goes paid and the
  // tax record is written with the attempt's name/PIN snapshot.
  private settleAttempt(
    attempt: MockPayoutAttempt,
    reference: string,
    payerMemberId: string,
  ) {
    const req = this.redemptions.find((r) => r.id === attempt.request_id);
    if (!req || attempt.status !== "succeeded" || req.status !== "processing") {
      throw new Error(`payout attempt ${attempt.id} cannot be settled`);
    }
    const now = new Date().toISOString();
    attempt.payment_reference = reference;
    attempt.settled_at = now;
    attempt.updated_at = now;
    req.status = "paid";
    req.decided_at = now;
    req.decided_by = payerMemberId;
    req.payment_reference = reference;
    this.payoutTaxRecords.push({
      request_id: req.id,
      member_id: req.member_id,
      legal_name: attempt.legal_name,
      kra_pin: attempt.kra_pin,
      currency: req.currency,
      gross_amount: req.gross_amount ?? attempt.amount,
      tax_rate: req.tax_rate ?? 0,
      tax_withheld: req.tax_withheld ?? 0,
      net_amount: req.net_amount ?? attempt.amount,
      destination_method: req.destination_method ?? "mpesa",
      destination_hint: req.destination_hint ?? attempt.destination_hint,
      payment_reference: reference,
      approved_by: req.approved_by ?? payerMemberId,
      approved_at: req.approved_at ?? now,
      paid_by: payerMemberId,
      paid_at: now,
    });
  }

  // RPC: dispatch_payout(p_request_id, p_bank_code) — 20261119000000
  dispatchPayout(
    requestId: string,
    bankCode?: string | null,
    callerAuthId?: string,
  ) {
    const authId = callerAuthId ?? this.currentUser?.id;
    const caller = this.users.find((u) => u.id === authId);
    if (
      !caller ||
      this.memberStatus(caller.member_id) !== "active" ||
      !this.isAdmin(caller.id)
    ) {
      throw new Error("Not authorized: only administrators can send payouts");
    }
    const req = this.redemptions.find((r) => r.id === requestId);
    if (!req) throw new Error("Redemption request not found");
    if (req.member_id === caller.member_id) {
      throw new Error("Another administrator must send your own payout");
    }
    if (req.status !== "processing") {
      throw new Error(
        `Only an approved (processing) request can be sent; this one is ${req.status}`,
      );
    }
    const live = this.liveAttempt(req.id);
    if (live) {
      throw new Error(
        `This request already has an IntaSend attempt (${live.status}). Resolve it before sending again.`,
      );
    }
    if (req.gross_amount == null) {
      throw new Error(
        "This request predates payout profiles. Reject it and ask the member to request again.",
      );
    }
    const controls = this.payoutControls();
    if (!controls || controls.paused) {
      throw new Error(
        "Payouts are paused. Unpause payout_controls before sending.",
      );
    }
    const profile = this.payoutProfiles.find(
      (p) => p.member_id === req.member_id,
    );
    if (!profile || profile.kyc_status !== "verified") {
      throw new Error(
        "The member's legal name and KRA PIN are not verified yet",
      );
    }
    const dest = this.payoutDestinations.find(
      (d) => d.member_id === req.member_id,
    );
    if (!dest || dest.version !== req.destination_version) {
      throw new Error(
        "The member changed their payout destination after this request. Reject it; they can request again.",
      );
    }
    if (this.freezeEndsAt(dest).getTime() > Date.now()) {
      throw new Error(
        "The member's payout destination is still in its waiting period",
      );
    }
    if (req.currency !== "KES") {
      throw new Error(
        "IntaSend payouts are set up for KES only; pay this request manually",
      );
    }
    const net = req.net_amount ?? req.gross_amount;
    const bank = (bankCode ?? "").trim() || null;
    let channel: MockPayoutAttempt["channel"];
    if (dest.method === "mpesa") {
      channel = "MPESA-B2C";
      if (bank) throw new Error("An M-Pesa payout takes no bank code");
      if (net < 10) {
        throw new Error(
          "M-Pesa payouts through IntaSend start at 10 KES; pay this one manually",
        );
      }
    } else {
      channel = "PESALINK";
      if (!bank || !/^[0-9]{1,10}$/.test(bank)) {
        throw new Error("Choose the member's bank for a bank payout");
      }
      if (!/^[0-9]{4,24}$/.test(dest.account_number ?? "")) {
        throw new Error(
          "IntaSend bank payouts need a digits-only account number of up to 24 digits; pay this one manually",
        );
      }
      if (net < 100 || net > 999999) {
        throw new Error(
          "Bank payouts through IntaSend are 100 to 999,999 KES; pay this one manually",
        );
      }
    }
    const attemptNo =
      this.payoutAttempts
        .filter((a) => a.request_id === req.id)
        .reduce((max, a) => Math.max(max, a.attempt_no), 0) + 1;
    const now = new Date().toISOString();
    const attempt: MockPayoutAttempt = {
      id: safeUuid(),
      request_id: req.id,
      attempt_no: attemptNo,
      provider: "intasend",
      channel,
      bank_code: channel === "PESALINK" ? bank : null,
      amount: net,
      currency: req.currency,
      idempotency_key: `nt-${req.id}-${attemptNo}`,
      destination_version: dest.version,
      destination_hint: req.destination_hint ?? "",
      legal_name: profile.legal_name,
      kra_pin: profile.kra_pin,
      dispatched_by: caller.member_id,
      status: "queued",
      name_check: null,
      validated_name: null,
      tracking_id: null,
      file_id: null,
      transaction_id: null,
      batch_status_code: null,
      tx_status_code: null,
      status_description: null,
      provider_reference: null,
      provider_account_name: null,
      charge: null,
      payment_reference: null,
      failure_reason: null,
      last_checked_at: null,
      settled_at: null,
      resolved_by: null,
      resolved_at: null,
      resolution_note: null,
      created_at: now,
      updated_at: now,
    };
    this.payoutAttempts.push(attempt);
    const result = {
      success: true as const,
      attempt_id: attempt.id,
      request_id: req.id,
      attempt_no: attemptNo,
      status: "queued" as const,
      channel,
      amount: net,
      currency: req.currency,
      destination_hint: attempt.destination_hint,
      dispatched_by: caller.member_id,
    };
    // Mock mode has no worker and no IntaSend. Simulate what the sandbox
    // does: the transfer reports TS100 without an account name, so the
    // attempt is succeeded but unsettled (name check unverified) and an
    // admin records it with Resolve. The RPC result above stays "queued".
    const tid = `MOCK${attempt.id.replaceAll("-", "").slice(0, 8).toUpperCase()}`;
    Object.assign(attempt, {
      status: "succeeded",
      name_check: "unverified",
      tracking_id: safeUuid(),
      file_id: `F${tid.slice(4)}`,
      transaction_id: tid,
      batch_status_code: "BC100",
      tx_status_code: "TS100",
      status_description: "Successful (mock)",
      last_checked_at: now,
    } satisfies Partial<MockPayoutAttempt>);
    this.notify();
    return result;
  }

  // RPC: resolve_payout_attempt(p_attempt_id, p_outcome, p_payment_reference, p_note)
  resolvePayoutAttempt(
    attemptId: string,
    outcome: string,
    paymentReference?: string | null,
    note?: string | null,
    callerAuthId?: string,
  ) {
    const authId = callerAuthId ?? this.currentUser?.id;
    const caller = this.users.find((u) => u.id === authId);
    if (
      !caller ||
      this.memberStatus(caller.member_id) !== "active" ||
      !this.isAdmin(caller.id)
    ) {
      throw new Error(
        "Not authorized: only administrators can resolve payouts",
      );
    }
    if (outcome !== "paid" && outcome !== "failed") {
      throw new Error("Outcome must be paid or failed");
    }
    const trimmedNote = (note ?? "").trim();
    if (trimmedNote.length < 10 || trimmedNote.length > 1000) {
      throw new Error(
        "Write a note of 10 to 1000 characters on what you checked",
      );
    }
    let ref: string | null =
      (paymentReference ?? "").trim().toUpperCase() || null;
    const attempt = this.payoutAttempts.find((a) => a.id === attemptId);
    if (!attempt) throw new Error("Payout attempt not found");
    const req = this.redemptions.find((r) => r.id === attempt.request_id);
    if (!req) throw new Error("Payout attempt not found");
    if (req.member_id === caller.member_id) {
      throw new Error("Another administrator must resolve your own payout");
    }
    const now = new Date().toISOString();
    if (outcome === "failed") {
      if (attempt.status !== "queued" && attempt.status !== "unknown") {
        throw new Error(
          `Only a queued or unknown attempt can be marked failed; this one is ${attempt.status}`,
        );
      }
      if (ref) throw new Error("A failed attempt takes no payment reference");
      attempt.failure_reason ??=
        attempt.status === "queued"
          ? "cancelled by an admin before sending"
          : "an admin confirmed nothing was sent";
      Object.assign(attempt, {
        status: "failed",
        resolved_by: caller.member_id,
        resolved_at: now,
        resolution_note: trimmedNote,
        updated_at: now,
      } satisfies Partial<MockPayoutAttempt>);
      this.notify();
      return {
        success: true as const,
        attempt_id: attempt.id,
        attempt_status: "failed" as const,
        request_id: req.id,
        request_status: req.status,
        resolved_by: caller.member_id,
      };
    }
    if (!(
      attempt.status === "unknown" ||
      (attempt.status === "succeeded" && attempt.settled_at == null)
    )) {
      throw new Error(
        `Only an unknown or unsettled succeeded attempt can be recorded as paid; this one is ${attempt.status}${attempt.settled_at ? " and settled" : ""}`,
      );
    }
    if (req.status !== "processing") {
      throw new Error(`The request is ${req.status} and cannot be marked paid`);
    }
    if (!ref && /^[A-Za-z0-9]{1,36}$/.test(attempt.transaction_id ?? "")) {
      ref = `IS-${(attempt.transaction_id ?? "").toUpperCase()}`;
    }
    if (!ref || !/^[A-Z0-9][A-Z0-9/-]{5,39}$/.test(ref)) {
      throw new Error(
        "Enter the payment reference (the M-Pesa or bank transaction code, 6 to 40 letters or digits)",
      );
    }
    if (
      this.redemptions.some((r) => r.payment_reference === ref) ||
      this.payoutAttempts.some((a) => a.payment_reference === ref)
    ) {
      throw new Error("This payment reference is already recorded");
    }
    Object.assign(attempt, {
      status: "succeeded",
      resolved_by: caller.member_id,
      resolved_at: now,
      resolution_note: trimmedNote,
      updated_at: now,
    } satisfies Partial<MockPayoutAttempt>);
    this.settleAttempt(attempt, ref, caller.member_id);
    this.notify();
    return {
      success: true as const,
      attempt_id: attempt.id,
      attempt_status: "succeeded" as const,
      request_id: req.id,
      request_status: "paid",
      payment_reference: ref,
      resolved_by: caller.member_id,
    };
  }

  // ---------------------------------------------------------------------------
  // GROUPS (20261203000000, 20261204000000, 20261205000000, 20261206000000).
  // Mirrors the live RPCs and their end-user messages; the SQL is the
  // authority. Nothing here touches reward points.
  // ---------------------------------------------------------------------------
  private groupCaller(callerAuthId?: string): MockUser | undefined {
    const authId = callerAuthId ?? this.currentUser?.id;
    return this.users.find((u) => u.id === authId);
  }

  /** active_caller_member_id(): the caller's member id when active, else null. */
  private activeGroupCaller(callerAuthId?: string): string | null {
    const caller = this.groupCaller(callerAuthId);
    return caller && this.memberStatus(caller.member_id) === "active"
      ? caller.member_id
      : null;
  }

  private groupMembershipOf(groupId: string, memberId: string | null) {
    if (!memberId) return undefined;
    return this.groupMemberships.find(
      (m) => m.group_id === groupId && m.member_id === memberId,
    );
  }

  private groupIsLead(groupId: string, memberId: string | null): boolean {
    const m = this.groupMembershipOf(groupId, memberId);
    return (
      !!m &&
      m.status === "active" &&
      m.role === "lead" &&
      this.memberStatus(m.member_id) === "active"
    );
  }

  private groupActiveCount(groupId: string): number {
    return this.groupMemberships.filter(
      (m) => m.group_id === groupId && m.status === "active",
    ).length;
  }

  private groupIsFull(group: MockGroup): boolean {
    return (
      group.capacity != null &&
      this.groupActiveCount(group.id) >= group.capacity
    );
  }

  private setMembershipStatus(
    m: MockGroupMembership,
    status: MockGroupMembership["status"],
  ) {
    m.status = status;
    if (status !== "active") m.role = "member";
  }

  /** group_require_manager(): admins and the group's leads. */
  private requireGroupManager(groupId: string, callerAuthId?: string): string {
    const caller = this.activeGroupCaller(callerAuthId);
    const authId = callerAuthId ?? this.currentUser?.id;
    if (
      !caller ||
      !(this.isAdmin(authId) || this.groupIsLead(groupId, caller))
    ) {
      throw new Error("Only this group's leads and administrators can do that");
    }
    return caller;
  }

  private memberName(memberId: string): string | null {
    return this.users.find((u) => u.member_id === memberId)?.full_name ?? null;
  }

  // group_input_error (20261204000000)
  private groupInputError(input: GroupRulesInput): string | null {
    const n = (input.name ?? "").trim();
    if (n.length < 2 || n.length > 100) {
      return "A group name must be 2 to 100 characters.";
    }
    if (input.description != null && input.description.trim().length > 500) {
      return "A group description must be at most 500 characters.";
    }
    const ms = input.min_standing_score;
    if (ms != null && (ms < 0 || ms > 1e12)) {
      return "The minimum standing must be empty or a number from 0 upwards.";
    }
    if (!["open", "request", "invite"].includes(input.join_policy)) {
      return "Choose how members join: open, by request or by invitation.";
    }
    const cap = input.capacity;
    if (cap != null && (!Number.isInteger(cap) || cap < 1 || cap > 10000)) {
      return "The capacity must be empty or a whole number from 1 to 10000.";
    }
    if (!["listed", "unlisted"].includes(input.visibility)) {
      return "Choose whether the group is listed or unlisted.";
    }
    if (!["members", "leads"].includes(input.posting_policy)) {
      return "Choose who may post: all members or leads only.";
    }
    if (input.conduct_text != null && input.conduct_text.trim().length > 4000) {
      return "The code of conduct must be at most 4000 characters.";
    }
    return null;
  }

  private requireGroupAdmin(callerAuthId?: string) {
    const authId = callerAuthId ?? this.currentUser?.id;
    if (!this.isAdmin(authId)) {
      throw new Error("Not authorized: only administrators can manage groups");
    }
  }

  private writeGroupName(
    group: MockGroup,
    excludeId: string | null,
    name: string,
  ) {
    const clean = name.trim().replace(/\s+/g, " ");
    if (this.groups.some((g) => g.id !== excludeId && g.name === clean)) {
      throw new Error(
        'duplicate key value violates unique constraint "group_name_unique"',
      );
    }
    group.name = clean;
  }

  // RPC: create_group (admin)
  createGroup(input: GroupRulesInput, callerAuthId?: string) {
    this.requireGroupAdmin(callerAuthId);
    const conduct = input.conduct_text?.trim() || null;
    const error = this.groupInputError({ ...input, conduct_text: conduct });
    if (error) throw new Error(error);
    const group: MockGroup = {
      id: safeUuid(),
      name: "",
      description: input.description?.trim() || null,
      admin_only: input.admin_only ?? false,
      min_standing_score:
        input.min_standing_score == null
          ? null
          : Math.round(input.min_standing_score * 10000) / 10000,
      created_at: new Date().toISOString(),
      archived_at: null,
      join_policy: input.join_policy,
      capacity: input.capacity ?? null,
      visibility: input.visibility,
      posting_policy: input.posting_policy,
      conduct_text: conduct,
      conduct_version: conduct ? 1 : 0,
    };
    this.writeGroupName(group, null, input.name);
    this.groups.push(group);
    this.notify();
    return { success: true as const, group_id: group.id };
  }

  // RPC: update_group (admin, whole value)
  updateGroup(
    groupId: string,
    input: GroupRulesInput & { archived: boolean },
    callerAuthId?: string,
  ) {
    this.requireGroupAdmin(callerAuthId);
    const conduct = input.conduct_text?.trim() || null;
    const error = this.groupInputError({ ...input, conduct_text: conduct });
    if (error) throw new Error(error);
    if (
      typeof input.admin_only !== "boolean" ||
      typeof input.archived !== "boolean"
    ) {
      throw new Error("admin_only and archived must be true or false");
    }
    const group = this.groups.find((g) => g.id === groupId);
    if (!group) throw new Error("Group not found");
    this.writeGroupName(group, group.id, input.name);
    if (conduct !== group.conduct_text) group.conduct_version += 1;
    group.description = input.description?.trim() || null;
    group.admin_only = input.admin_only;
    group.min_standing_score =
      input.min_standing_score == null
        ? null
        : Math.round(input.min_standing_score * 10000) / 10000;
    group.archived_at = input.archived
      ? (group.archived_at ?? new Date().toISOString())
      : null;
    group.join_policy = input.join_policy;
    group.capacity = input.capacity ?? null;
    group.visibility = input.visibility;
    group.posting_policy = input.posting_policy;
    group.conduct_text = conduct;
    this.notify();
    return {
      success: true as const,
      group_id: group.id,
      archived: input.archived,
      conduct_version: group.conduct_version,
    };
  }

  // RPC: request_to_join_group (20261204000000): open / request / invite
  // policies, capacity, the code of conduct, invitations accepted here.
  requestToJoinGroup(
    groupId: string,
    conductVersion?: number | null,
    callerAuthId?: string,
  ) {
    const caller = this.groupCaller(callerAuthId);
    if (!caller) throw new Error("Authentication required");
    if (this.memberStatus(caller.member_id) !== "active") {
      throw new Error(
        "Group access is disabled for members not in active standing",
      );
    }
    const standing = this.calculateMemberStanding(caller.member_id);
    if (standing < 0) {
      throw new Error("Group access requires net-positive standing");
    }
    const group = this.groups.find((g) => g.id === groupId);
    if (!group) throw new Error("Group not found");
    const existing = this.groupMembershipOf(groupId, caller.member_id);

    let accepted: number | null = null;
    if (group.conduct_text != null) {
      if (conductVersion !== group.conduct_version) {
        throw new Error(
          "Please read and accept this group's current code of conduct.",
        );
      }
      accepted = group.conduct_version;
    }

    if (
      existing &&
      (existing.status === "active" || existing.status === "pending")
    ) {
      if (accepted != null) {
        existing.conduct_version_accepted = accepted;
        this.notify();
      }
      return {
        success: true as const,
        status: existing.status,
        ...(existing.status === "active"
          ? { already_member: true }
          : { already_requested: true }),
        ...(accepted != null ? { conduct_version_accepted: accepted } : {}),
      };
    }

    if (group.archived_at) {
      throw new Error("This group is archived and takes no new members.");
    }
    if (group.admin_only && !this.isAdmin(caller.id)) {
      throw new Error("This group is restricted to administrators");
    }
    if (
      group.min_standing_score != null &&
      standing < group.min_standing_score
    ) {
      throw new Error(
        `Standing requirement for this group not met: ${group.min_standing_score}`,
      );
    }

    const now = new Date().toISOString();
    if (existing?.status === "invited") {
      if (this.groupIsFull(group)) {
        throw new Error(
          "This group is full. Ask a lead to raise its capacity, or try again later.",
        );
      }
      this.setMembershipStatus(existing, "active");
      existing.decided_at = now;
      existing.conduct_version_accepted = accepted;
      this.notify();
      return {
        success: true as const,
        status: "active" as const,
        accepted_invitation: true,
      };
    }
    if (group.join_policy === "invite") {
      throw new Error(
        "This group is invite-only. A group lead or an administrator can invite you.",
      );
    }
    const status: "active" | "pending" =
      group.join_policy === "open" &&
      existing?.status !== "removed" &&
      !this.groupIsFull(group)
        ? "active"
        : "pending";

    if (existing) {
      this.setMembershipStatus(existing, status);
      existing.created_at = now;
      existing.decided_at = status === "active" ? now : null;
      existing.decided_by = null;
      existing.decided_reason = null;
      existing.invited_by = null;
      existing.conduct_version_accepted = accepted;
      this.notify();
      return { success: true as const, status, reopened: true };
    }
    this.groupMemberships.push({
      id: safeUuid(),
      group_id: groupId,
      member_id: caller.member_id,
      status,
      created_at: now,
      decided_at: status === "active" ? now : null,
      decided_by: null,
      decided_reason: null,
      role: "member",
      conduct_version_accepted: accepted,
      invited_by: null,
    });
    this.notify();
    return { success: true as const, status };
  }

  // RPC: decide_group_membership: admins decide everything; a lead of the
  // group approves and rejects. Nobody decides their own membership.
  decideGroupMembership(
    membershipId: string,
    action: "approve" | "reject" | "remove",
    reason?: string | null,
    callerAuthId?: string,
  ) {
    const caller = this.activeGroupCaller(callerAuthId);
    const admin = this.isAdmin(callerAuthId ?? this.currentUser?.id);
    if (!caller) throw new Error("Not authorized to manage group memberships");
    if (!["approve", "reject", "remove"].includes(action)) {
      throw new Error("Action must be approve, reject or remove");
    }
    const clean = reason?.trim() || null;
    if (clean != null && clean.length > 1000) {
      throw new Error("The reason must be at most 1000 characters.");
    }
    const membership = this.groupMemberships.find((m) => m.id === membershipId);
    if (!membership) throw new Error("Group membership not found");
    if (
      !admin &&
      (action === "remove" || !this.groupIsLead(membership.group_id, caller))
    ) {
      throw new Error("Not authorized to manage this group's memberships");
    }
    if (membership.member_id === caller) {
      throw new Error("Someone else must decide your own group membership");
    }
    const group = this.groups.find((g) => g.id === membership.group_id)!;
    if (action === "remove") {
      if (membership.status !== "active") {
        throw new Error(
          `Only an active member can be removed (current status: ${membership.status})`,
        );
      }
    } else {
      if (membership.status !== "pending") {
        throw new Error(
          `This request has already been decided (current status: ${membership.status})`,
        );
      }
      if (action === "approve" && group.archived_at) {
        throw new Error("This group is archived and takes no new members.");
      }
      if (action === "approve" && this.groupIsFull(group)) {
        throw new Error(
          "This group is full. Raise its capacity or wait for a place to free up.",
        );
      }
    }
    this.setMembershipStatus(
      membership,
      action === "approve"
        ? "active"
        : action === "reject"
          ? "rejected"
          : "removed",
    );
    membership.decided_at = new Date().toISOString();
    membership.decided_by = caller;
    membership.decided_reason = clean;
    this.notify();
    return {
      success: true as const,
      membership_id: membership.id,
      status: membership.status as "active" | "rejected" | "removed",
    };
  }

  // RPC: invite_to_group (admins and the group's leads), by e-mail.
  inviteToGroup(groupId: string, email: string, callerAuthId?: string) {
    const group = this.groups.find((g) => g.id === groupId);
    if (!group) throw new Error("Group not found");
    const caller = this.activeGroupCaller(callerAuthId);
    const admin = this.isAdmin(callerAuthId ?? this.currentUser?.id);
    if (!caller || !(admin || this.groupIsLead(groupId, caller))) {
      throw new Error(
        "Only this group's leads and administrators can invite members",
      );
    }
    if (group.archived_at) {
      throw new Error("This group is archived and takes no new members.");
    }
    const clean = (email ?? "").trim().toLowerCase();
    if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(clean) || clean.length > 254) {
      throw new Error("Enter a valid e-mail address.");
    }
    const targets = this.users.filter(
      (u) =>
        u.email.toLowerCase() === clean &&
        this.memberStatus(u.member_id) === "active",
    );
    if (targets.length !== 1) {
      throw new Error("No active member uses that e-mail address.");
    }
    const target = targets[0]!.member_id;
    if (target === caller) throw new Error("You cannot invite yourself.");
    const existing = this.groupMembershipOf(groupId, target);
    if (existing?.status === "active") {
      return {
        success: true as const,
        membership_id: existing.id,
        status: "active" as const,
        already_member: true,
      };
    }
    if (existing?.status === "invited") {
      return {
        success: true as const,
        membership_id: existing.id,
        status: "invited" as const,
        already_invited: true,
      };
    }
    if (existing?.status === "pending") {
      throw new Error(
        "This member has already asked to join. Approve the request instead.",
      );
    }
    if (existing?.status === "removed" && !admin) {
      throw new Error(
        "Only an administrator can invite back a member who was removed.",
      );
    }
    const now = new Date().toISOString();
    if (existing) {
      this.setMembershipStatus(existing, "invited");
      existing.created_at = now;
      existing.invited_by = caller;
      existing.decided_at = null;
      existing.decided_by = caller;
      existing.decided_reason = null;
      existing.conduct_version_accepted = null;
      this.notify();
      return {
        success: true as const,
        membership_id: existing.id,
        status: "invited" as const,
      };
    }
    const row: MockGroupMembership = {
      id: safeUuid(),
      group_id: groupId,
      member_id: target,
      status: "invited",
      created_at: now,
      decided_at: null,
      decided_by: caller,
      decided_reason: null,
      role: "member",
      conduct_version_accepted: null,
      invited_by: caller,
    };
    this.groupMemberships.push(row);
    this.notify();
    return {
      success: true as const,
      membership_id: row.id,
      status: "invited" as const,
    };
  }

  // RPC: set_group_lead (admin, never the own membership).
  setGroupLead(membershipId: string, lead: boolean, callerAuthId?: string) {
    if (!this.isAdmin(callerAuthId ?? this.currentUser?.id)) {
      throw new Error(
        "Not authorized: only administrators can appoint group leads",
      );
    }
    const caller = this.activeGroupCaller(callerAuthId);
    const m = this.groupMemberships.find((x) => x.id === membershipId);
    if (!m) throw new Error("Group membership not found");
    if (m.member_id === caller) {
      throw new Error("Another administrator must change your own group role");
    }
    if (m.status !== "active") {
      throw new Error(
        `Only an active member can be a lead (current status: ${m.status})`,
      );
    }
    const role = lead ? "lead" : "member";
    const unchanged = m.role === role;
    m.role = role;
    this.notify();
    return { success: true as const, membership_id: m.id, role, unchanged };
  }

  // RPC: leave_group: withdraw a request, decline an invitation or leave.
  leaveGroup(groupId: string, callerAuthId?: string) {
    const caller = this.groupCaller(callerAuthId);
    if (!caller) throw new Error("No member record found for this user");
    const m = this.groupMembershipOf(groupId, caller.member_id);
    if (!m || !["pending", "invited", "active"].includes(m.status)) {
      throw new Error("You have no open request or membership in this group");
    }
    const previous = m.status as "pending" | "invited" | "active";
    this.setMembershipStatus(m, "left");
    m.decided_at = new Date().toISOString();
    m.decided_by = caller.member_id;
    m.decided_reason = null;
    this.notify();
    return {
      success: true as const,
      group_id: groupId,
      status: "left" as const,
      previous_status: previous,
    };
  }

  // RPC: get_group_roster (20261204000000)
  getGroupRoster(groupId: string, callerAuthId?: string) {
    if (!this.groups.some((g) => g.id === groupId)) {
      throw new Error("Group not found");
    }
    const admin = this.isAdmin(callerAuthId ?? this.currentUser?.id);
    const caller = this.activeGroupCaller(callerAuthId);
    const rows = this.groupMemberships.filter((m) => m.group_id === groupId);
    if (
      !admin &&
      !rows.some((m) => m.status === "active" && m.member_id === caller)
    ) {
      throw new Error("Only members of this group can see who is in it");
    }
    const isLead = this.groupIsLead(groupId, caller);
    const manage = admin || isLead;
    const members = rows
      .filter(
        (m) =>
          m.status === "active" && this.memberStatus(m.member_id) === "active",
      )
      .map((m) => ({
        member_id: m.member_id,
        full_name: this.memberName(m.member_id),
        joined_at: m.decided_at ?? m.created_at,
        role: m.role,
        is_self: m.member_id === caller,
        ...(manage ? { membership_id: m.id } : {}),
      }))
      .sort((a, b) =>
        a.role !== b.role
          ? a.role === "lead"
            ? -1
            : 1
          : a.joined_at === b.joined_at
            ? a.member_id.localeCompare(b.member_id)
            : a.joined_at.localeCompare(b.joined_at),
      );
    const byCreated = (a: MockGroupMembership, b: MockGroupMembership) =>
      a.created_at.localeCompare(b.created_at);
    return {
      group_id: groupId,
      is_lead: isLead,
      can_manage: manage,
      members,
      pending: manage
        ? rows
            .filter((m) => m.status === "pending")
            .sort(byCreated)
            .map((m) => ({
              membership_id: m.id,
              member_id: m.member_id,
              full_name: this.memberName(m.member_id),
              requested_at: m.created_at,
              is_self: m.member_id === caller,
            }))
        : [],
      invited: manage
        ? rows
            .filter((m) => m.status === "invited")
            .sort(byCreated)
            .map((m) => ({
              membership_id: m.id,
              member_id: m.member_id,
              full_name: this.memberName(m.member_id),
              invited_at: m.created_at,
            }))
        : [],
    };
  }

  // --- events (20261205000000) ------------------------------------------------
  private groupEventInputError(e: GroupEventInput): string | null {
    const title = (e.title ?? "").trim();
    if (title.length < 3 || title.length > 140) {
      return "An event title must be 3 to 140 characters.";
    }
    if (e.description != null && e.description.trim().length > 2000) {
      return "An event description must be at most 2000 characters.";
    }
    const start = Date.parse(e.starts_at);
    const end = Date.parse(e.ends_at);
    if (Number.isNaN(start) || Number.isNaN(end)) {
      return "An event needs a start and an end time.";
    }
    if (end <= start) return "An event must end after it starts.";
    if (end > start + 14 * 86_400_000)
      return "An event can last at most 14 days.";
    if (e.location_kind !== "in_person" && e.location_kind !== "online") {
      return "Choose whether the event is in person or online.";
    }
    const location = e.location?.trim() || null;
    if (location != null && (location.length < 2 || location.length > 300)) {
      return "A location must be 2 to 300 characters.";
    }
    if (e.location_kind === "in_person" && !location) {
      return "An in-person event needs a location.";
    }
    const url = e.meeting_url?.trim() || null;
    if (
      url != null &&
      (url.length > 500 || !/^https:\/\/[^\s<>"]+$/.test(url))
    ) {
      return "The meeting link must be an https:// address of at most 500 characters.";
    }
    if (e.location_kind === "online" && !url) {
      return "An online event needs a meeting link.";
    }
    if (
      e.capacity != null &&
      (!Number.isInteger(e.capacity) || e.capacity < 1 || e.capacity > 10000)
    ) {
      return "The capacity must be empty or a whole number from 1 to 10000.";
    }
    return null;
  }

  private writeEventFields(target: MockGroupEvent, e: GroupEventInput) {
    target.title = e.title.trim();
    target.description = e.description?.trim() || null;
    target.starts_at = new Date(e.starts_at).toISOString();
    target.ends_at = new Date(e.ends_at).toISOString();
    target.location_kind = e.location_kind;
    target.location = e.location?.trim() || null;
    target.meeting_url = e.meeting_url?.trim() || null;
    target.capacity = e.capacity ?? null;
    target.updated_at = new Date().toISOString();
  }

  private fillWaitlist(event: MockGroupEvent): number {
    const rsvps = this.groupEventRsvps.filter((r) => r.event_id === event.id);
    let free =
      event.capacity == null
        ? Number.MAX_SAFE_INTEGER
        : event.capacity - rsvps.filter((r) => r.status === "going").length;
    let n = 0;
    for (const r of rsvps
      .filter((x) => x.status === "waitlisted")
      .sort((a, b) => a.responded_at.localeCompare(b.responded_at))) {
      if (free <= 0) break;
      r.status = "going";
      free -= 1;
      n += 1;
    }
    return n;
  }

  createGroupEvent(
    groupId: string,
    input: GroupEventInput,
    callerAuthId?: string,
  ) {
    const group = this.groups.find((g) => g.id === groupId);
    if (!group) throw new Error("Group not found");
    const caller = this.requireGroupManager(groupId, callerAuthId);
    if (group.archived_at) throw new Error("This group is archived.");
    const error = this.groupEventInputError(input);
    if (error) throw new Error(error);
    if (Date.parse(input.starts_at) <= Date.now()) {
      throw new Error("An event must start in the future.");
    }
    const now = new Date().toISOString();
    const event: MockGroupEvent = {
      id: safeUuid(),
      group_id: groupId,
      title: "",
      description: null,
      starts_at: now,
      ends_at: now,
      location_kind: "in_person",
      location: null,
      meeting_url: null,
      capacity: null,
      status: "draft",
      cancel_reason: null,
      created_by: caller,
      created_at: now,
      updated_at: now,
      published_at: null,
      cancelled_at: null,
      cancelled_by: null,
    };
    this.writeEventFields(event, input);
    this.groupEvents.push(event);
    this.notify();
    return {
      success: true as const,
      event_id: event.id,
      status: "draft" as const,
    };
  }

  private findGroupEvent(eventId: string): MockGroupEvent {
    const event = this.groupEvents.find((e) => e.id === eventId);
    if (!event) throw new Error("Event not found");
    return event;
  }

  updateGroupEvent(
    eventId: string,
    input: GroupEventInput,
    callerAuthId?: string,
  ) {
    const event = this.findGroupEvent(eventId);
    this.requireGroupManager(event.group_id, callerAuthId);
    if (event.status === "cancelled") {
      throw new Error("A cancelled event cannot be changed.");
    }
    if (Date.parse(event.starts_at) <= Date.now()) {
      throw new Error("An event that has started cannot be changed.");
    }
    const error = this.groupEventInputError(input);
    if (error) throw new Error(error);
    if (Date.parse(input.starts_at) <= Date.now()) {
      throw new Error("An event must start in the future.");
    }
    this.writeEventFields(event, input);
    const promoted =
      event.status === "published" ? this.fillWaitlist(event) : 0;
    this.notify();
    return {
      success: true as const,
      event_id: event.id,
      status: event.status,
      promoted_from_waitlist: promoted,
    };
  }

  publishGroupEvent(eventId: string, callerAuthId?: string) {
    const event = this.findGroupEvent(eventId);
    const caller = this.requireGroupManager(event.group_id, callerAuthId);
    if (event.status !== "draft") {
      throw new Error(
        `Only a draft can be published (current status: ${event.status})`,
      );
    }
    if (this.groups.find((g) => g.id === event.group_id)?.archived_at) {
      throw new Error("This group is archived.");
    }
    if (Date.parse(event.starts_at) <= Date.now()) {
      throw new Error(
        "This event's start time has passed. Change the time before publishing.",
      );
    }
    event.status = "published";
    event.published_at = new Date().toISOString();
    // No worker in mock mode: the notice count mirrors what would be queued.
    const notices = this.groupMemberships.filter(
      (m) =>
        m.group_id === event.group_id &&
        m.status === "active" &&
        m.member_id !== caller &&
        this.memberStatus(m.member_id) === "active",
    ).length;
    this.notify();
    return {
      success: true as const,
      event_id: event.id,
      status: "published" as const,
      notices_queued: notices,
    };
  }

  cancelGroupEvent(eventId: string, reason: string, callerAuthId?: string) {
    const event = this.findGroupEvent(eventId);
    const caller = this.requireGroupManager(event.group_id, callerAuthId);
    if (event.status === "cancelled")
      throw new Error("This event is already cancelled.");
    if (Date.parse(event.ends_at) <= Date.now()) {
      throw new Error("A finished event cannot be cancelled.");
    }
    const clean = reason?.trim() ?? "";
    if (clean.length < 3 || clean.length > 500) {
      throw new Error(
        "Give a reason of 3 to 500 characters; members will see it.",
      );
    }
    const wasPublished = event.status === "published";
    event.status = "cancelled";
    event.cancel_reason = clean;
    event.cancelled_by = caller;
    event.cancelled_at = new Date().toISOString();
    const notices = wasPublished
      ? this.groupEventRsvps.filter(
          (r) =>
            r.event_id === eventId &&
            ["going", "maybe", "waitlisted"].includes(r.status),
        ).length
      : 0;
    this.notify();
    return {
      success: true as const,
      event_id: eventId,
      status: "cancelled" as const,
      notices_queued: notices,
    };
  }

  rsvpGroupEvent(
    eventId: string,
    response: "going" | "maybe" | "declined",
    callerAuthId?: string,
  ) {
    if (!["going", "maybe", "declined"].includes(response)) {
      throw new Error("Answer going, maybe or declined.");
    }
    const event = this.findGroupEvent(eventId);
    const caller = this.activeGroupCaller(callerAuthId);
    const m = this.groupMembershipOf(event.group_id, caller);
    if (!caller || m?.status !== "active") {
      throw new Error("Only members of this group can answer its events");
    }
    if (event.status !== "published")
      throw new Error("This event is not open for answers.");
    if (Date.parse(event.starts_at) <= Date.now())
      throw new Error("This event has already started.");
    const group = this.groups.find((g) => g.id === event.group_id)!;
    if (
      group.conduct_text != null &&
      m.conduct_version_accepted !== group.conduct_version
    ) {
      throw new Error(
        "Please accept this group's current code of conduct first.",
      );
    }
    const existing = this.groupEventRsvps.find(
      (r) => r.event_id === eventId && r.member_id === caller,
    );
    const previous = existing?.status ?? null;
    let status: MockGroupEventRsvp["status"];
    if (response === "going") {
      if (previous === "going" || previous === "waitlisted") status = previous;
      else if (
        event.capacity != null &&
        this.groupEventRsvps.filter(
          (r) => r.event_id === eventId && r.status === "going",
        ).length >= event.capacity
      )
        status = "waitlisted";
      else status = "going";
    } else {
      status = response;
    }
    const now = new Date().toISOString();
    if (existing) {
      if (existing.status !== status) existing.responded_at = now;
      existing.status = status;
    } else {
      this.groupEventRsvps.push({
        event_id: eventId,
        member_id: caller,
        status,
        responded_at: now,
        attended: null,
        attendance_marked_by: null,
        attendance_marked_at: null,
      });
    }
    if (previous === "going" && status !== "going") this.fillWaitlist(event);
    this.notify();
    return {
      success: true as const,
      event_id: eventId,
      status,
      previous_status: previous,
    };
  }

  setGroupEventAttendance(
    eventId: string,
    memberId: string,
    attended: boolean,
    callerAuthId?: string,
  ) {
    const event = this.findGroupEvent(eventId);
    const caller = this.requireGroupManager(event.group_id, callerAuthId);
    if (
      event.status !== "published" ||
      Date.parse(event.starts_at) > Date.now()
    ) {
      throw new Error(
        "Attendance can be recorded once a published event has started.",
      );
    }
    const r = this.groupEventRsvps.find(
      (x) => x.event_id === eventId && x.member_id === memberId,
    );
    if (!r) throw new Error("This member did not answer the event");
    r.attended = attended;
    r.attendance_marked_by = caller;
    r.attendance_marked_at = new Date().toISOString();
    this.notify();
    return {
      success: true as const,
      event_id: eventId,
      member_id: memberId,
      attended,
    };
  }

  getGroupEvents(groupId: string, callerAuthId?: string) {
    if (!this.groups.some((g) => g.id === groupId))
      throw new Error("Group not found");
    const admin = this.isAdmin(callerAuthId ?? this.currentUser?.id);
    const caller = this.activeGroupCaller(callerAuthId);
    if (
      !admin &&
      this.groupMembershipOf(groupId, caller)?.status !== "active"
    ) {
      throw new Error("Only members of this group can see its events");
    }
    const manage = admin || this.groupIsLead(groupId, caller);
    const events = this.groupEvents
      .filter((e) => e.group_id === groupId && (e.status !== "draft" || manage))
      .sort((a, b) => b.starts_at.localeCompare(a.starts_at))
      .slice(0, 200)
      .map((e) => {
        const rsvps = this.groupEventRsvps.filter((r) => r.event_id === e.id);
        const mine = rsvps.find((r) => r.member_id === caller)?.status ?? null;
        return {
          id: e.id,
          group_id: e.group_id,
          title: e.title,
          description: e.description,
          starts_at: e.starts_at,
          ends_at: e.ends_at,
          location_kind: e.location_kind,
          location: e.location,
          meeting_url:
            manage || mine === "going" || mine === "maybe"
              ? e.meeting_url
              : null,
          capacity: e.capacity,
          status: e.status,
          cancel_reason: e.cancel_reason,
          created_at: e.created_at,
          published_at: e.published_at,
          created_by_name: this.memberName(e.created_by),
          going_count: rsvps.filter((r) => r.status === "going").length,
          maybe_count: rsvps.filter((r) => r.status === "maybe").length,
          waitlist_count: rsvps.filter((r) => r.status === "waitlisted").length,
          my_rsvp: mine,
        };
      });
    return { group_id: groupId, can_manage: manage, events };
  }

  getGroupEventRsvps(eventId: string, callerAuthId?: string) {
    const event = this.findGroupEvent(eventId);
    const caller = this.activeGroupCaller(callerAuthId);
    const manage =
      this.isAdmin(callerAuthId ?? this.currentUser?.id) ||
      this.groupIsLead(event.group_id, caller);
    if (
      !manage &&
      (event.status === "draft" ||
        this.groupMembershipOf(event.group_id, caller)?.status !== "active")
    ) {
      throw new Error("Only members of this group can see who is coming");
    }
    const order = { going: 0, waitlisted: 1, maybe: 2, declined: 3 } as const;
    const rsvps = this.groupEventRsvps
      .filter((r) => r.event_id === eventId)
      .sort((a, b) =>
        order[a.status] !== order[b.status]
          ? order[a.status] - order[b.status]
          : a.responded_at.localeCompare(b.responded_at),
      )
      .map((r) => ({
        member_id: r.member_id,
        full_name: this.memberName(r.member_id),
        status: r.status,
        responded_at: r.responded_at,
        is_self: r.member_id === caller,
        ...(manage ? { attended: r.attended } : {}),
      }));
    return { event_id: eventId, can_manage: manage, rsvps };
  }

  // --- chat (20261206000000) --------------------------------------------------
  private messageJson(
    m: MockGroupMessage,
    caller: string | null,
    moderator: boolean,
  ) {
    return {
      id: m.id,
      group_id: m.group_id,
      author_id: m.author_id,
      author_name: this.memberName(m.author_id),
      is_own: m.author_id === caller,
      body: m.hidden_at == null || moderator ? m.body : null,
      created_at: m.created_at,
      edited_at: m.edited_at,
      deleted: m.deleted_at != null,
      hidden: m.hidden_at != null,
      hidden_reason:
        moderator || m.author_id === caller ? m.hidden_reason : null,
      pinned: m.pinned_at != null,
      ...(moderator
        ? {
            open_reports: this.groupMessageReports.filter(
              (r) => r.message_id === m.id && r.resolved_at == null,
            ).length,
          }
        : {}),
    };
  }

  private requireGroupPoster(groupId: string, callerAuthId?: string): string {
    const group = this.groups.find((g) => g.id === groupId);
    if (!group) throw new Error("Group not found");
    const caller = this.activeGroupCaller(callerAuthId);
    const m = this.groupMembershipOf(groupId, caller);
    if (!caller || m?.status !== "active") {
      throw new Error("Only members of this group can post here");
    }
    if (group.archived_at) {
      throw new Error("This group is archived; its discussion is read-only.");
    }
    if (
      group.posting_policy === "leads" &&
      m.role !== "lead" &&
      !this.isAdmin(callerAuthId ?? this.currentUser?.id)
    ) {
      throw new Error("Only this group's leads can post here.");
    }
    if (
      group.conduct_text != null &&
      m.conduct_version_accepted !== group.conduct_version
    ) {
      throw new Error(
        "Please accept this group's current code of conduct first.",
      );
    }
    return caller;
  }

  private messageBody(body: string): string {
    const clean = (body ?? "").replace(/^[ \t\r\n]+|[ \t\r\n]+$/g, "");
    if (clean.length < 1 || clean.length > 2000) {
      throw new Error("A message must be 1 to 2000 characters.");
    }
    return clean;
  }

  postGroupMessage(groupId: string, body: string, callerAuthId?: string) {
    const caller = this.requireGroupPoster(groupId, callerAuthId);
    const m: MockGroupMessage = {
      id: safeUuid(),
      group_id: groupId,
      author_id: caller,
      body: this.messageBody(body),
      created_at: new Date().toISOString(),
      edited_at: null,
      deleted_at: null,
      hidden_at: null,
      hidden_by: null,
      hidden_reason: null,
      pinned_at: null,
      pinned_by: null,
    };
    this.groupMessages.push(m);
    this.notify();
    return this.messageJson(m, caller, false);
  }

  private findMessage(messageId: string): MockGroupMessage {
    const m = this.groupMessages.find((x) => x.id === messageId);
    if (!m) throw new Error("Message not found");
    return m;
  }

  editGroupMessage(messageId: string, body: string, callerAuthId?: string) {
    const m = this.findMessage(messageId);
    const caller = this.groupCaller(callerAuthId)?.member_id ?? null;
    if (m.author_id !== caller)
      throw new Error("Only the author can edit a message");
    if (m.deleted_at) throw new Error("A deleted message cannot be edited.");
    if (m.hidden_at) throw new Error("A hidden message cannot be edited.");
    this.requireGroupPoster(m.group_id, callerAuthId);
    m.body = this.messageBody(body);
    m.edited_at = new Date().toISOString();
    this.notify();
    return this.messageJson(m, caller, false);
  }

  deleteGroupMessage(messageId: string, callerAuthId?: string) {
    const m = this.findMessage(messageId);
    const caller = this.groupCaller(callerAuthId)?.member_id ?? null;
    if (!caller || m.author_id !== caller)
      throw new Error("Only the author can delete a message");
    if (m.deleted_at)
      return {
        success: true as const,
        message_id: messageId,
        already_deleted: true,
      };
    m.body = null;
    m.deleted_at = new Date().toISOString();
    m.pinned_at = null;
    m.pinned_by = null;
    this.notify();
    return {
      success: true as const,
      message_id: messageId,
      already_deleted: false,
    };
  }

  reportGroupMessage(messageId: string, reason: string, callerAuthId?: string) {
    const m = this.findMessage(messageId);
    const caller = this.activeGroupCaller(callerAuthId);
    if (
      !caller ||
      this.groupMembershipOf(m.group_id, caller)?.status !== "active"
    ) {
      throw new Error("Only members of this group can report its messages");
    }
    if (m.author_id === caller)
      throw new Error("You cannot report your own message.");
    if (m.deleted_at) throw new Error("This message was deleted.");
    const clean = reason?.trim() ?? "";
    if (clean.length < 3 || clean.length > 500) {
      throw new Error(
        "Say in 3 to 500 characters what is wrong with the message.",
      );
    }
    if (
      this.groupMessageReports.some(
        (r) => r.message_id === messageId && r.reporter_id === caller,
      )
    ) {
      return {
        success: true as const,
        message_id: messageId,
        status: "already_reported" as const,
      };
    }
    this.groupMessageReports.push({
      id: safeUuid(),
      message_id: messageId,
      reporter_id: caller,
      reason: clean,
      created_at: new Date().toISOString(),
      resolved_at: null,
      resolved_by: null,
      resolution: null,
    });
    this.notify();
    return {
      success: true as const,
      message_id: messageId,
      status: "reported" as const,
    };
  }

  moderateGroupMessage(
    messageId: string,
    action: "hide" | "unhide" | "pin" | "unpin" | "dismiss_reports",
    reason?: string | null,
    callerAuthId?: string,
  ) {
    if (
      !["hide", "unhide", "pin", "unpin", "dismiss_reports"].includes(action)
    ) {
      throw new Error(
        "Action must be hide, unhide, pin, unpin or dismiss_reports",
      );
    }
    const m = this.findMessage(messageId);
    const caller = this.requireGroupManager(m.group_id, callerAuthId);
    const clean = reason?.trim() || null;
    if (clean != null && clean.length > 500)
      throw new Error("The reason must be at most 500 characters.");
    const now = new Date().toISOString();
    const open = this.groupMessageReports.filter(
      (r) => r.message_id === messageId && r.resolved_at == null,
    );
    let resolved = 0;
    const resolve = (resolution: "hidden" | "dismissed") => {
      for (const r of open) {
        r.resolved_at = now;
        r.resolved_by = caller;
        r.resolution = resolution;
      }
      resolved = open.length;
    };
    if (action === "hide") {
      if (m.deleted_at || m.hidden_at)
        throw new Error("This message is already hidden or deleted.");
      if (!clean || clean.length < 3) {
        throw new Error(
          "Give a reason of 3 to 500 characters; the author will see it.",
        );
      }
      m.hidden_at = now;
      m.hidden_by = caller;
      m.hidden_reason = clean;
      m.pinned_at = null;
      m.pinned_by = null;
      resolve("hidden");
    } else if (action === "unhide") {
      if (!m.hidden_at) throw new Error("This message is not hidden.");
      m.hidden_at = null;
      m.hidden_by = null;
      m.hidden_reason = null;
    } else if (action === "pin") {
      if (m.deleted_at || m.hidden_at)
        throw new Error("A hidden or deleted message cannot be pinned.");
      if (!m.pinned_at) {
        if (
          this.groupMessages.filter(
            (x) => x.group_id === m.group_id && x.pinned_at,
          ).length >= 3
        ) {
          throw new Error(
            "A group can pin at most 3 messages. Unpin one first.",
          );
        }
        m.pinned_at = now;
        m.pinned_by = caller;
      }
    } else if (action === "unpin") {
      m.pinned_at = null;
      m.pinned_by = null;
    } else {
      resolve("dismissed");
    }
    this.notify();
    return {
      success: true as const,
      message_id: messageId,
      action,
      reports_resolved: resolved,
    };
  }

  getGroupMessages(
    groupId: string,
    before?: string | null,
    limit?: number | null,
    callerAuthId?: string,
  ) {
    const group = this.groups.find((g) => g.id === groupId);
    if (!group) throw new Error("Group not found");
    const admin = this.isAdmin(callerAuthId ?? this.currentUser?.id);
    const caller = this.activeGroupCaller(callerAuthId);
    const ms = this.groupMembershipOf(groupId, caller);
    if (!admin && ms?.status !== "active") {
      throw new Error("Only members of this group can read its discussion");
    }
    const moderator = admin || this.groupIsLead(groupId, caller);
    const n = Math.min(Math.max(limit ?? 50, 1), 100);
    const all = this.groupMessages
      .filter((m) => m.group_id === groupId)
      .sort((a, b) =>
        a.created_at === b.created_at
          ? b.id.localeCompare(a.id)
          : b.created_at.localeCompare(a.created_at),
      );
    return {
      group_id: groupId,
      can_moderate: moderator,
      can_post:
        ms?.status === "active" &&
        !group.archived_at &&
        (group.posting_policy === "members" || ms.role === "lead" || admin) &&
        (group.conduct_text == null ||
          ms.conduct_version_accepted === group.conduct_version),
      messages: all
        .filter((m) => !before || m.created_at < before)
        .slice(0, n)
        .map((m) => this.messageJson(m, caller, moderator)),
      pinned: all
        .filter((m) => m.pinned_at)
        .sort((a, b) => (b.pinned_at ?? "").localeCompare(a.pinned_at ?? ""))
        .map((m) => this.messageJson(m, caller, moderator)),
    };
  }

  getGroupMessageReports(callerAuthId?: string) {
    if (!this.isAdmin(callerAuthId ?? this.currentUser?.id))
      throw new Error("Not authorized");
    const caller = this.activeGroupCaller(callerAuthId);
    const open = this.groupMessageReports.filter((r) => r.resolved_at == null);
    const ids = [...new Set(open.map((r) => r.message_id))];
    const first = (id: string) =>
      open
        .filter((r) => r.message_id === id)
        .map((r) => r.created_at)
        .sort()[0] ?? "";
    return {
      messages: ids
        .sort((a, b) => first(a).localeCompare(first(b)))
        .map((id) => {
          const m = this.findMessage(id);
          return {
            ...this.messageJson(m, caller, true),
            group_name:
              this.groups.find((g) => g.id === m.group_id)?.name ?? "",
            reports: open
              .filter((r) => r.message_id === id)
              .sort((a, b) => a.created_at.localeCompare(b.created_at))
              .map((r) => ({
                reporter_name: this.memberName(r.reporter_id),
                reason: r.reason,
                created_at: r.created_at,
              })),
          };
        }),
    };
  }

  // RPC: create_invitation. Mirrors the live RPC contract exactly:
  // the raw token is returned once and only its hash is ever stored.
  // record_member_consent: one row per required policy plus marketing_email.
  private recordConsent(
    memberId: string,
    profile: ConsentProfile,
    source: "signup" | "invitation",
  ) {
    const now = new Date().toISOString();
    const keys = [...consentItems(source).map((i) => i.key), "marketing_email"];
    for (const policy of keys) {
      this.consents.push({
        id: this.consents.length + 1,
        member_id: memberId,
        policy,
        version: POLICY_VERSION,
        accepted:
          policy === "marketing_email"
            ? profile.marketing_email === true
            : true,
        source,
        recorded_at: now,
      });
    }
  }

  /** A pending member with the consent profile (the signup trigger's effect). */
  private createPendingMember(
    email: string,
    profile: ConsentProfile,
    source: "signup" | "invitation",
  ): MockUser {
    const user: MockUser = {
      id: safeUuid(),
      member_id: safeUuid(),
      email: email.toLowerCase().trim(),
      full_name: profile.full_name.trim().replace(/\s+/g, " "),
      role: "member",
      standing_score: 0,
      status: "pending",
    };
    this.users.push(user);
    this.recordConsent(user.member_id, profile, source);
    this.notify();
    return user;
  }

  // GoTrue signUp + create_member_on_email_confirmation (20261120000000):
  // an invalid consent payload creates no member.
  signUp(email: string, password: string, profile: ConsentProfile | undefined) {
    const normalized = email.toLowerCase().trim();
    if (this.users.some((u) => u.email.toLowerCase() === normalized)) {
      throw new Error("User already registered");
    }
    if (password.length < 12) {
      throw new Error("Password should be at least 12 characters.");
    }
    if (!profile || consentProfileError(profile, "signup")) {
      throw new Error(
        consentProfileError(profile as ConsentProfile, "signup") ??
          "Accept every required policy (marked *) to continue",
      );
    }
    return this.createPendingMember(normalized, profile, "signup");
  }

  // RPC: redeem_invitation(p_token, p_password, p_profile) — 20261120000000.
  // The mock does not bind tokens; it redeems for the validate mock's address.
  redeemInvitation(
    token: string | null | undefined,
    password: string | null | undefined,
    profile: ConsentProfile | null | undefined,
  ) {
    if (!token) throw new Error("Invalid or expired invitation");
    const error = profile
      ? consentProfileError(profile, "invitation")
      : "Accept every required policy (marked *) to continue";
    if (error) throw new Error(error);
    const signedIn = this.currentUser;
    if (signedIn) {
      this.recordConsent(
        signedIn.member_id,
        profile as ConsentProfile,
        "invitation",
      );
      this.notify();
      return {
        success: true as const,
        member_id: signedIn.member_id,
        email: signedIn.email,
        joined_via_invitation_id: null,
      };
    }
    if ((password ?? "").length < 12) {
      throw new Error("Choose a password of at least 12 characters");
    }
    const email = "newmember@networktree.io";
    if (this.users.some((u) => u.email === email)) {
      throw new Error("Invalid or expired invitation");
    }
    const user = this.createPendingMember(
      email,
      profile as ConsentProfile,
      "invitation",
    );
    return {
      success: true as const,
      member_id: user.member_id,
      email,
      joined_via_invitation_id: null,
    };
  }

  createInvitation(email: string, callerAuthId?: string) {
    const authId = callerAuthId ?? this.currentUser?.id;
    const caller = this.users.find((u) => u.id === authId);
    if (!caller) throw new Error("Authentication required");

    const token = `inv-${safeUuid().slice(0, 8)}`;
    const created_at = new Date().toISOString();
    const expires_at = new Date(Date.now() + 7 * 86400000).toISOString();
    const newInv: MockInvitation = {
      id: safeUuid(),
      inviter_id: caller.member_id,
      token_hash: safeUuid().replace(/-/g, "") + safeUuid().replace(/-/g, ""),
      email,
      status: "pending",
      created_at,
      expires_at,
      redeemed_by_auth_id: null,
      redeemed_at: null,
    };
    this.invitations.unshift(newInv);
    this.notify();

    return {
      success: true as const,
      token,
      invitation_id: newInv.id,
      email,
      expires_at,
    };
  }

  private requireAdmin(callerAuthId: string | undefined, message: string) {
    const authId = callerAuthId ?? this.currentUser?.id;
    const caller = this.users.find((u) => u.id === authId);
    if (!caller || !this.isAdmin(caller.id)) throw new Error(message);
    return caller;
  }

  private setStatus(
    memberId: string,
    from: MemberStatus,
    to: MemberStatus,
    reason: string,
    decidedBy: string,
    at: Date,
  ) {
    this.memberStatuses.set(memberId, to);
    this.statusHistory.push({
      member_id: memberId,
      from_status: from,
      to_status: to,
      reason,
      decided_by: decidedBy,
      decided_at: at.toISOString(),
    });
  }

  /** Voids the member's unmatured accrued/reinstated shares (suspend, revoke). */
  private voidUnmatured(
    memberId: string,
    cause: string,
    changedBy: string,
    at: Date,
  ) {
    let count = 0;
    let units = 0;
    this.rewardShares = this.rewardShares.map((share) => {
      if (
        share.recipient_id !== memberId ||
        (share.status !== "accrued" && share.status !== "reinstated") ||
        share.payable_at === null ||
        new Date(share.payable_at).getTime() <= at.getTime()
      )
        return share;
      count++;
      units += Math.round(share.amount * 10_000);
      this.shareStatusLog.push({
        reward_share_id: share.id,
        from_status: share.status,
        to_status: "voided",
        cause,
        changed_by: changedBy,
        changed_at: at.toISOString(),
      });
      return { ...share, status: "voided" };
    });
    return { voided_shares: count, voided_amount: units / 10_000 };
  }

  // RPC: activate_member (pending → active only)
  activateMember(memberId: string, callerAuthId?: string) {
    const caller = this.requireAdmin(
      callerAuthId,
      "Only administrators can activate members",
    );
    const status = this.memberStatus(memberId);
    if (!status) throw new Error("Member not found");
    if (status !== "pending")
      throw new Error(
        `Only pending members can be activated (status: ${status})`,
      );
    this.setStatus(
      memberId,
      "pending",
      "active",
      "activated",
      caller.member_id,
      new Date(),
    );
    this.notify();
    return { success: true as const, member_id: memberId };
  }

  // RPC: suspend_member(p_member_id, p_reason)
  suspendMember(memberId: string, reason: string, callerAuthId?: string) {
    const caller = this.requireAdmin(
      callerAuthId,
      "Not authorized: only administrators can suspend members",
    );
    if (!reason || reason.trim().length < 10)
      throw new Error("A reason of at least 10 characters is required");
    const status = this.memberStatus(memberId);
    if (!status) throw new Error("Member not found");
    if (status !== "active")
      throw new Error(
        `Only active members can be suspended (status: ${status})`,
      );
    const at = new Date();
    this.setStatus(
      memberId,
      "active",
      "suspended",
      reason.trim(),
      caller.member_id,
      at,
    );
    const voided = this.voidUnmatured(
      memberId,
      "member_suspended",
      caller.member_id,
      at,
    );
    this.notify();
    return {
      success: true as const,
      member_id: memberId,
      status: "suspended",
      decided_by: caller.member_id,
      anchored_sanction_id: null,
      ...voided,
    };
  }

  // RPC: revoke_member(p_member_id, p_reason)
  revokeMember(memberId: string, reason: string, callerAuthId?: string) {
    const caller = this.requireAdmin(
      callerAuthId,
      "Not authorized: only administrators can revoke members",
    );
    if (memberId === caller.member_id)
      throw new Error("You cannot revoke your own membership");
    if (!reason || reason.trim().length < 10)
      throw new Error("A reason of at least 10 characters is required");
    const status = this.memberStatus(memberId);
    if (!status) throw new Error("Member not found");
    if (status === "revoked") throw new Error("Member is already revoked");
    if (status === "pending")
      throw new Error(
        "Pending members cannot be revoked; they can be left to expire",
      );
    const target = this.users.find((u) => u.member_id === memberId);
    if (target && this.isAdmin(target.id))
      throw new Error(
        "Member holds a live admin role; use revoke_admin before revoking membership",
      );
    const at = new Date();
    this.setStatus(
      memberId,
      status,
      "revoked",
      reason.trim(),
      caller.member_id,
      at,
    );
    const voided = this.voidUnmatured(
      memberId,
      "member_revoked",
      caller.member_id,
      at,
    );
    this.notify();
    return {
      success: true as const,
      member_id: memberId,
      status: "revoked",
      decided_by: caller.member_id,
      ...voided,
    };
  }

  // RPC: reactivate_member(p_member_id, p_note, p_reinstate_shares DEFAULT false)
  reactivateMember(
    memberId: string,
    note: string,
    reinstateShares: boolean | null = false,
    callerAuthId?: string,
  ) {
    const caller = this.requireAdmin(
      callerAuthId,
      "Not authorized: only administrators can reactivate members",
    );
    if (!note || note.trim().length < 10)
      throw new Error("A note of at least 10 characters is required");
    if (reinstateShares === null || typeof reinstateShares !== "boolean")
      throw new Error(
        "Say whether the shares voided by the suspension are reinstated",
      );
    const status = this.memberStatus(memberId);
    if (!status) throw new Error("Member not found");
    if (status !== "suspended")
      throw new Error(
        `Only suspended members can be reactivated (status: ${status})`,
      );
    if (
      this.statusHistory.some(
        (h) =>
          h.member_id === memberId &&
          h.to_status === "suspended" &&
          h.decided_by === caller.member_id,
      )
    )
      throw new Error(
        "Distinct decider: the admin who suspended this member cannot reactivate them",
      );

    const at = new Date();
    this.setStatus(
      memberId,
      "suspended",
      "active",
      note.trim(),
      caller.member_id,
      at,
    );

    let count = 0;
    let units = 0;
    if (reinstateShares) {
      // Only what this suspension voided: at suspension or minted voided while
      // suspended. Earlier voids stay decided.
      const suspendedAt = Math.max(
        ...this.statusHistory
          .filter(
            (h) => h.member_id === memberId && h.to_status === "suspended",
          )
          .map((h) => new Date(h.decided_at).getTime()),
      );
      const lastVoid = (shareId: string) => {
        const logs = this.shareStatusLog.filter(
          (l) => l.reward_share_id === shareId && l.to_status === "voided",
        );
        const last = logs[logs.length - 1];
        return last ? new Date(last.changed_at).getTime() : -Infinity;
      };
      this.rewardShares = this.rewardShares.map((share) => {
        if (
          share.recipient_id !== memberId ||
          share.status !== "voided" ||
          lastVoid(share.id) < suspendedAt
        )
          return share;
        count++;
        units += Math.round(share.amount * 10_000);
        this.shareStatusLog.push({
          reward_share_id: share.id,
          from_status: "voided",
          to_status: "reinstated",
          cause: "reinstated_on_reactivation",
          changed_by: caller.member_id,
          changed_at: at.toISOString(),
        });
        return { ...share, status: "reinstated" };
      });
    }
    this.notify();
    return {
      success: true as const,
      member_id: memberId,
      status: "active",
      decided_by: caller.member_id,
      reinstated_shares: count,
      reinstated_amount: units / 10_000,
    };
  }

  // RPC: update_rule_config
  updateRuleConfig(key: string, value: unknown, callerAuthId?: string) {
    const authId = callerAuthId ?? this.currentUser?.id;
    const caller = this.users.find((u) => u.id === authId);
    if (!caller || caller.role !== "admin") {
      throw new Error(
        "Not authorized: only administrators can change system rules",
      );
    }

    this.rules[key] = value;
    this.notify();
    return { success: true, key, value, updated_by: caller.member_id };
  }

  /**
   * Mutable staging insert into opportunity_tracker (AGENTS.md §5.6).
   * Members stage their own rows; admins may stage for anyone. Validation
   * mirrors the writer contract: authorized MVP options only, real co-
   * referrer member ids only.
   */
  insertOpportunity(row: Record<string, unknown>, callerAuthId?: string) {
    const authId = callerAuthId ?? this.currentUser?.id;
    const caller = this.users.find((u) => u.id === authId);
    if (!caller) throw new Error("Authentication required");

    const rowMemberId =
      row["member_id"] == null ? null : String(row["member_id"]);
    if (
      rowMemberId &&
      rowMemberId !== caller.member_id &&
      caller.role !== "admin"
    ) {
      throw new Error("Members may only stage their own opportunities");
    }

    const option = String(row["opportunity_type"] ?? "");
    if (!(
      option === "A" ||
      option === "B" ||
      option === "D" ||
      option === "E"
    )) {
      throw new Error("Option must be one of A, B, D or E.");
    }
    const title = String(row["title"] ?? "").trim();
    if (title.length < 3 || title.length > 200) {
      throw new Error("Opportunity name must be 3-200 characters.");
    }

    const estimated =
      row["estimated_value"] == null ? null : Number(row["estimated_value"]);
    if (estimated != null && (!Number.isFinite(estimated) || estimated <= 0)) {
      throw new Error("Estimated value must be a positive number.");
    }

    const referrerIds = Array.isArray(row["referred_by_contact_ids"])
      ? (row["referred_by_contact_ids"] as unknown[]).map(String)
      : [];
    for (const referrerId of referrerIds) {
      if (!this.users.some((u) => u.member_id === referrerId)) {
        throw new Error("A co-referrer is not a network member.");
      }
    }

    const opportunity: MockOpportunity = {
      id: safeUuid(),
      member_id: rowMemberId ?? caller.member_id,
      opportunity_type: option as MockOpportunity["opportunity_type"],
      title,
      estimated_value: estimated,
      currency: row["currency"] == null ? null : String(row["currency"]),
      notes: row["notes"] == null ? null : String(row["notes"]).slice(0, 2000),
      referred_by_contact_ids: referrerIds,
      status: String(row["status"] ?? "Submitted"),
      // Populated later by the pipeline-status webhook (reconciliation),
      // exactly like the live column — CRM references are NOT written here
      // at submission time.
      erpnext_lead_id:
        row["erpnext_lead_id"] == null ? null : String(row["erpnext_lead_id"]),
      created_at: new Date().toISOString(),
      updated_at: new Date().toISOString(),
    };
    this.opportunities.unshift(opportunity);
    this.notify();
    return { ...opportunity };
  }

  // Simulating external ERPNext submission (CRM proxy). Persistence lives in
  // opportunity_tracker (insertOpportunity) — this passthrough only stamps the
  // CRM response, exactly like the submit-opportunity Edge Function.
  submitOpportunity(body: Record<string, unknown>, callerAuthId?: string) {
    const authId = callerAuthId ?? this.currentUser?.id;
    const caller = this.users.find((u) => u.id === authId);
    if (!caller) throw new Error("Authentication required");

    const opportunityName = String(body["opportunity_name"] ?? "").trim();
    if (opportunityName.length < 3 || opportunityName.length > 200) {
      throw new Error("opportunity_name is required (3-200 characters).");
    }
    const option = String(body["opportunity_type"] ?? "");
    if (!(
      option === "A" ||
      option === "B" ||
      option === "D" ||
      option === "E"
    )) {
      throw new Error("Option must be one of A, B, D or E.");
    }
    const referrers = Array.isArray(body["referred_by_contact_ids"])
      ? (body["referred_by_contact_ids"] as unknown[]).map(String)
      : [];
    for (const referrer of referrers) {
      if (!this.users.some((u) => u.member_id === referrer)) {
        throw new Error("referred_by_contact_ids contains a non-member id.");
      }
    }

    const ref = `OPP-${Date.now().toString().slice(-6)}`;

    return {
      success: true as const,
      crm_reference: ref,
      submitted_by: caller.member_id,
      submitted_at: new Date().toISOString(),
      pipeline: "ERPNext (Mock)",
      ledger_written: false as const,
    };
  }
}

// Singleton store instance
// Pure: dropped from live builds together with the mock client (Phase 6).
export const mockStore = /* @__PURE__ */ new MockDataStore();
