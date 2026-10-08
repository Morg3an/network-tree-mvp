// frontend/src/routes/join.tsx
import { createFileRoute, Link, useNavigate } from "@tanstack/react-router";
import { useState } from "react";
import { CheckCircle2, Loader2, Network } from "lucide-react";
import { z } from "zod";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import {
  Card,
  CardContent,
  CardDescription,
  CardFooter,
  CardHeader,
  CardTitle,
} from "@/components/ui/card";
import { ThemeToggle } from "@/components/layout/ThemeToggle";
import { supabase } from "@/lib/supabase";
import { useAuth } from "@/hooks/use-auth";

export const Route = createFileRoute("/join")({
  validateSearch: z.object({
    token: z.string().optional().catch(undefined),
  }),
  head: () => ({
    meta: [
      { title: "Join — Network Tree" },
      {
        name: "description",
        content: "Redeem your invitation and join the Network Tree.",
      },
      { name: "robots", content: "noindex" },
    ],
  }),
  component: JoinPage,
});

const redeemResultSchema = z.object({
  success: z.literal(true),
  member_id: z.string().uuid(),
});

function JoinPage() {
  const { token } = Route.useSearch();
  const { user, loading } = useAuth();
  const navigate = useNavigate();

  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const [joined, setJoined] = useState(false);

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!token) {
      toast.error("No invitation token in the link.");
      return;
    }
    setSubmitting(true);
    try {
      const { data, error } = await supabase.rpc("redeem_invitation", {
        p_token: token.trim(),
        p_password: password,
      });

      if (error) {
        toast.error(error.message || "This invitation could not be redeemed.");
        return;
      }

      const parsed = redeemResultSchema.safeParse(data);
      if (!parsed.success) {
        toast.error("Unexpected server response. Contact your inviter.");
        return;
      }

      toast.success("Welcome to the network! You can now sign in.");
      setJoined(true);
    } finally {
      setSubmitting(false);
    }
  };

  if (!token) {
    return (
      <JoinShell>
        <Card>
          <CardHeader>
            <CardTitle>Missing invitation token</CardTitle>
            <CardDescription>
              This page needs a valid invitation link. Ask your inviter to share
              their invitation token with you.
            </CardDescription>
          </CardHeader>
          <CardFooter>
            <Button asChild variant="outline">
              <Link to="/auth">Go to sign in</Link>
            </Button>
          </CardFooter>
        </Card>
      </JoinShell>
    );
  }

  if (joined) {
    return (
      <JoinShell>
        <Card>
          <CardHeader>
            <CardTitle className="flex items-center gap-2">
              <CheckCircle2 className="h-5 w-5 text-emerald-500" />
              You have joined the network
            </CardTitle>
            <CardDescription>
              Your account is ready. Sign in with the email and password you
              just set.
            </CardDescription>
          </CardHeader>
          <CardFooter>
            <Button onClick={() => navigate({ to: "/auth" })}>
              Continue to sign in
            </Button>
          </CardFooter>
        </Card>
      </JoinShell>
    );
  }

  return (
    <JoinShell>
      <Card>
        <CardHeader>
          <CardTitle>Join the network</CardTitle>
          <CardDescription>
            Your invitation is valid. Confirm your email and choose a password
            to claim it.
          </CardDescription>
        </CardHeader>
        <form onSubmit={handleSubmit}>
          <CardContent className="space-y-4">
            <div className="space-y-2">
              <Label htmlFor="join-email">Email</Label>
              <Input
                id="join-email"
                type="email"
                autoComplete="email"
                required
                value={email}
                onChange={(e) => setEmail(e.target.value)}
                placeholder="you@company.com"
              />
            </div>
            <div className="space-y-2">
              <Label htmlFor="join-password">Password</Label>
              <Input
                id="join-password"
                type="password"
                autoComplete="new-password"
                required
                minLength={8}
                value={password}
                onChange={(e) => setPassword(e.target.value)}
                placeholder="At least 8 characters"
              />
            </div>
          </CardContent>
          <CardFooter className="flex flex-col gap-2">
            <Button type="submit" className="w-full" disabled={submitting}>
              {submitting && <Loader2 className="mr-2 h-4 w-4 animate-spin" />}
              Create my account
            </Button>
            {loading ? null : user ? (
              <p className="text-xs text-muted-foreground">
                You are signed in as {user.email}. Redeeming will link this
                invitation to your account.
              </p>
            ) : null}
          </CardFooter>
        </form>
      </Card>
    </JoinShell>
  );
}

function JoinShell({ children }: { children: React.ReactNode }) {
  return (
    <div className="relative flex min-h-screen items-center justify-center bg-background px-4">
      <div className="absolute right-4 top-4">
        <ThemeToggle />
      </div>
      <div className="w-full max-w-md space-y-6">
        <div className="flex items-center justify-center gap-2 text-foreground">
          <Network className="h-6 w-6 text-primary" />
          <span className="text-lg font-semibold tracking-tight">
            Network Tree
          </span>
        </div>
        {children}
      </div>
    </div>
  );
}
