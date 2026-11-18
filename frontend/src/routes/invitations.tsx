import { createFileRoute } from "@tanstack/react-router";
import { useState } from "react";
import { CheckCircle2, Copy, Loader2, Mail, UserPlus } from "lucide-react";
import { toast } from "sonner";
import { requireAuth } from "@/lib/route-guards";
import { AppShell } from "@/components/layout/AppShell";
import { Button } from "@/components/ui/button";
import {
  Card,
  CardContent,
  CardDescription,
  CardFooter,
  CardHeader,
  CardTitle,
} from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Badge } from "@/components/ui/badge";
import { Skeleton } from "@/components/ui/skeleton";
import {
  useCreateInvitation,
  useMyInvitations,
  useSendInvitationEmail,
  invitationEmailSchema,
} from "@/hooks/use-invitations";
import type { Invitation } from "@/types/database";

export const Route = createFileRoute("/invitations")({
  beforeLoad: () => requireAuth(),
  head: () => ({
    meta: [
      { title: "Invitations — Network Tree" },
      {
        name: "description",
        content: "Invite new members to join your Network Tree.",
      },
      { property: "og:title", content: "Invitations — Network Tree" },
      {
        property: "og:description",
        content: "Invite new members to join your Network Tree.",
      },
    ],
  }),
  component: () => (
    <AppShell title="Invitations">
      <Invites />
    </AppShell>
  ),
});

function Invites() {
  const [email, setEmail] = useState("");
  const [error, setError] = useState<string | null>(null);
  const { data: invitations, isLoading } = useMyInvitations();
  const createInvitation = useCreateInvitation();

  const handleCreate = (e: React.FormEvent) => {
    e.preventDefault();
    setError(null);
    const parsed = invitationEmailSchema.safeParse(email);
    if (!parsed.success) {
      setError(parsed.error.issues[0]?.message ?? "Invalid email");
      return;
    }
    createInvitation.mutate(parsed.data, {
      onSuccess: () => setEmail(""),
    });
  };

  return (
    <div className="max-w-xl space-y-4">
      <h1 className="text-2xl font-semibold tracking-tight">Invitations</h1>

      <Card>
        <CardHeader>
          <CardTitle className="text-base">Invite a new member</CardTitle>
          <CardDescription>
            Generates a single-use token bound to this email, valid for 72
            hours. The join link is shown once — copy it immediately.
          </CardDescription>
        </CardHeader>
        <form onSubmit={handleCreate}>
          <CardContent className="flex gap-2">
            <Input
              type="email"
              required
              placeholder="candidate@company.com"
              aria-label="Invitee email"
              value={email}
              onChange={(e) => setEmail(e.target.value)}
            />
            <Button type="submit" disabled={createInvitation.isPending}>
              {createInvitation.isPending ? (
                <Loader2 className="h-4 w-4 animate-spin" />
              ) : (
                <UserPlus className="h-4 w-4" />
              )}
              Invite
            </Button>
          </CardContent>
        </form>
        {error && (
          <CardFooter>
            <p className="text-sm text-destructive">{error}</p>
          </CardFooter>
        )}
      </Card>

      {createInvitation.data && (
        <CreatedTokenCard
          invitationId={createInvitation.data.invitation_id}
          token={createInvitation.data.token}
          email={createInvitation.data.email}
          expiresAt={createInvitation.data.expires_at}
          onDismiss={() => createInvitation.reset()}
        />
      )}

      <Card>
        <CardHeader>
          <CardTitle className="text-base">Your invitations</CardTitle>
          <CardDescription>
            Tokens are stored hashed — they can only be redeemed from the
            one-time link you shared.
          </CardDescription>
        </CardHeader>
        <CardContent className="space-y-2">
          {isLoading ? (
            <Skeleton className="h-16 w-full" />
          ) : !invitations || invitations.length === 0 ? (
            <p className="text-sm text-muted-foreground">No invitations yet.</p>
          ) : (
            invitations.map((inv) => (
              <InvitationRow key={inv.id} invitation={inv} />
            ))
          )}
        </CardContent>
      </Card>
    </div>
  );
}

function CreatedTokenCard({
  invitationId,
  token,
  email,
  expiresAt,
  onDismiss,
}: {
  invitationId: string;
  token: string;
  email: string;
  expiresAt: string;
  onDismiss: () => void;
}) {
  const sendEmail = useSendInvitationEmail();

  const joinUrl =
    typeof window !== "undefined"
      ? `${window.location.origin}/join?token=${encodeURIComponent(token)}`
      : "";
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(joinUrl);
      onDismiss();
      toast.success(
        "Join link copied to your clipboard — it will not be shown again.",
      );
    } catch {
      toast.error("Couldn't copy the link. Copy it from the field instead.");
    }
  };
  const send = () => {
    sendEmail.mutate(
      { invitationId, token },
      {
        onSuccess: (result) => {
          // The backend holds the link now; the raw token no longer needs
          // to sit visible in the UI.
          onDismiss();
          toast.success(
            result.delivery === "sent"
              ? `Invitation email sent to ${email} — it will not be shown again.`
              : `Invitation email to ${email} is queued — the link will not be shown again.`,
          );
        },
      },
    );
  };
  return (
    <Card className="border-emerald-500/40">
      <CardHeader>
        <CardTitle className="flex items-center gap-2 text-base">
          <CheckCircle2 className="h-4 w-4 text-emerald-500" />
          Invitation created for {email}
        </CardTitle>
        <CardDescription>
          Expires {new Date(expiresAt).toLocaleString()}. This link is shown
          once and cannot be recovered.
        </CardDescription>
      </CardHeader>
      <CardContent className="flex flex-wrap gap-2">
        <Input readOnly value={joinUrl} aria-label="One-time join link" />
        <Button onClick={copy} variant="outline" aria-label="Copy join link">
          <Copy className="h-4 w-4" />
        </Button>
        <Button
          onClick={send}
          variant="secondary"
          disabled={sendEmail.isPending}
          aria-label="Email the invitation"
        >
          {sendEmail.isPending ? (
            <Loader2 className="h-4 w-4 animate-spin" />
          ) : (
            <Mail className="h-4 w-4" />
          )}
          Send email
        </Button>
      </CardContent>
    </Card>
  );
}

function InvitationRow({ invitation }: { invitation: Invitation }) {
  const variant =
    invitation.status === "redeemed"
      ? "default"
      : invitation.status === "pending"
        ? "secondary"
        : "outline";
  const className =
    invitation.status === "redeemed"
      ? "bg-emerald-500/10 text-emerald-500 border-emerald-500/20"
      : invitation.status === "pending"
        ? "bg-amber-500/10 text-amber-500 border-amber-500/20"
        : "";

  const expired =
    invitation.status === "pending" &&
    new Date(invitation.expires_at).getTime() < Date.now();

  return (
    <div className="flex items-center justify-between gap-3 rounded-md border px-3 py-2 text-sm">
      <div className="min-w-0">
        <p className="truncate font-medium">{invitation.email}</p>
        <p className="text-xs text-muted-foreground">
          created {new Date(invitation.created_at).toLocaleDateString()}
          {expired ? " · expired" : ""}
        </p>
      </div>
      <Badge variant={variant} className={className}>
        {expired ? "expired" : invitation.status}
      </Badge>
    </div>
  );
}
