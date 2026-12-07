// frontend/src/lib/mock-supabase-client.ts
//
// Mock Supabase Client that implements the exact interface used across TanStack hooks
// and routes, backed by the in-memory MockDataEngine.

import {
  mockStore,
  type GroupEventInput,
  type GroupRulesInput,
  type MockUser,
} from "./mock-data-engine";
import type { ConsentProfile } from "./policies";

type AuthListener = (event: string, session: MockSession | null) => void;

interface MockSession {
  access_token: string;
  refresh_token: string;
  expires_in: number;
  token_type: string;
  user: {
    id: string;
    email: string;
    created_at: string;
    user_metadata: Record<string, unknown>;
    app_metadata: Record<string, unknown>;
  };
}

type RpcArgs = Record<string, unknown> | undefined;

/** create_group / update_group named arguments → the mock's input. */
function groupRules(args: RpcArgs): GroupRulesInput {
  return {
    name: args?.["p_name"] as string,
    description: (args?.["p_description"] as string | null | undefined) ?? null,
    admin_only: (args?.["p_admin_only"] as boolean | undefined) ?? false,
    min_standing_score:
      (args?.["p_min_standing_score"] as number | null | undefined) ?? null,
    join_policy:
      (args?.["p_join_policy"] as GroupRulesInput["join_policy"] | undefined) ??
      "request",
    capacity: (args?.["p_capacity"] as number | null | undefined) ?? null,
    visibility:
      (args?.["p_visibility"] as GroupRulesInput["visibility"] | undefined) ??
      "listed",
    posting_policy:
      (args?.["p_posting_policy"] as
        GroupRulesInput["posting_policy"] | undefined) ?? "members",
    conduct_text:
      (args?.["p_conduct_text"] as string | null | undefined) ?? null,
  };
}

/** create_group_event / update_group_event named arguments. */
function eventInput(args: RpcArgs): GroupEventInput {
  return {
    title: args?.["p_title"] as string,
    description: (args?.["p_description"] as string | null | undefined) ?? null,
    starts_at: args?.["p_starts_at"] as string,
    ends_at: args?.["p_ends_at"] as string,
    location_kind: args?.[
      "p_location_kind"
    ] as GroupEventInput["location_kind"],
    location: (args?.["p_location"] as string | null | undefined) ?? null,
    meeting_url: (args?.["p_meeting_url"] as string | null | undefined) ?? null,
    capacity: (args?.["p_capacity"] as number | null | undefined) ?? null,
  };
}

function userToSession(user: MockUser | null): MockSession | null {
  if (!user) return null;
  return {
    access_token: `mock-jwt-${user.id}`,
    refresh_token: `mock-refresh-${user.id}`,
    expires_in: 3600,
    token_type: "bearer",
    user: {
      id: user.id,
      email: user.email,
      created_at: new Date().toISOString(),
      user_metadata: {
        full_name: user.full_name,
        role: user.role,
      },
      app_metadata: {
        provider: "email",
        role: user.role,
      },
    },
  };
}

type MockRow = Record<string, unknown>;

class MockQueryBuilder {
  private tableName: string;
  private filters: Array<(row: MockRow) => boolean> = [];
  private orderField: string | null = null;
  private orderAsc: boolean = true;
  private limitCount: number | null = null;
  private offsetCount: number = 0;
  private insertedRows: MockRow[] | null = null;

  constructor(tableName: string) {
    this.tableName = tableName;
  }

  select(
    _columns = "*",
    _options?: { count?: "exact" | "planned" | "estimated" },
  ) {
    return this;
  }

  eq(field: string, value: unknown) {
    this.filters.push((row: MockRow) => {
      if (field.includes("->>")) {
        const parts = field.split("->>");
        const objKey = parts[0]?.trim();
        const jsonKey = parts[1]?.trim();
        if (objKey && jsonKey) {
          const rowObj = row[objKey] as Record<string, unknown> | undefined;
          const jsonVal = rowObj?.[jsonKey];
          return String(jsonVal) === String(value);
        }
        return false;
      }
      return String(row[field]) === String(value);
    });
    return this;
  }

  neq(field: string, value: unknown) {
    this.filters.push((row: MockRow) => String(row[field]) !== String(value));
    return this;
  }

