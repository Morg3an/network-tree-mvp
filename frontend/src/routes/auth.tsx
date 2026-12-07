// frontend/src/routes/auth.tsx

import { createFileRoute, Link, useNavigate } from "@tanstack/react-router";
import { useEffect, useState } from "react";
import { Mail, Network, Loader2, CheckCircle2, KeyRound } from "lucide-react";
import { z } from "zod";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from "@/components/ui/card";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { ThemeToggle } from "@/components/layout/ThemeToggle";
import { supabase } from "@/lib/supabase";
import { useAuth } from "@/hooks/use-auth";
import { DEV_TOOLS_ENABLED } from "@/lib/dev-tools";
import { DemoQuickLogins } from "@/components/dev/DemoQuickLogins";

export const Route = createFileRoute("/auth")({
  head: () => ({
    meta: [
      { title: "Sign in — Network Tree" },
      {
        name: "description",
        content:
          "Sign in or join Network Tree with a secure email magic link or password.",
      },
      { property: "og:title", content: "Sign in — Network Tree" },
      {
        property: "og:description",
        content:
          "Sign in or join Network Tree with a secure email magic link or password.",
      },
    ],
  }),
  component: AuthPage,
});

const emailSchema = z.string().trim().email("Enter a valid email").max(255);
const passwordSchema = z
  .string()
  .min(6, "Password must be at least 6 characters");

