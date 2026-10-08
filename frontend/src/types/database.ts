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
  created_at: string;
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
        };
        Insert: {
          amount: number;
          created_at?: string;
          id?: string;
          level: number;
          recipient_id: string;
          value_event_id: string;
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
    };
    Views: {
      [_ in never]: never;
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
      redeem_invitation: {
        Args: {
          p_token: string;
          p_password: string;
        };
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