  in(field: string, values: unknown[]) {
    this.filters.push((row: MockRow) =>
      values.map(String).includes(String(row[field])),
    );
    return this;
  }

  or(clauseStr: string) {
    const clauses = clauseStr
      .split(",")
      .map((c) => c.trim())
      .filter(Boolean);
    this.filters.push((row: MockRow) => {
      return clauses.some((clause) => {
        const parts = clause.split(".");
        if (parts.length === 3 && parts[0] && parts[1] && parts[2]) {
          const col = parts[0];
          const op = parts[1];
          const target = parts[2];
          if (op === "eq") {
            return String(row[col]) === String(target);
          }
          if (op === "neq") {
            return String(row[col]) !== String(target);
          }
        }
        return false;
      });
    });
    return this;
  }

  order(field: string, options?: { ascending?: boolean }) {
    this.orderField = field;
    this.orderAsc = options?.ascending ?? true;
    return this;
  }

  range(from: number, to: number) {
    this.offsetCount = from;
    this.limitCount = to - from + 1;
    return this;
  }

  limit(count: number) {
    this.limitCount = count;
    return this;
  }

  /**
   * Mutable staging inserts only (opportunity_tracker, AGENTS.md §5.6).
   * Ledger tables never accept client-side inserts here: value_event rows are
   * created exclusively through the simulated admin/webhook paths.
   */
  insert(values: MockRow | MockRow[]) {
    const pending = Array.isArray(values) ? values : [values];
    if (this.tableName !== "opportunity_tracker") {
      throw new Error(
        `Mock insert into "${this.tableName}" is not implemented.`,
      );
    }
    this.insertedRows = pending.map(
      (row) => mockStore.insertOpportunity(row) as unknown as MockRow,
    );
    return this.select();
  }

