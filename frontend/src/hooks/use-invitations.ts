import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { z } from "zod";
import { toast } from "sonner";
import { FunctionsHttpError } from "@supabase/supabase-js";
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

      const { data, error } = await supabase.rpc("create_invitation", {
        p_email: email,
      });

      if (error) {
        throw new Error(error.message || "Failed to create the invitation.");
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

export type SendInvitationEmailResult = z.infer<
  typeof sendInvitationEmailSchema
>;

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
      const { data, error } = await supabase.functions.invoke(
        "send-invitation-email",
        {
          body: { invitation_id: invitationId, token },
        },
      );

      if (error) {
        let message = error.message || "Failed to send the invitation email.";
        if (error instanceof FunctionsHttpError && error.context) {
          try {
            const body = (await error.context.json()) as { error?: string };
            if (body?.error) message = body.error;
          } catch {
            // keep the generic message
          }
        }
        throw new Error(message);
      }

      const parsed = sendInvitationEmailSchema.safeParse(data);
      if (!parsed.success) {
        throw new Error(
          "Unexpected response from the email service. It may still have been sent — verify before resending.",
        );
      }
      return parsed.data;
    },
    onSuccess: (result) => {
      toast.success(`Invitation emailed to ${result.email}.`);
    },
    onError: (err: Error) => {
      toast.error(err.message || "Could not send the invitation email.");
    },
  });
}
