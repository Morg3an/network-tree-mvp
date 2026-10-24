// frontend/src/lib/mock-supabase-client.ts
//
// Mock Supabase Client that implements the exact interface used across TanStack hooks
// and routes, backed by the in-memory MockDataEngine.

import { mockStore, type MockUser } from "./mock-data-engine";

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

  private resolveData(): { rows: MockRow[]; count: number } {
    let rows: MockRow[] = [];
    const curAuthId = mockStore.currentUser?.id;
    const curMemberId = mockStore.currentUser?.member_id;

    switch (this.tableName) {
      case "member":
        rows = mockStore.users.map((u) => ({
          id: u.member_id,
          auth_id: u.id,
          standing_score: mockStore.calculateMemberStanding(u.member_id),
          status: "active",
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
          created_at: rs.created_at,
        }));
        break;

      case "my_rewards":
        rows = mockStore.getMyRewards(curAuthId);
        break;

      case "rule_config":
        rows = Object.entries(mockStore.rules).map(([key, value]) => ({
          key,
          value,
          is_active: true,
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
          }));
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
        rows = mockStore.invitations
          .filter(
            (inv) =>
              mockStore.isAdmin(curAuthId) || inv.inviter_id === curMemberId,
          )
          .map((inv) => ({
            id: inv.id,
            inviter_id: inv.inviter_id,
            email: inv.email,
            status: "pending",
            created_at: inv.created_at,
            expires_at: new Date(Date.now() + 7 * 86400000).toISOString(),
          }));
        break;

      case "status_history":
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
    signInWithOtp: async ({ email }: { email: string }) => {
      const user = mockStore.users.find(
        (u) => u.email.toLowerCase() === email.toLowerCase().trim(),
      );
      if (user) {
        mockStore.setCurrentUser(user);
      }
      return { data: {}, error: null };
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

        case "admin_propose_value_event":
          return {
            data: mockStore.adminProposeValueEvent(
              args?.["p_actor_id"] as string,
              Number(args?.["p_amount"]),
              args?.["p_reference"] as string | undefined,
              args?.["p_description"] as string | undefined,
              args?.["p_currency"] as string | undefined,
            ),
            error: null,
          };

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

        case "request_redemption":
          return {
            data: mockStore.requestRedemption(
              Number(args?.["p_points_deducted"]),
            ),
            error: null,
          };

        case "process_redemption_request":
          return {
            data: mockStore.processRedemptionRequest(
              args?.["p_request_id"] as string,
              args?.["p_status"] as "processing" | "paid" | "rejected",
              args?.["p_reason"] as string | undefined,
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
            data: {
              success: true,
              member_id: "d1111111-1111-4111-d111-111111111111",
            },
            error: null,
          };

        case "open_sanctions":
          return { data: [], error: null };

        case "suspend_member":
        case "reactivate_member":
        case "decide_sanction":
        case "revoke_member":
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

export const mockSupabase = new MockSupabaseClient();
