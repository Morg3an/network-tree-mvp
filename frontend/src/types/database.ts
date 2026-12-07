export type Json =
  | string
  | number
  | boolean
  | null
  | { [key: string]: Json | undefined }
  | Json[];

export type MemberStatus = "active" | "suspended" | "revoked" | "pending";

export interface MemberMetadata {
  role?: "admin" | "member";
  full_name?: string;
  email?: string;
  erpnext_contact_id?: string;
  erpnext_id?: string;
  [key: string]: unknown;
}

export interface Member {
  id: string;
  auth_id: string;
  standing_score: number;
  status: MemberStatus | string;
  metadata: MemberMetadata;
  created_at: string;
  updated_at: string;
}

export type IdentitySignalType =
  "email_verified" | "erpnext_contact_mapped" | "member_activated";

export interface IdentitySignal {
  id: string;
  member_id: string;
  signal: IdentitySignalType | string;
  source: "auth" | "app" | "admin" | "webhook" | string;
  signal_metadata: Json;
  created_at: string;
}

export interface SkillVouch {
  id: string;
  member_id: string;
  vouched_by_member_id: string;
  skill: string;
  created_at: string;
}

export type ValueEventStatus =
  "pending_confirmation" | "confirmed" | "rejected";

export interface ValueEventMetadata {
  description?: string;
  actor_name?: string;
  erpnext_deal_id?: string;
  erpnext_event_id?: string;
  event_reference?: string;
  doctype?: string;
  erpnext_contact_id?: string;
  received_at?: string;
  raw_status?: string;
  [key: string]: unknown;
}

export interface ValueEvent {
  id: string;
  actor_id: string;
  amount: number;
  currency: string;
  approver_1_id: string | null;
  approver_2_id: string | null;
  status?: ValueEventStatus | string;
  metadata: ValueEventMetadata | null;
  created_at: string;
}

export interface ValueEventApproval {
  id: string;
  value_event_id: string;
  approver_id: string;
  approval_slot: "approver_1_id" | "approver_2_id" | string;
  approval_type: "admin" | "designated" | string;
  created_at: string;
}

export interface JoiningEdge {
  id: string;
  inviter_id: string;
  invitee_id: string;
  created_at: string;
}

export interface Backing {
  id: string;
  backer_id: string;
  backed_id: string;
  created_at: string;
}

export interface RewardShare {
  id: string;
  value_event_id: string;
  recipient_id: string;
  level: number;
  amount: number;
  /** Maturity flag driving the redeemable (liquid) balance. */
  status?: "accrued" | "payable" | "voided" | "reinstated" | string;
  /** Business-day maturity (20261112000000); NULL only for legacy payable rows. */
  payable_at?: string | null;
  created_at: string;
}

export interface Group {
  id: string;
  name: string;
  description: string | null;
  admin_only: boolean;
  min_standing_score: number | null;
  created_at: string;
  /** Set while the group takes no new members (20261203000000). */
  archived_at: string | null;
  /** Rules (20261204000000). */
  join_policy: "open" | "request" | "invite";
  capacity: number | null;
  visibility: "listed" | "unlisted";
  posting_policy: "members" | "leads";
  conduct_text: string | null;
  conduct_version: number;
}