  private resolveData(): { rows: MockRow[]; count: number } {
    if (this.insertedRows) {
      return { rows: this.insertedRows, count: this.insertedRows.length };
    }

    let rows: MockRow[] = [];
    const curAuthId = mockStore.currentUser?.id;
    const curMemberId = mockStore.currentUser?.member_id;

    switch (this.tableName) {
      case "member":
        rows = mockStore.users.map((u) => ({
          id: u.member_id,
          auth_id: u.id,
          standing_score: mockStore.calculateMemberStanding(u.member_id),
          status: mockStore.memberStatus(u.member_id) ?? "active",
          metadata: {
            full_name: u.full_name,
            email: u.email,
            role: u.role,
          },
          created_at: new Date().toISOString(),
          updated_at: new Date().toISOString(),
        }));
        break;

      case "value_event":
        rows = mockStore.events.map((e) => ({
          id: e.id,
          actor_id: e.actor_id,
          amount: e.amount,
          currency: e.currency,
          approver_1_id: e.approver_1_id,
          approver_2_id: e.approver_2_id,
          status: e.status,
          metadata: e.metadata,
          created_at: e.created_at,
        }));
        break;

      case "value_event_approval":
        rows = mockStore.approvals.map((a) => ({
          id: a.id,
          value_event_id: a.value_event_id,
          approver_id: a.approver_id,
          approval_slot: a.approval_slot,
          approval_type: a.approval_type,
          created_at: a.created_at,
        }));
        break;

      case "reward_share":
        rows = mockStore.rewardShares.map((rs) => ({
          id: rs.id,
          value_event_id: rs.value_event_id,
          recipient_id: rs.recipient_id,
          level: rs.level,
          amount: rs.amount,
          status: rs.status,
          payable_at: rs.payable_at,
          created_at: rs.created_at,
        }));
        break;

      case "group":
        rows = mockStore.groups.map((g) => ({
          id: g.id,
          name: g.name,
          description: g.description,
          admin_only: g.admin_only,
          min_standing_score: g.min_standing_score,
          created_at: g.created_at,
          archived_at: g.archived_at,
          join_policy: g.join_policy,
          capacity: g.capacity,
          visibility: g.visibility,
          posting_policy: g.posting_policy,
          conduct_text: g.conduct_text,
          conduct_version: g.conduct_version,
        }));
        break;

      case "group_membership":
        rows = mockStore.groupMemberships
          .filter(
            (m) => mockStore.isAdmin(curAuthId) || m.member_id === curMemberId,
          )
          .map((m) => ({
            id: m.id,
            group_id: m.group_id,
            member_id: m.member_id,
            status: m.status,
            created_at: m.created_at,
            decided_at: m.decided_at,
            decided_by: m.decided_by,
            decided_reason: m.decided_reason,
            role: m.role,
            conduct_version_accepted: m.conduct_version_accepted,
            invited_by: m.invited_by,
          }));
        break;

      case "my_rewards":
        rows = mockStore.getMyRewards(curAuthId);
        break;

      case "rule_config":
        // Includes synthetic id/created_at — the live table (migration
        // 20261007000000) has them, so the projection must carry them too.
        rows = Object.entries(mockStore.rules).map(([key, value]) => ({
          id: `rule-${key}`,
          key,
          value,
          is_active: true,
          created_at: new Date(0).toISOString(),
        }));
        break;

      case "redemption_request":
        rows = mockStore.redemptions
          .filter(
            (r) => mockStore.isAdmin(curAuthId) || r.member_id === curMemberId,
          )
          .map((r) => ({
            id: r.id,
            member_id: r.member_id,
            points_deducted: r.points_deducted,
            fiat_value: r.fiat_value,
            currency: r.currency,
            status: r.status,
            created_at: r.created_at,
            decided_at: r.decided_at,
            decided_by: r.decided_by,
            decided_reason: r.decided_reason,
            metadata: r.metadata,
            destination_method: r.destination_method,
            destination_hint: r.destination_hint,
            destination_version: r.destination_version,
            gross_amount: r.gross_amount,
            tax_rate: r.tax_rate,
            tax_withheld: r.tax_withheld,
            net_amount: r.net_amount,
            approved_by: r.approved_by,
            approved_at: r.approved_at,
            payment_reference: r.payment_reference,
          }));
        break;

      // 20261118000000: own row or admin (RLS member_payout_profile_select).
      case "member_payout_profile":
        rows = mockStore.payoutProfiles
          .filter(
            (p) => mockStore.isAdmin(curAuthId) || p.member_id === curMemberId,
          )
          .map((p) => ({ ...p }));
        break;

      case "payout_destination":
        rows = mockStore.payoutDestinations
          .filter(
            (d) => mockStore.isAdmin(curAuthId) || d.member_id === curMemberId,
          )
          .map((d) => ({ ...d }));
        break;

      // Admin only (RLS payout_attempt_select_admin, 20261119000000).
      case "payout_attempt":
        rows = mockStore.isAdmin(curAuthId)
          ? mockStore.payoutAttempts.map((a) => ({ ...a }))
          : [];
        break;

      // Own + admin (RLS member_consent_select_own / _select_admin).
      case "member_consent":
        rows = mockStore.consents
          .filter(
            (c) => mockStore.isAdmin(curAuthId) || c.member_id === curMemberId,
          )
          .map((c) => ({ ...c }));
        break;

      // Admin only (RLS payout_tax_record_select_admin).
      case "payout_tax_record":
        rows = mockStore.isAdmin(curAuthId)
          ? mockStore.payoutTaxRecords.map((t) => ({ ...t }))
          : [];
        break;

      case "identity_signal":
        rows = mockStore.signals
          .filter(
            (s) => mockStore.isAdmin(curAuthId) || s.member_id === curMemberId,
          )
          .map((s, idx) => ({
            id: `signal-${idx + 1}`,
            member_id: s.member_id,
            signal: s.signal,
            source: s.source,
            signal_metadata: {},
            created_at: s.created_at,
          }));
        break;

      case "invitation":
        // Columns mirror the live PostgreSQL invitation table 1:1 so toggling
        // VITE_USE_MOCK_DATA never changes component behavior.
        rows = mockStore.invitations
          .filter(
            (inv) =>
              mockStore.isAdmin(curAuthId) || inv.inviter_id === curMemberId,
          )
          .map((inv) => ({
            id: inv.id,
            inviter_id: inv.inviter_id,
            token_hash: inv.token_hash,
            email: inv.email,
            status: inv.status,
            created_at: inv.created_at,
            expires_at: inv.expires_at,
            redeemed_by_auth_id: inv.redeemed_by_auth_id,
            redeemed_at: inv.redeemed_at,
          }));
        break;

      case "opportunity_tracker":
        // RLS matrix (AGENTS.md §5.2): admins read all, members only their
        // own staging rows. Columns mirror the live PostgreSQL schema
        // (migration 20261026000001) 1:1 so toggling VITE_USE_MOCK_DATA
        // never changes component behavior.
        rows = mockStore.opportunities
          .filter(
            (o) => mockStore.isAdmin(curAuthId) || o.member_id === curMemberId,
          )
          .map((o) => ({
            id: o.id,
            member_id: o.member_id,
            opportunity_type: o.opportunity_type,
            title: o.title,
            estimated_value: o.estimated_value,
            currency: o.currency,
            notes: o.notes,
            referred_by_contact_ids: o.referred_by_contact_ids,
            status: o.status,
            erpnext_lead_id: o.erpnext_lead_id,
            created_at: o.created_at,
            updated_at: o.updated_at,
          }));
        break;

      case "status_history":
        // status_history_select_own + status_history_select_admin
        rows = mockStore.statusHistory
          .filter(
            (h) => mockStore.isAdmin(curAuthId) || h.member_id === curMemberId,
          )
          .map((h, index) => ({ id: `status-history-${index}`, ...h }));
        break;

      case "joining_edge":
      case "backing":
      default:
        rows = [];
        break;
    }

    // Apply filters
    for (const filter of this.filters) {
      rows = rows.filter(filter);
    }

    // Apply ordering
    if (this.orderField) {
      const field = this.orderField;
      const asc = this.orderAsc;
      rows = [...rows].sort((a, b) => {
        const valA = a[field];
        const valB = b[field];
        if (valA === valB) return 0;
        if (valA === undefined || valA === null) return 1;
        if (valB === undefined || valB === null) return -1;
        if (typeof valA === "number" && typeof valB === "number") {
          return asc ? valA - valB : valB - valA;
        }
        const strA = String(valA);
        const strB = String(valB);
        return asc ? strA.localeCompare(strB) : strB.localeCompare(strA);
      });
    }

    const totalCount = rows.length;

    // Apply pagination
    if (this.offsetCount > 0) {
      rows = rows.slice(this.offsetCount);
    }
    if (this.limitCount !== null) {
      rows = rows.slice(0, this.limitCount);
    }

    return { rows, count: totalCount };
  }