function AuthPage() {
  const { user, loading } = useAuth();
  const navigate = useNavigate();

  // Magic Link state
  const [magicEmail, setMagicEmail] = useState("");
  const [magicSending, setMagicSending] = useState(false);
  const [magicSent, setMagicSent] = useState(false);

  // Password state
  const [passwordEmail, setPasswordEmail] = useState("");
  const [password, setPassword] = useState("");
  const [passwordSubmitting, setPasswordSubmitting] = useState(false);

  useEffect(() => {
    if (!loading && user) {
      const redirectUrl = sessionStorage.getItem("redirectAfterAuth");
      sessionStorage.removeItem("redirectAfterAuth");
      if (
        redirectUrl &&
        redirectUrl.startsWith("/") &&
        !redirectUrl.startsWith("//") &&
        !redirectUrl.startsWith("/auth")
      ) {
        navigate({ href: redirectUrl, replace: true });
      } else {
        navigate({ to: "/dashboard", replace: true });
      }
    }
  }, [user, loading, navigate]);

  const handleMagicLinkSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    const parsed = emailSchema.safeParse(magicEmail);
    if (!parsed.success) {
      toast.error(parsed.error.issues[0]?.message ?? "Invalid email");
      return;
    }

    setMagicSending(true);
    // shouldCreateUser: false → GoTrue sends a link only to an existing
    // account; an unknown address goes through /signup with consent.
    const { error } = await supabase.auth.signInWithOtp({
      email: parsed.data,
      options: {
        emailRedirectTo: `${window.location.origin}/auth`,
        shouldCreateUser: false,
      },
    });
    setMagicSending(false);

    if (error) {
      if (
        (error as { code?: string }).code === "otp_disabled" ||
        /signups not allowed|user not found/i.test(error.message)
      ) {
        toast.info("No account uses this e-mail yet. Create one to continue.");
        navigate({ to: "/signup", search: { email: parsed.data } });
        return;
      }
      toast.error(error.message);
      return;
    }

    setMagicSent(true);
    toast.success("Magic link sent — check your inbox.");
  };

  const handlePasswordSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    const emailResult = emailSchema.safeParse(passwordEmail);
    if (!emailResult.success) {
      toast.error(emailResult.error.issues[0]?.message ?? "Invalid email");
      return;
    }

    const passResult = passwordSchema.safeParse(password);
    if (!passResult.success) {
      toast.error(passResult.error.issues[0]?.message ?? "Invalid password");
      return;
    }

    setPasswordSubmitting(true);
    const { error } = await supabase.auth.signInWithPassword({
      email: emailResult.data,
      password: passResult.data,
    });
    setPasswordSubmitting(false);

    if (error) {
      toast.error(
        error.message || "Failed to sign in. Verify your credentials.",
      );
      return;
    }

    toast.success("Signed in successfully.");
  };

  return (
    <main className="relative flex min-h-screen items-center justify-center bg-background px-4 py-8">
      <div className="absolute right-4 top-4">
        <ThemeToggle />
      </div>

      <Card className="w-full max-w-sm">
        <CardHeader className="text-center pb-4">
          <div className="mx-auto mb-2 flex h-12 w-12 items-center justify-center rounded-xl bg-primary/10 text-primary">
            <Network className="h-6 w-6" />
          </div>
          <CardTitle>
            <h1 className="text-xl font-semibold">Welcome to Network Tree</h1>
          </CardTitle>
          <CardDescription>
            Access your standing score and ledger approvals.
          </CardDescription>
        </CardHeader>

        <CardContent>
          {loading || user ? (
            <div className="flex flex-col items-center justify-center py-8">
              <Loader2 className="h-6 w-6 animate-spin text-primary" />
              <p className="mt-2 text-xs text-muted-foreground">
                Redirecting...
              </p>
            </div>
          ) : (
            <>
              <Tabs defaultValue="password" className="w-full">
                <TabsList className="grid w-full grid-cols-2 mb-4">
                  <TabsTrigger value="password">Password</TabsTrigger>
                  <TabsTrigger value="magic">Magic Link</TabsTrigger>
                </TabsList>

                {/* Password Login Tab (Testing & Admins) */}
                <TabsContent value="password">
                  <form onSubmit={handlePasswordSubmit} className="space-y-4">
                    <div className="space-y-2">
                      <Label htmlFor="password-email">Email</Label>
                      <Input
                        id="password-email"
                        type="email"
                        autoComplete="email"
                        placeholder="you@company.com"
                        value={passwordEmail}
                        onChange={(e) => setPasswordEmail(e.target.value)}
                        required
                      />
                    </div>
                    <div className="space-y-2">
                      <Label htmlFor="password-input">Password</Label>
                      <Input
                        id="password-input"
                        type="password"
                        autoComplete="current-password"
                        placeholder="••••••••"
                        value={password}
                        onChange={(e) => setPassword(e.target.value)}
                        required
                      />
                    </div>
                    <Button
                      type="submit"
                      className="w-full"
                      disabled={passwordSubmitting}
                    >
                      {passwordSubmitting ? (
                        <Loader2 className="h-4 w-4 animate-spin mr-2" />
                      ) : (
                        <KeyRound className="h-4 w-4 mr-2" />
                      )}
                      Sign in with Password
                    </Button>
                  </form>
                </TabsContent>

                {/* Magic Link Tab */}
                <TabsContent value="magic">
                  {magicSent ? (
                    <div className="space-y-3 text-center py-2">
                      <CheckCircle2 className="mx-auto h-10 w-10 text-emerald-500" />
                      <p className="text-sm">
                        We sent a sign-in link to <strong>{magicEmail}</strong>.
                      </p>
                      <Button
                        variant="ghost"
                        size="sm"
                        onClick={() => setMagicSent(false)}
                      >
                        Use a different email
                      </Button>
                    </div>
                  ) : (
                    <form
                      onSubmit={handleMagicLinkSubmit}
                      className="space-y-4"
                    >
                      <div className="space-y-2">
                        <Label htmlFor="magic-email">Email</Label>
                        <Input
                          id="magic-email"
                          type="email"
                          autoComplete="email"
                          placeholder="you@company.com"
                          value={magicEmail}
                          onChange={(e) => setMagicEmail(e.target.value)}
                          required
                        />
                      </div>
                      <Button
                        type="submit"
                        className="w-full"
                        disabled={magicSending}
                      >
                        {magicSending ? (
                          <Loader2 className="h-4 w-4 animate-spin mr-2" />
                        ) : (
                          <Mail className="h-4 w-4 mr-2" />
                        )}
                        Send magic link
                      </Button>
                    </form>
                  )}
                </TabsContent>
              </Tabs>

              <p className="mt-4 text-center text-sm text-muted-foreground">
                New to Network Tree?{" "}
                <Link
                  to="/signup"
                  className="font-medium text-primary underline underline-offset-2"
                >
                  Create an account
                </Link>
                {" · "}
                <Link to="/policies" className="underline underline-offset-2">
                  Policies
                </Link>
              </p>

              {DEV_TOOLS_ENABLED && <DemoQuickLogins />}
            </>
          )}
        </CardContent>
      </Card>
    </main>
  );
}
