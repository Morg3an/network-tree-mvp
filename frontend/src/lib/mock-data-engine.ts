// frontend/src/lib/mock-data-engine.ts
//
// Mock Data Engine: Perfectly replicates the database state from seed_rewards_test.sql.
// Provides in-memory persistence, RPC simulation, and authentication simulation
// for admin1@networktree.io, partner@networktree.io, and mulweyemorgan12@gmail.com.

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
}

export interface MockInvitation {
  id: string;
  inviter_id: string;
  email: string;
  token: string;
  created_at: string;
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
}

// -----------------------------------------------------------------------------
// SEED IDENTIFIERS (Exact matches from seed_rewards_test.sql & seed.sql)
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
    email: "mulweyemorgan12@gmail.com",
    full_name: "Morgan Mulweye",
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

// Backing chains from seed_rewards_test.sql:
// Chain 1: Admin 1 -> Morgan -> New Member
// Chain 2: Admin 2 -> Partner -> Client Alpha
// Chain 3: Partner -> Sub-Partner -> Retail Merchant
export const SEED_BACKING: MockBacking[] = [
  {
    backer_id: "b1111111-1111-4111-b111-111111111111", // Admin 1
    backed_id: "b4444444-4444-4444-b444-444444444444", // Morgan
  },
  {
    backer_id: "b4444444-4444-4444-b444-444444444444", // Morgan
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

// Value Events from seed_rewards_test.sql:
// M1: 5,000 KES (Confirmed, Morgan L1 3,500)
// M2: 10,000 KES (Confirmed, Morgan L1 7,000)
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
  // M1 (5,000 KES): Morgan L1 3,500; Admin 1 L2 1,500
  {
    id: "20000000-0000-0000-0000-000000000001",
    value_event_id: "f1111111-1111-4111-f111-111111111111",
    recipient_id: "b4444444-4444-4444-b444-444444444444", // Morgan
    level: 1,
    amount: 3500,
    created_at: new Date(Date.now() - 2 * 86400000).toISOString(),
  },
  {
    id: "20000000-0000-0000-0000-000000000002",
    value_event_id: "f1111111-1111-4111-f111-111111111111",
    recipient_id: "b1111111-1111-4111-b111-111111111111", // Admin 1
    level: 2,
    amount: 1500,
    created_at: new Date(Date.now() - 2 * 86400000).toISOString(),
  },
  // M2 (10,000 KES): Morgan L1 7,000; Admin 1 L2 3,000
  {
    id: "20000000-0000-0000-0000-000000000003",
    value_event_id: "f2222222-2222-4222-f222-222222222222",
    recipient_id: "b4444444-4444-4444-b444-444444444444", // Morgan
    level: 1,
    amount: 7000,
    created_at: new Date(Date.now() - 86400000).toISOString(),
  },
  {
    id: "20000000-0000-0000-0000-000000000004",
    value_event_id: "f2222222-2222-4222-f222-222222222222",
    recipient_id: "b1111111-1111-4111-b111-111111111111", // Admin 1
    level: 2,
    amount: 3000,
    created_at: new Date(Date.now() - 86400000).toISOString(),
  },
  // P1 (20,000 KES): Partner L1 14,000; Admin 2 L2 6,000
  {
    id: "20000000-0000-0000-0000-000000000005",
    value_event_id: "f3333333-3333-4333-f333-333333333333",
    recipient_id: "b3333333-3333-4333-b333-333333333333", // Partner
    level: 1,
    amount: 14000,
    created_at: new Date(Date.now() - 3 * 86400000).toISOString(),
  },
  {
    id: "20000000-0000-0000-0000-000000000006",
    value_event_id: "f3333333-3333-4333-f333-333333333333",
    recipient_id: "b2222222-2222-4222-b222-222222222222", // Admin 2
    level: 2,
    amount: 6000,
    created_at: new Date(Date.now() - 3 * 86400000).toISOString(),
  },
  // P2 (10,000 KES): Sub-Partner L1 7,000; Partner L2 3,000
  {
    id: "20000000-0000-0000-0000-000000000007",
    value_event_id: "f4444444-4444-4444-f444-444444444444",
    recipient_id: "d3333333-3333-4333-d333-333333333333", // Sub-Partner
    level: 1,
    amount: 7000,
    created_at: new Date(Date.now() - 2 * 86400000).toISOString(),
  },
  {
    id: "20000000-0000-0000-0000-000000000008",
    value_event_id: "f4444444-4444-4444-f444-444444444444",
    recipient_id: "b3333333-3333-4333-b333-333333333333", // Partner
    level: 2,
    amount: 3000,
    created_at: new Date(Date.now() - 2 * 86400000).toISOString(),
  },
  // P3 (15,000 KES): Partner L1 10,500 (seeded pending share from seed_rewards_test.sql lines 207-210)
  {
    id: "20000000-0000-0000-0000-000000000009",
    value_event_id: "f5555555-5555-4555-f555-555555555555",
    recipient_id: "b3333333-3333-4333-b333-333333333333", // Partner
    level: 1,
    amount: 10500,
    created_at: new Date(Date.now() - 4 * 3600000).toISOString(),
  },
];

export const SEED_RULES: Record<string, unknown> = {
  currency_default: "KES",
  reward_percentages: { level_1: 0.7, level_2: 0.3 },
  score_decay: { decay_percent: 0.05, period_days: 30, vouch_grace_days: 14 },
  cash_redemption: { conversion_rate: 1.0, min_points: 500 },
};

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
  invitations: MockInvitation[] = [];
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
    // Restore or default to Morgan or Partner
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
    this.invitations = [];
    this.skillVouches = [];
    this.notify();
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
    return user?.role === "admin";
  }

  // RPC: confirm_value_event
  confirmValueEvent(eventId: string, callerAuthId?: string) {
    const authId = callerAuthId ?? this.currentUser?.id;
    const caller = this.users.find((u) => u.id === authId);
    if (!caller) throw new Error("Authentication required");
    if (caller.role !== "admin")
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

    let field: "approver_1_id" | "approver_2_id";
    let fullyConfirmed = false;

    if (!event.approver_1_id) {
      field = "approver_1_id";
      event.approver_1_id = caller.member_id;
      fullyConfirmed = event.approver_2_id !== null;
    } else {
      field = "approver_2_id";
      event.approver_2_id = caller.member_id;
      fullyConfirmed = true;
    }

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
      // Calculate reward shares if not yet generated
      const existingShares = this.rewardShares.filter(
        (rs) => rs.value_event_id === eventId,
      );
      if (existingShares.length === 0) {
        // Find direct backer (L1) and second-tier backer (L2)
        const l1Backing = this.backing.find(
          (b) => b.backed_id === event.actor_id,
        );
        if (l1Backing) {
          const l1Share = event.amount * 0.7;
          this.rewardShares.push({
            id: safeUuid(),
            value_event_id: eventId,
            recipient_id: l1Backing.backer_id,
            level: 1,
            amount: l1Share,
            created_at: new Date().toISOString(),
          });
          sharesCreated++;

          const l2Backing = this.backing.find(
            (b) => b.backed_id === l1Backing.backer_id,
          );
          if (l2Backing) {
            const l2Share = event.amount * 0.3;
            this.rewardShares.push({
              id: safeUuid(),
              value_event_id: eventId,
              recipient_id: l2Backing.backer_id,
              level: 2,
              amount: l2Share,
              created_at: new Date().toISOString(),
            });
            sharesCreated++;
          }
        }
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

  // RPC: admin_propose_value_event. The proposer occupies approval slot 1;
  // a distinct admin must still supply slot 2 before any shares are minted.
  adminProposeValueEvent(
    actorId: string,
    amount: number,
    reference?: string | null,
    description?: string | null,
    currency?: string | null,
    callerAuthId?: string,
  ) {
    const authId = callerAuthId ?? this.currentUser?.id;
    const caller = this.users.find((u) => u.id === authId);
    if (!caller || caller.role !== "admin") {
      throw new Error(
        "Not authorized: only administrators can propose value events",
      );
    }
    const actor = this.users.find((u) => u.member_id === actorId);
    if (!actor) throw new Error("Actor member not found");
    if (actor.member_id === caller.member_id) {
      throw new Error(
        "You cannot propose a value event where you are the actor",
      );
    }
    if (!Number.isFinite(amount) || amount <= 0) {
      throw new Error("Amount must be greater than zero");
    }

    const event: MockValueEvent = {
      id: safeUuid(),
      actor_id: actor.member_id,
      amount,
      currency: (
        currency ||
        (this.rules["currency_default"] as string) ||
        "KES"
      ).toUpperCase(),
      approver_1_id: caller.member_id,
      approver_2_id: null,
      status: "pending_confirmation",
      metadata: {
        event_reference: reference?.trim() || "ADMIN-DIRECT",
        description: description?.trim() || "Value event recorded by admin",
        proposed_by_admin: caller.member_id,
        actor_name: actor.full_name,
      },
      created_at: new Date().toISOString(),
    };
    this.events.unshift(event);
    this.approvals.unshift({
      id: safeUuid(),
      value_event_id: event.id,
      approver_id: caller.member_id,
      approval_slot: "approver_1_id",
      approval_type: "admin",
      created_at: event.created_at,
    });
    this.notify();
    return {
      success: true,
      event_id: event.id,
      status: "pending_confirmation",
      approver_1_id: caller.member_id,
    };
  }

  emitMockWebhook(
    actorId: string | undefined,
    amount: number,
    reference: string,
    currency: string,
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
        description: "ERPNext webhook: Opportunity closed won",
        erpnext_deal_id: reference,
        actor_name: actor.full_name,
      },
      created_at: new Date().toISOString(),
    };
    this.events.unshift(event);
    this.notify();
    return event;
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
      return event?.status === "confirmed" ? sum + share.amount : sum;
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
      .filter((rs) => rs.recipient_id === memberId)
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

    const totalAccrued = callerShares
      .filter((rs) => {
        const ev = this.events.find((e) => e.id === rs.value_event_id);
        return ev?.status === "confirmed";
      })
      .reduce((sum, rs) => sum + rs.amount, 0);

    const pointsDeducted = this.redemptions
      .filter((r) => r.member_id === memberId && r.status !== "rejected")
      .reduce((sum, r) => sum + r.points_deducted, 0);

    const liquidStanding = Math.max(0, totalAccrued - pointsDeducted);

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

  // RPC: request_redemption
  requestRedemption(pointsDeducted: number, callerAuthId?: string) {
    const authId = callerAuthId ?? this.currentUser?.id;
    const caller = this.users.find((u) => u.id === authId);
    if (!caller) throw new Error("Authentication required");
    if (pointsDeducted <= 0)
      throw new Error("Points to redeem must be greater than zero");

    const rewards = this.getMyRewards(caller.id);
    const liquidStanding = rewards[0]?.liquid_standing ?? 0;

    const cashRule = this.rules["cash_redemption"] as
      { conversion_rate?: number; min_points?: number } | undefined;
    const minPoints = cashRule?.min_points ?? 0;
    const rate = cashRule?.conversion_rate ?? 1.0;
    const currency = (this.rules["currency_default"] as string) ?? "KES";

    if (pointsDeducted < minPoints)
      throw new Error(`Minimum redeemable points is ${minPoints}`);
    if (pointsDeducted > liquidStanding)
      throw new Error(`Insufficient liquid standing: ${liquidStanding}`);

    const fiatValue = Math.round(pointsDeducted * rate * 10000) / 10000;
    const req: MockRedemptionRequest = {
      id: safeUuid(),
      member_id: caller.member_id,
      points_deducted: pointsDeducted,
      fiat_value: fiatValue,
      currency,
      status: "pending",
      created_at: new Date().toISOString(),
      decided_at: null,
      decided_by: null,
      decided_reason: null,
    };

    this.redemptions.unshift(req);
    this.notify();

    return {
      success: true as const,
      request_id: req.id,
      points_deducted: pointsDeducted,
      fiat_value: fiatValue,
      currency,
      status: "pending" as const,
    };
  }

  // RPC: process_redemption_request
  processRedemptionRequest(
    requestId: string,
    status: "processing" | "paid" | "rejected",
    reason?: string | null,
    callerAuthId?: string,
  ) {
    const authId = callerAuthId ?? this.currentUser?.id;
    const caller = this.users.find((u) => u.id === authId);
    if (!caller || caller.role !== "admin") {
      throw new Error("Only administrators can process redemption payouts");
    }
    const req = this.redemptions.find((r) => r.id === requestId);
    if (!req) throw new Error("Redemption request not found");

    req.status = status;
    req.decided_at = new Date().toISOString();
    req.decided_by = caller.member_id;
    req.decided_reason = reason ?? null;
    this.notify();

    return {
      success: true as const,
      request_id: req.id,
      status: req.status,
      decided_by: caller.member_id,
    };
  }

  // RPC: create_invitation
  createInvitation(email: string, callerAuthId?: string) {
    const authId = callerAuthId ?? this.currentUser?.id;
    const caller = this.users.find((u) => u.id === authId);
    if (!caller) throw new Error("Authentication required");

    const token = `inv-${safeUuid().slice(0, 8)}`;
    const newInv: MockInvitation = {
      id: safeUuid(),
      inviter_id: caller.member_id,
      email,
      token,
      created_at: new Date().toISOString(),
    };
    this.invitations.unshift(newInv);
    this.notify();

    return {
      success: true as const,
      token,
      invitation_id: newInv.id,
    };
  }

  // RPC: activate_member
  activateMember(memberId: string, callerAuthId?: string) {
    const authId = callerAuthId ?? this.currentUser?.id;
    const caller = this.users.find((u) => u.id === authId);
    if (!caller || caller.role !== "admin") {
      throw new Error("Only administrators can activate members");
    }
    const member = this.users.find((u) => u.member_id === memberId);
    if (!member) throw new Error("Member not found");
    this.notify();

    return {
      success: true as const,
      member_id: memberId,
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

  // Simulating external ERPNext submission (CRM proxy)
  submitOpportunity(body: Record<string, unknown>, callerAuthId?: string) {
    const authId = callerAuthId ?? this.currentUser?.id;
    const caller = this.users.find((u) => u.id === authId);
    if (!caller) throw new Error("Authentication required");

    const opportunityName = String(body["opportunity_name"] ?? "Deal");
    const ref = `OPP-${Date.now().toString().slice(-4)}`;

    return {
      success: true,
      crm_reference: ref,
      submitted_by: caller.member_id,
      submitted_at: new Date().toISOString(),
      pipeline: "ERPNext (Mock)",
      ledger_written: false,
    };
  }
}

// Singleton store instance
export const mockStore = new MockDataStore();