  async then<TResult1 = unknown, TResult2 = never>(
    onfulfilled?:
      | ((value: {
          data: MockRow[] | null;
          error: { message: string; code?: string } | null;
          count?: number;
        }) => TResult1 | PromiseLike<TResult1>)
      | null,
    onrejected?: ((reason: unknown) => TResult2 | PromiseLike<TResult2>) | null,
  ): Promise<TResult1 | TResult2> {
    try {
      const { rows, count } = this.resolveData();
      const result = { data: rows, error: null, count };
      return onfulfilled
        ? onfulfilled(result)
        : (result as unknown as TResult1);
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      const errorResult = { data: null, error: { message: msg } };
      return onrejected
        ? onrejected(err)
        : onfulfilled
          ? onfulfilled(errorResult)
          : (errorResult as unknown as TResult1);
    }
  }

  async single() {
    const { rows } = this.resolveData();
    if (rows.length === 0) {
      return {
        data: null,
        error: { message: "Row not found", code: "PGRST116" },
      };
    }
    return { data: rows[0], error: null };
  }

  async maybeSingle() {
    const { rows } = this.resolveData();
    return { data: rows[0] ?? null, error: null };
  }
}

export class MockSupabaseClient {
  private authListeners: AuthListener[] = [];

  constructor() {
    mockStore.subscribe(() => {
      const session = userToSession(mockStore.currentUser);
      this.authListeners.forEach((l) => l("USER_UPDATED", session));
    });
  }

