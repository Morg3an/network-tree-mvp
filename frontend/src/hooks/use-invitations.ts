import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { z } from "zod";
import { toast } from "sonner";
import { FunctionsHttpError } from "@supabase/supabase-js";
import { ApiClientError, gatewayEnabled, gatewayRequest, seg } from "@/lib/api";
import { supabase } from "@/lib/supabase";
import type { CreateInvitationRpcResult, Invitation } from "@/types/database";

/** Client-side mirror of the email validation enforced by create_invitation. */
export const invitationEmailSchema = z
  .string()
  .trim()
  .toLowerCase()
  .email("Enter a valid email address")
  .max(255, "Email is too long");

/** Runtime contract for the create_invitation RPC result (week-3 flow). */
const createInvitationRpcSchema = z.object({
  invitation_id: z.string().uuid(),
  token: z.string().min(40),
  email: z.string().email(),
  expires_at: z.string(),
});

/**
 * Lists the current member's sent invitations.
 * Row visibility is enforced by the invitation_select_own RLS policy —
 * the database returns only invitations created by the caller.
 */
export function useMyInvitations() {
  return useQuery<Invitation[]>({
    queryKey: ["invitations"],
    queryFn: async () => {
      if (gatewayEnabled()) {
        // GET /v1/invitations: own rows only, token_hash never returned.
        const rows: Invitation[] = [];
        for (let offset = 0; offset < 10_000; offset += 200) {
          const page = await gatewayRequest<{ invitations: Invitation[] }>(
            "/invitations",
            { query: { limit: 200, offset } },
          );
          rows.push(...page.invitations);
          if (page.invitations.length < 200) break;
        }
        return rows;
      }
      const { data, error } = await supabase
        .from("invitation")
        .select("*")
        .order("created_at", { ascending: false });

      if (error) {
        throw new Error(`Failed to load invitations: ${error.message}`);
      }
      return (data ?? []) as unknown as Invitation[];
    },
    staleTime: 1000 * 15,
  });
}

/**
 * Creates an invitation. The raw token is returned exactly once (the
 * database stores only its SHA-256 hash) — the caller must surface it
 * to the inviter immediately; it cannot be retrieved again.
 */
export function useCreateInvitation() {
  const queryClient = useQueryClient();

  return useMutation<CreateInvitationRpcResult, Error, string>({
    mutationFn: async (rawEmail: string) => {
      const email = invitationEmailSchema.parse(rawEmail);

      let data: unknown;
      if (gatewayEnabled()) {
        // send_email false: the inviter chooses copy or e-mail afterwards.
        data = await gatewayRequest("/invitations", {
          method: "POST",
          body: { email, send_email: false },
        });
      } else {
        const result = await supabase.rpc("create_invitation", {
          p_email: email,
        });
        if (result.error) {
          throw new Error(
            result.error.message || "Failed to create the invitation.",
          );
        }
        data = result.data;
      }

      const parsed = createInvitationRpcSchema.safeParse(data);
      if (!parsed.success) {
        throw new Error(
          "Unexpected response while creating the invitation. Contact an administrator.",
        );
      }
      return parsed.data as CreateInvitationRpcResult;
    },
    onSuccess: () => {
      toast.success(
        "Invitation created. Copy the token now — it is shown once.",
      );
      queryClient.invalidateQueries({ queryKey: ["invitations"] });
    },
    onError: (err: Error) => {
      toast.error(err.message || "Could not create the invitation.");
    },
  });
}

/** Runtime contract for the send-invitation-email Edge Function result. */
const sendInvitationEmailSchema = z.object({
  success: z.literal(true),
  invitation_id: z.string().uuid(),
  email: z.string().email(),
  sent_at: z.string(),
});

/** POST /v1/invitations/:id/email → 202 (the worker sends it). */
const queueInvitationEmailSchema = z.object({
  invitation_id: z.string().uuid(),
  email_delivery: z.enum(["queued", "already_queued"]),
});

export interface SendInvitationEmailResult {
  invitation_id: string;
  /** `sent`: the Edge Function delivered it; otherwise the worker will. */
  delivery: "sent" | "queued" | "already_queued";
}

/**
 * Emails an invitation to its bound address via the send-invitation-email
 * Edge Function (Resend). Requires the raw token — proof the inviter holds
 * the one-time link — plus an active member session that owns the invitation.
 */
export function useSendInvitationEmail() {
  return useMutation<
    SendInvitationEmailResult,
    Error,
    { invitationId: string; token: string }
  >({
    mutationFn: async ({ invitationId, token }) => {
      if (gatewayEnabled()) {
        let raw: unknown;
        try {
          raw = await gatewayRequest(
            `/invitations/${seg(invitationId)}/email`,
            {
              method: "POST",
              body: { token },
            },
          );
        } catch (err) {
          if (err instanceof ApiClientError && err.code === "email_disabled") {
            throw new Error(
              "Invitation e-mail is not configured on this server. Copy the link instead.",
            );
          }
          throw err;
        }
        const queued = queueInvitationEmailSchema.safeParse(raw);
        if (!queued.success) {
          throw new Error(
            "Unexpected response from the email service. It may still be queued — verify before resending.",
          );
        }
        return {
          invitation_id: queued.data.invitation_id,
          delivery: queued.data.email_delivery,
        };
      }
      // Mock mode only (Phase 6: the Edge Function is gone; live builds always
      // take the gateway branch above).
      const { data, error } = await supabase.functions.invoke(
        "send-invitation-email",
        {
          body: { invitation_id: invitationId, token },
        },
      );

      if (error) {
        let message = error.message || "Failed to send the invitation email.";
        let status = 0;
        if (error instanceof FunctionsHttpError && error.context) {
          status = error.context.status;
          try {
            const body = (await error.context.json()) as { error?: string };
            if (body?.error) message = body.error;
          } catch {
            // keep the generic message
          }
        }
        if (status === 401) {
          // The session is dead (e.g. wiped by a local `db reset`). Sign out so
          // the app routes to /auth instead of looping on dead-session toasts.
          await supabase.auth.signOut();
          message = "Your session is no longer valid — please sign in again.";
        }
        throw new Error(message);
      }

      const parsed = sendInvitationEmailSchema.safeParse(data);
      if (!parsed.success) {
        throw new Error(
          "Unexpected response from the email service. It may still have been sent — verify before resending.",
        );
      }
      return { invitation_id: parsed.data.invitation_id, delivery: "sent" };
    },
    onError: (err: Error) => {
      toast.error(err.message || "Could not send the invitation email.");
    },
  });
}