export interface GroupMembership {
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

/** create_group_event / update_group_event arguments (20261205000000). */
export interface GroupEventArgs {
  p_title: string;
  p_description: string | null;
  p_starts_at: string;
  p_ends_at: string;
  p_location_kind: "in_person" | "online";
  p_location: string | null;
  p_meeting_url: string | null;
  p_capacity: number | null;
}

export interface ConfirmValueEventRpcResult {
  success: boolean;
  message: string;
  event_id: string;
  approved_as?: "approver_1_id" | "approver_2_id";
  approved_by?: string;
  already_approved?: boolean;
  fully_confirmed?: boolean;
  reward_shares_created?: number;
}

export interface InvitationMetadata {
  [key: string]: unknown;
}

export interface Invitation {
  id: string;
  inviter_id: string;
  token_hash: string;
  email: string;
  status: "pending" | "redeemed" | "revoked" | string;
  created_at: string;
  expires_at: string;
  redeemed_by_auth_id: string | null;
  redeemed_at: string | null;
}

export interface CreateInvitationRpcResult {
  invitation_id: string;
  /** Shown exactly once at creation time — never retrievable again. */
  token: string;
  email: string;
  expires_at: string;
}

export interface RedeemInvitationRpcResult {
  success: boolean;
  member_id: string;
  auth_user_id: string;
  email: string;
  inviter_id: string;
  joined_via_invitation_id: string;
}

export interface RewardSharesRpcInfo {
  reward_shares_created: number;
}

export type Database = {
  public: {
    Tables: {
      backing: {
        Row: {
          backed_id: string;
          backer_id: string;
          created_at: string;
          id: string;
        };
        Insert: {
          backed_id: string;
          backer_id: string;
          created_at?: string;
          id?: string;
        };
        Update: {
          backed_id?: string;
          backer_id?: string;
          created_at?: string;
          id?: string;
        };
        Relationships: [
          {
            foreignKeyName: "backing_backed_id_fkey";
            columns: ["backed_id"];
            isOneToOne: true;
            referencedRelation: "member";
            referencedColumns: ["id"];
          },
          {
            foreignKeyName: "backing_backer_id_fkey";
            columns: ["backer_id"];
            isOneToOne: false;
            referencedRelation: "member";
            referencedColumns: ["id"];
          },
        ];
      };
      redemption_request: {
        Row: {
          id: string;
          member_id: string;
          points_deducted: number;
          fiat_value: number;
          currency: string;
          status: string;
          created_at: string;
          decided_at: string | null;
          decided_by: string | null;
          decided_reason: string | null;
          /** `{}` on new rows; legacy rows (before 20261118000000) hold the old payout details. */
          metadata: Json;
          // Payout snapshot (20261118000000); all NULL on legacy rows.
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
        };
        Insert: {
          id?: string;
          member_id: string;
          points_deducted: number;
          fiat_value: number;
          currency: string;
          status?: string;
          created_at?: string;
          decided_at?: string | null;
          decided_by?: string | null;
          decided_reason?: string | null;
        };
        Update: {
          // Financial columns are immutable (trigger-enforced); only the
          // lifecycle fields may move, via the admin RPC.
          status?: string;
          decided_at?: string | null;
          decided_by?: string | null;
          decided_reason?: string | null;
        };
        Relationships: [];
      };
      member_payout_profile: {
        Row: {
          member_id: string;
          legal_name: string;
          kra_pin: string;
          kyc_status: "pending" | "verified" | "rejected";
          kyc_decided_by: string | null;
          kyc_decided_at: string | null;
          kyc_note: string | null;
          created_at: string;
          updated_at: string;
        };
        // Written only through set_payout_profile / verify_payout_profile.
        Insert: Record<string, never>;
        Update: Record<string, never>;
        Relationships: [];
      };
      payout_destination: {
        Row: {
          member_id: string;
          method: "mpesa" | "bank";
          phone: string | null;
          bank_name: string | null;
          account_number: string | null;
          account_name: string | null;
          version: number;
          changed_at: string;
          created_at: string;
        };
        // Written only through set_payout_destination.
        Insert: Record<string, never>;
        Update: Record<string, never>;
        Relationships: [];
      };
      payout_tax_record: {
        Row: {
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
        };
        // Written by process_redemption_request (paid); immutable, 7-year retention.
        Insert: Record<string, never>;
        Update: Record<string, never>;
        Relationships: [];
      };
      payout_attempt: {
        // Stage 2 (20261119000000): one IntaSend send of a processing request.
        Row: {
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
          status:
            "queued" | "sending" | "sent" | "succeeded" | "failed" | "unknown";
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
        };
        // Written only by dispatch_payout, resolve_payout_attempt and the worker; admin SELECT only.
        Insert: Record<string, never>;
        Update: Record<string, never>;
        Relationships: [];
      };
      status_history: {
        Row: {
          id: string;
          member_id: string;
          from_status: string;
          to_status: string;
          reason: string;
          decided_at: string;
        };
        Insert: {
          id?: string;
          member_id: string;
          from_status?: string;
          to_status: string;
          reason: string;
          decided_at?: string;
        };
        Update: {
          id?: string;
          member_id?: string;
          from_status?: string;
          to_status?: string;
          reason?: string;
          decided_at?: string;
        };
        Relationships: [];
      };
      invitation: {
        Row: {
          created_at: string;
          email: string;
          expires_at: string;
          id: string;
          inviter_id: string;
          redeemed_at: string | null;
          redeemed_by_auth_id: string | null;
          status: string;
          token_hash: string;
        };
        Insert: {
          created_at?: string;
          email: string;
          expires_at?: string;
          id?: string;
          inviter_id: string;
          redeemed_at?: string | null;
          redeemed_by_auth_id?: string | null;
          status?: string;
          token_hash: string;
        };
        Update: {
          created_at?: string;
          email?: string;
          expires_at?: string;
          id?: string;
          inviter_id?: string;
          redeemed_at?: string | null;
          redeemed_by_auth_id?: string | null;
          status?: string;
          token_hash?: string;
        };
        Relationships: [
          {
            foreignKeyName: "invitation_inviter_id_fkey";
            columns: ["inviter_id"];
            isOneToOne: false;
            referencedRelation: "member";
            referencedColumns: ["id"];
          },
          {
            foreignKeyName: "invitation_redeemed_by_auth_id_fkey";
            columns: ["redeemed_by_auth_id"];
            isOneToOne: false;
            referencedRelation: "users";
            referencedColumns: ["id"];
          },
        ];
      };
      identity_signal: {
        Row: {
          created_at: string;
          id: string;
          member_id: string;
          signal: string;
          signal_metadata: Json;
          source: string;
        };
        Insert: {
          created_at?: string;
          id?: string;
          member_id: string;
          signal: string;
          signal_metadata?: Json;
          source?: string;
        };
        Update: {
          created_at?: string;
          id?: string;
          member_id?: string;
          signal?: string;
          signal_metadata?: Json;
          source?: string;
        };
        Relationships: [];
      };
      skill_vouch: {
        Row: {
          created_at: string;
          id: string;
          member_id: string;
          skill: string;
          vouched_by_member_id: string;
        };
        Insert: {
          created_at?: string;
          id?: string;
          member_id: string;
          skill: string;
          vouched_by_member_id: string;
        };
        Update: {
          created_at?: string;
          id?: string;
          member_id?: string;
          skill?: string;
          vouched_by_member_id?: string;
        };
        Relationships: [];
      };
      joining_edge: {
        Row: {
          created_at: string;
          id: string;
          invitee_id: string;
          inviter_id: string;
        };
        Insert: {
          created_at?: string;
          id?: string;
          invitee_id: string;
          inviter_id: string;
        };
        Update: {
          created_at?: string;
          id?: string;
          invitee_id?: string;
          inviter_id?: string;
        };
        Relationships: [
          {
            foreignKeyName: "joining_edge_invitee_id_fkey";
            columns: ["invitee_id"];
            isOneToOne: true;
            referencedRelation: "member";
            referencedColumns: ["id"];
          },
          {
            foreignKeyName: "joining_edge_inviter_id_fkey";
            columns: ["inviter_id"];
            isOneToOne: false;
            referencedRelation: "member";
            referencedColumns: ["id"];
          },
        ];
      };
      member: {
        Row: {
          auth_id: string;
          created_at: string;
          id: string;
          metadata: Json;
          standing_score: number;
          status: string;
          updated_at: string;
        };
        Insert: {
          auth_id: string;
          created_at?: string;
          id?: string;
          metadata?: Json;
          standing_score?: number;
          status?: string;
          updated_at?: string;
        };
        Update: {
          auth_id?: string;
          created_at?: string;
          id?: string;
          metadata?: Json;
          standing_score?: number;
          status?: string;
          updated_at?: string;
        };
        Relationships: [];
      };
      reward_share: {
        Row: {
          amount: number;
          created_at: string;
          id: string;
          level: number;
          recipient_id: string;
          value_event_id: string;
          status?: "accrued" | "payable" | "voided" | "reinstated";
          payable_at?: string | null;
        };
        Insert: {
          amount: number;
          created_at?: string;
          id?: string;
          level: number;
          recipient_id: string;
          value_event_id: string;
          status?: "accrued" | "payable" | "voided" | "reinstated";
          payable_at?: string | null;
        };
        Update: {
          amount?: number;
          created_at?: string;
          id?: string;
          level?: number;
          recipient_id?: string;
          value_event_id?: string;
        };
        Relationships: [
          {
            foreignKeyName: "reward_share_recipient_id_fkey";
            columns: ["recipient_id"];
            isOneToOne: false;
            referencedRelation: "member";
            referencedColumns: ["id"];
          },
          {
            foreignKeyName: "reward_share_value_event_id_fkey";
            columns: ["value_event_id"];
            isOneToOne: false;
            referencedRelation: "value_event";
            referencedColumns: ["id"];
          },
        ];
      };
      value_event: {
        Row: {
          actor_id: string;
          amount: number;
          approver_1_id: string | null;
          approver_2_id: string | null;
          created_at: string;
          currency: string;
          id: string;
          metadata: Json;
          status: string;
        };
        Insert: {
          actor_id: string;
          amount: number;
          approver_1_id?: string | null;
          approver_2_id?: string | null;
          created_at?: string;
          currency?: string;
          id?: string;
          metadata?: Json;
          status?: string;
        };
        Update: {
          actor_id?: string;
          amount?: number;
          approver_1_id?: string | null;
          approver_2_id?: string | null;
          created_at?: string;
          currency?: string;
          id?: string;
          metadata?: Json;
          status?: string;
        };
        Relationships: [
          {
            foreignKeyName: "value_event_actor_id_fkey";
            columns: ["actor_id"];
            isOneToOne: false;
            referencedRelation: "member";
            referencedColumns: ["id"];
          },
          {
            foreignKeyName: "value_event_approver_1_id_fkey";
            columns: ["approver_1_id"];
            isOneToOne: false;
            referencedRelation: "member";
            referencedColumns: ["id"];
          },
          {
            foreignKeyName: "value_event_approver_2_id_fkey";
            columns: ["approver_2_id"];
            isOneToOne: false;
            referencedRelation: "member";
            referencedColumns: ["id"];
          },
        ];
      };
      value_event_approval: {
        Row: {
          approval_slot: string;
          approval_type: string;
          approver_id: string;
          created_at: string;
          id: string;
          value_event_id: string;
        };
        Insert: {
          approval_slot: string;
          approval_type?: string;
          approver_id: string;
          created_at?: string;
          id?: string;
          value_event_id: string;
        };
        Update: {
          approval_slot?: string;
          approval_type?: string;
          approver_id?: string;
          created_at?: string;
          id?: string;
          value_event_id?: string;
        };
        Relationships: [
          {
            foreignKeyName: "value_event_approval_value_event_id_fkey";
            columns: ["value_event_id"];
            isOneToOne: false;
            referencedRelation: "value_event";
            referencedColumns: ["id"];
          },
          {
            foreignKeyName: "value_event_approval_approver_id_fkey";
            columns: ["approver_id"];
            isOneToOne: false;
            referencedRelation: "member";
            referencedColumns: ["id"];
          },
        ];
      };
    };
    Views: {
      my_rewards: {
        Row: {
          reward_id: string;
          value_event_id: string;
          recipient_id: string;
          level: number;
          amount: number;
          event_amount: number;
          currency: string;
          event_status: string;
          actor_id: string;
          event_created_at: string;
          event_reference: string | null;
          event_description: string | null;
          incoming: boolean;
          total_accrued: number;
          points_deducted: number;
          liquid_standing: number;
          share_status:
            "accrued" | "payable" | "voided" | "reinstated" | string;
          /** 20261112000000: when the share matures (NULL = legacy payable). */
          share_payable_at: string | null;
          /** Share counts toward liquid_standing right now. */
          share_available: boolean;
          /** Caller's accrued/reinstated shares that have not matured yet. */
          maturing_balance: number;
        };
        Relationships: [];
      };
      group: {
        Row: Group;
        Relationships: [];
      };
    };
    Functions: {
      confirm_value_event: {
        Args: {
          event_id: string;
        };
        Returns: Json;
      };
      activate_member: {
        Args: {
          p_member_id: string;
        };
        Returns: Json;
      };
      create_invitation: {
        Args: {
          p_email: string;
        };
        Returns: Json;
      };
      current_member_id: {
        Args: Record<PropertyKey, never>;
        Returns: string;
      };
      is_admin: {
        Args: Record<PropertyKey, never>;
        Returns: boolean;
      };
      get_active_rules: {
        Args: Record<PropertyKey, never>;
        Returns: Json;
      };
      get_dashboard_summary: {
        Args: Record<PropertyKey, never>;
        Returns: Json;
      };
      get_skill_vouches: {
        Args: { p_member_id: string };
        Returns: Json;
      };
      open_sanctions: {
        Args: Record<PropertyKey, never>;
        Returns: Json;
      };
      suspend_member: {
        Args: {
          p_member_id: string;
          p_reason: string;
        };
        Returns: Json;
      };
      reactivate_member: {
        Args: {
          p_member_id: string;
          p_note: string;
          /** 20261112000000: reinstate the voids since the latest suspension. */
          p_reinstate_shares?: boolean;
        };
        Returns: Json;
      };
      revoke_member: {
        Args: {
          p_member_id: string;
          p_reason: string;
        };
        Returns: Json;
      };
      decide_sanction: {
        Args: {
          p_sanction_id: string;
          p_uphold: boolean;
        };
        Returns: Json;
      };
      validate_invitation_token: {
        Args: {
          p_token: string;
        };
        Returns: Json;
      };
      redeem_invitation: {
        Args: {
          p_token: string;
          p_password: string;
        };
        Returns: Json;
      };
      request_redemption: {
        Args: {
          request_amount: number;
          currency_code?: string | null;
        };
        Returns: Json;
      };
      set_payout_profile: {
        Args: { p_legal_name: string; p_kra_pin: string };
        Returns: Json;
      };
      set_payout_destination: {
        Args: {
          p_method: string;
          p_phone?: string | null;
          p_bank_name?: string | null;
          p_account_number?: string | null;
          p_account_name?: string | null;
        };
        Returns: Json;
      };
      verify_payout_profile: {
        Args: {
          p_member_id: string;
          p_decision: string;
          p_note?: string | null;
        };
        Returns: Json;
      };
      request_to_join_group: {
        Args: { p_group_id: string; p_conduct_version?: number | null };
        Returns: Json;
      };
      decide_group_membership: {
        Args: {
          p_membership_id: string;
          p_action: "approve" | "reject" | "remove";
          p_reason?: string | null;
        };
        Returns: Json;
      };
      create_group: {
        Args: {
          p_name: string;
          p_description?: string | null;
          p_admin_only?: boolean;
          p_min_standing_score?: number | null;
          p_join_policy?: string;
          p_capacity?: number | null;
          p_visibility?: string;
          p_posting_policy?: string;
          p_conduct_text?: string | null;
        };
        Returns: Json;
      };
      update_group: {
        Args: {
          p_group_id: string;
          p_name: string;
          p_description: string | null;
          p_admin_only: boolean;
          p_min_standing_score: number | null;
          p_archived: boolean;
          p_join_policy: string;
          p_capacity: number | null;
          p_visibility: string;
          p_posting_policy: string;
          p_conduct_text: string | null;
        };
        Returns: Json;
      };
      invite_to_group: {
        Args: { p_group_id: string; p_email: string };
        Returns: Json;
      };
      set_group_lead: {
        Args: { p_membership_id: string; p_lead: boolean };
        Returns: Json;
      };
      create_group_event: {
        Args: GroupEventArgs & { p_group_id: string };
        Returns: Json;
      };
      update_group_event: {
        Args: GroupEventArgs & { p_event_id: string };
        Returns: Json;
      };
      publish_group_event: {
        Args: { p_event_id: string };
        Returns: Json;
      };
      cancel_group_event: {
        Args: { p_event_id: string; p_reason: string };
        Returns: Json;
      };
      rsvp_group_event: {
        Args: { p_event_id: string; p_response: string };
        Returns: Json;
      };
      set_group_event_attendance: {
        Args: { p_event_id: string; p_member_id: string; p_attended: boolean };
        Returns: Json;
      };
      get_group_events: {
        Args: { p_group_id: string };
        Returns: Json;
      };
      get_group_event_rsvps: {
        Args: { p_event_id: string };
        Returns: Json;
      };
      post_group_message: {
        Args: { p_group_id: string; p_body: string };
        Returns: Json;
      };
      edit_group_message: {
        Args: { p_message_id: string; p_body: string };
        Returns: Json;
      };
      delete_group_message: {
        Args: { p_message_id: string };
        Returns: Json;
      };
      report_group_message: {
        Args: { p_message_id: string; p_reason: string };
        Returns: Json;
      };
      moderate_group_message: {
        Args: {
          p_message_id: string;
          p_action: string;
          p_reason?: string | null;
        };
        Returns: Json;
      };
      get_group_messages: {
        Args: {
          p_group_id: string;
          p_before?: string | null;
          p_limit?: number | null;
        };
        Returns: Json;
      };
      get_group_message_reports: {
        Args: Record<string, never>;
        Returns: Json;
      };
      leave_group: {
        Args: { p_group_id: string };
        Returns: Json;
      };
      get_group_roster: {
        Args: { p_group_id: string };
        Returns: Json;
      };
      process_redemption_request: {
        Args: {
          p_request_id: string;
          p_status: string;
          p_reason?: string | null;
          p_payment_reference?: string | null;
        };
        Returns: Json;
      };
      dispatch_payout: {
        Args: { p_request_id: string; p_bank_code?: string | null };
        Returns: Json;
      };
      resolve_payout_attempt: {
        Args: {
          p_attempt_id: string;
          p_outcome: string;
          p_payment_reference?: string | null;
          p_note: string;
        };
        Returns: Json;
      };
      update_rule_config: {
        Args: {
          p_key: string;
          p_value: Json;
        };
        Returns: Json;
      };
      get_network: {
        Args: Record<PropertyKey, never>;
        Returns: Json;
      };
      get_value_event_detail: {
        Args: {
          p_event_id: string;
        };
        Returns: Json;
      };
      record_skill_vouch: {
        Args: { p_member_id: string; p_skill: string };
        Returns: Json;
      };
    };
    Enums: {
      [_ in never]: never;
    };
    CompositeTypes: {
      [_ in never]: never;
    };
  };
};

/** member_consent row (20261120000000): one immutable row per policy decision. */
export interface MemberConsent {
  id: number;
  member_id: string;
  policy:
    | "terms"
    | "privacy"
    | "reward_rules"
    | "acceptable_use"
    | "age_18"
    | "invitation_notice"
    | "marketing_email";
  version: string;
  accepted: boolean;
  source: "signup" | "invitation";
  recorded_at: string;
}