  auth = {
    getSession: async () => {
      return {
        data: { session: userToSession(mockStore.currentUser) },
        error: null,
      };
    },
    getUser: async () => {
      const session = userToSession(mockStore.currentUser);
      return { data: { user: session?.user ?? null }, error: null };
    },
    signInWithPassword: async ({
      email,
    }: {
      email: string;
      password?: string;
    }) => {
      const user = mockStore.users.find(
        (u) => u.email.toLowerCase() === email.toLowerCase().trim(),
      );
      if (!user) {
        return {
          data: { session: null, user: null },
          error: { message: "Invalid login credentials." },
        };
      }
      mockStore.setCurrentUser(user);
      const session = userToSession(user);
      this.authListeners.forEach((l) => l("SIGNED_IN", session));
      return { data: { session, user: session?.user }, error: null };
    },
    signInWithOtp: async ({
      email,
      options,
    }: {
      email: string;
      options?: { shouldCreateUser?: boolean; emailRedirectTo?: string };
    }) => {
      const user = mockStore.users.find(
        (u) => u.email.toLowerCase() === email.toLowerCase().trim(),
      );
      if (!user && options?.shouldCreateUser === false) {
        // GoTrue's answer for an unknown address with shouldCreateUser:false.
        return {
          data: {},
          error: {
            message: "Signups not allowed for otp",
            code: "otp_disabled",
          },
        };
      }
      if (user) {
        mockStore.setCurrentUser(user);
      }
      return { data: {}, error: null };
    },
    signUp: async ({
      email,
      password,
      options,
    }: {
      email: string;
      password: string;
      options?: {
        data?: { signup?: ConsentProfile };
        emailRedirectTo?: string;
      };
    }) => {
      try {
        const user = mockStore.signUp(email, password, options?.data?.signup);
        mockStore.setCurrentUser(user);
        const session = userToSession(user);
        this.authListeners.forEach((l) => l("SIGNED_IN", session));
        return {
          data: {
            session,
            user: session ? { ...session.user, identities: [{}] } : null,
          },
          error: null,
        };
      } catch (err) {
        return {
          data: { session: null, user: null },
          error: { message: (err as Error).message },
        };
      }
    },
    signOut: async () => {
      mockStore.setCurrentUser(null);
      this.authListeners.forEach((l) => l("SIGNED_OUT", null));
      return { error: null };
    },
    onAuthStateChange: (callback: AuthListener) => {
      this.authListeners.push(callback);
      // Fire initial state
      callback("INITIAL_SESSION", userToSession(mockStore.currentUser));
      return {
        data: {
          subscription: {
            unsubscribe: () => {
              this.authListeners = this.authListeners.filter(
                (l) => l !== callback,
              );
            },
          },
        },
      };
    },
  };

  from(tableName: string) {
    return new MockQueryBuilder(tableName);
  }

  async rpc(fnName: string, args?: Record<string, unknown>) {
    try {
      switch (fnName) {
        case "is_admin":
          return { data: mockStore.isAdmin(), error: null };

        case "get_active_rules":
          return { data: mockStore.rules, error: null };

        case "get_dashboard_summary":
          return { data: mockStore.getDashboardSummary(), error: null };

        // AGENTS.md §3: no mock RPC may write the ledger. Opportunities are
        // staged via opportunity_tracker inserts + the submit-opportunity
        // passthrough; value events arise only from the webhook simulation
        // (emitMockWebhook) and are then dual-signed via confirm_value_event.

        case "confirm_value_event":
          return {
            data: mockStore.confirmValueEvent(args?.["event_id"] as string),
            error: null,
          };

        case "get_network":
          return { data: mockStore.getNetwork(), error: null };

        case "get_value_event_detail":
          return {
            data: mockStore.getValueEventDetail(args?.["p_event_id"] as string),
            error: null,
          };

        case "vouch_for_skill":
          return {
            data: mockStore.vouchForSkill(args?.["p_member_id"] as string),
            error: null,
          };

        case "record_skill_vouch":
          return {
            data: mockStore.recordSkillVouch(
              args?.["p_member_id"] as string,
              args?.["p_skill"] as string,
            ),
            error: null,
          };

        case "get_skill_vouches":
          return {
            data: mockStore.getSkillVouches(args?.["p_member_id"] as string),
            error: null,
          };

        case "request_to_join_group":
          return {
            data: mockStore.requestToJoinGroup(
              args?.["p_group_id"] as string,
              (args?.["p_conduct_version"] as number | null | undefined) ??
                null,
            ),
            error: null,
          };

        case "decide_group_membership":
          return {
            data: mockStore.decideGroupMembership(
              args?.["p_membership_id"] as string,
              args?.["p_action"] as "approve" | "reject" | "remove",
              args?.["p_reason"] as string | undefined,
            ),
            error: null,
          };

        case "create_group":
          return { data: mockStore.createGroup(groupRules(args)), error: null };

        case "update_group":
          return {
            data: mockStore.updateGroup(args?.["p_group_id"] as string, {
              ...groupRules(args),
              archived: args?.["p_archived"] as boolean,
            }),
            error: null,
          };

        case "leave_group":
          return {
            data: mockStore.leaveGroup(args?.["p_group_id"] as string),
            error: null,
          };

        case "get_group_roster":
          return {
            data: mockStore.getGroupRoster(args?.["p_group_id"] as string),
            error: null,
          };

        case "invite_to_group":
          return {
            data: mockStore.inviteToGroup(
              args?.["p_group_id"] as string,
              args?.["p_email"] as string,
            ),
            error: null,
          };

        case "set_group_lead":
          return {
            data: mockStore.setGroupLead(
              args?.["p_membership_id"] as string,
              args?.["p_lead"] as boolean,
            ),
            error: null,
          };

        case "create_group_event":
          return {
            data: mockStore.createGroupEvent(
              args?.["p_group_id"] as string,
              eventInput(args),
            ),
            error: null,
          };

        case "update_group_event":
          return {
            data: mockStore.updateGroupEvent(
              args?.["p_event_id"] as string,
              eventInput(args),
            ),
            error: null,
          };

        case "publish_group_event":
          return {
            data: mockStore.publishGroupEvent(args?.["p_event_id"] as string),
            error: null,
          };

        case "cancel_group_event":
          return {
            data: mockStore.cancelGroupEvent(
              args?.["p_event_id"] as string,
              args?.["p_reason"] as string,
            ),
            error: null,
          };

        case "rsvp_group_event":
          return {
            data: mockStore.rsvpGroupEvent(
              args?.["p_event_id"] as string,
              args?.["p_response"] as "going" | "maybe" | "declined",
            ),
            error: null,
          };

        case "set_group_event_attendance":
          return {
            data: mockStore.setGroupEventAttendance(
              args?.["p_event_id"] as string,
              args?.["p_member_id"] as string,
              args?.["p_attended"] as boolean,
            ),
            error: null,
          };

        case "get_group_events":
          return {
            data: mockStore.getGroupEvents(args?.["p_group_id"] as string),
            error: null,
          };

        case "get_group_event_rsvps":
          return {
            data: mockStore.getGroupEventRsvps(args?.["p_event_id"] as string),
            error: null,
          };

        case "post_group_message":
          return {
            data: mockStore.postGroupMessage(
              args?.["p_group_id"] as string,
              args?.["p_body"] as string,
            ),
            error: null,
          };

        case "edit_group_message":
          return {
            data: mockStore.editGroupMessage(
              args?.["p_message_id"] as string,
              args?.["p_body"] as string,
            ),
            error: null,
          };

        case "delete_group_message":
          return {
            data: mockStore.deleteGroupMessage(
              args?.["p_message_id"] as string,
            ),
            error: null,
          };

        case "report_group_message":
          return {
            data: mockStore.reportGroupMessage(
              args?.["p_message_id"] as string,
              args?.["p_reason"] as string,
            ),
            error: null,
          };

        case "moderate_group_message":
          return {
            data: mockStore.moderateGroupMessage(
              args?.["p_message_id"] as string,
              args?.["p_action"] as
                "hide" | "unhide" | "pin" | "unpin" | "dismiss_reports",
              (args?.["p_reason"] as string | null | undefined) ?? null,
            ),
            error: null,
          };

        case "get_group_messages":
          return {
            data: mockStore.getGroupMessages(
              args?.["p_group_id"] as string,
              (args?.["p_before"] as string | null | undefined) ?? null,
              (args?.["p_limit"] as number | null | undefined) ?? null,
            ),
            error: null,
          };

        case "get_group_message_reports":
          return { data: mockStore.getGroupMessageReports(), error: null };

        case "request_redemption":
          return {
            data: mockStore.requestRedemption(
              Number(args?.["request_amount"]),
              args?.["currency_code"] as string | null | undefined,
            ),
            error: null,
          };

        case "process_redemption_request":
          return {
            data: mockStore.processRedemptionRequest(
              args?.["p_request_id"] as string,
              args?.["p_status"] as "processing" | "paid" | "rejected",
              args?.["p_reason"] as string | undefined,
              args?.["p_payment_reference"] as string | undefined,
            ),
            error: null,
          };

        case "dispatch_payout":
          return {
            data: mockStore.dispatchPayout(
              args?.["p_request_id"] as string,
              args?.["p_bank_code"] as string | null | undefined,
            ),
            error: null,
          };

        case "resolve_payout_attempt":
          return {
            data: mockStore.resolvePayoutAttempt(
              args?.["p_attempt_id"] as string,
              args?.["p_outcome"] as string,
              args?.["p_payment_reference"] as string | null | undefined,
              args?.["p_note"] as string | null | undefined,
            ),
            error: null,
          };

        case "set_payout_profile":
          return {
            data: mockStore.setPayoutProfile(
              args?.["p_legal_name"] as string,
              args?.["p_kra_pin"] as string,
            ),
            error: null,
          };

        case "set_payout_destination":
          return {
            data: mockStore.setPayoutDestination(
              args?.["p_method"] as string,
              args?.["p_phone"] as string | null | undefined,
              args?.["p_bank_name"] as string | null | undefined,
              args?.["p_account_number"] as string | null | undefined,
              args?.["p_account_name"] as string | null | undefined,
            ),
            error: null,
          };

        case "verify_payout_profile":
          return {
            data: mockStore.verifyPayoutProfile(
              args?.["p_member_id"] as string,
              args?.["p_decision"] as string,
              args?.["p_note"] as string | null | undefined,
            ),
            error: null,
          };

        case "create_invitation":
          return {
            data: mockStore.createInvitation(args?.["p_email"] as string),
            error: null,
          };

        case "activate_member":
          return {
            data: mockStore.activateMember(args?.["member_id"] as string),
            error: null,
          };

        case "validate_invitation_token":
          return {
            data: {
              valid: true,
              email: "newmember@networktree.io",
              inviter_name: "Admin Approver One",
            },
            error: null,
          };

        case "redeem_invitation":
          return {
            data: mockStore.redeemInvitation(
              args?.["p_token"] as string | undefined,
              args?.["p_password"] as string | null | undefined,
              args?.["p_profile"] as ConsentProfile | null | undefined,
            ),
            error: null,
          };

        case "open_sanctions":
          return { data: [], error: null };

        case "suspend_member":
          return {
            data: mockStore.suspendMember(
              args?.["p_member_id"] as string,
              args?.["p_reason"] as string,
            ),
            error: null,
          };

        case "reactivate_member":
          return {
            data: mockStore.reactivateMember(
              args?.["p_member_id"] as string,
              args?.["p_note"] as string,
              // DEFAULT false when omitted; an explicit null is refused (22023).
              args && "p_reinstate_shares" in args
                ? (args["p_reinstate_shares"] as boolean | null)
                : false,
            ),
            error: null,
          };

        case "revoke_member":
          return {
            data: mockStore.revokeMember(
              args?.["p_member_id"] as string,
              args?.["p_reason"] as string,
            ),
            error: null,
          };

        case "decide_sanction":
          return { data: { success: true }, error: null };

        case "update_rule_config":
          return {
            data: mockStore.updateRuleConfig(
              args?.["p_key"] as string,
              args?.["p_value"],
            ),
            error: null,
          };

        default:
          return {
            data: null,
            error: { message: `Mock RPC ${fnName} not implemented.` },
          };
      }
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      return { data: null, error: { message: msg } };
    }
  }

  functions = {
    invoke: async (
      functionName: string,
      options?: { body?: Record<string, unknown> },
    ) => {
      if (functionName === "submit-opportunity") {
        return {
          data: mockStore.submitOpportunity(options?.body ?? {}),
          error: null,
        };
      }
      return { data: { success: true }, error: null };
    },
  };
}

// Pure: a live build (no dev tooling) never reads it, so the bundler drops
// the whole mock client and engine (Phase 6, AGENTS.md §7.6).
export const mockSupabase = /* @__PURE__ */ new MockSupabaseClient();
