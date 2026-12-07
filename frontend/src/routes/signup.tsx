// Self-service signup with consent. GoTrue creates the account; the
// database trigger create_member_on_email_confirmation turns it into a
// PENDING member only when raw_user_meta_data.signup is a valid consent
// payload (20261120000000), and an administrator activates it.
//
// TODO: e-mail verification after signup (enable_confirmations in
// supabase/config.toml and the hosted Auth settings) for added security.
import { createFileRoute, Link, useNavigate } from "@tanstack/react-router";
import { useState } from "react";
import { Clock, Loader2, Network, UserPlus } from "lucide-react";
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
import {
  ConsentFields,
  RequiredMark,
} from "@/components/consent/ConsentFields";
import {
  consentPayload,
  consentProfileError,
  emptyConsentProfile,
} from "@/lib/policies";
import { PASSWORD_MIN_CHARS, checkNewPassword } from "@/lib/password-check";
import { supabase } from "@/lib/supabase";

export const Route = createFileRoute("/signup")({
  validateSearch: z.object({
    email: z.string().optional().catch(undefined),
  }),
  head: () => ({
    meta: [
      { title: "Create an account — Network Tree" },
      {
        name: "description",
        content:
          "Create a Network Tree account. An administrator reviews every new account.",
      },
      { name: "robots", content: "noindex" },
    ],
  }),
  component: SignupPage,
});

const emailSchema = z.string().trim().email("Enter a valid email").max(255);

function SignupPage() {
  const search = Route.useSearch();
  const navigate = useNavigate();
  const [email, setEmail] = useState(search.email ?? "");
  const [password, setPassword] = useState("");
  const [profile, setProfile] = useState(emptyConsentProfile);
  const [submitting, setSubmitting] = useState(false);
  const [created, setCreated] = useState<string | null>(null);

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    const parsedEmail = emailSchema.safeParse(email);
    if (!parsedEmail.success) {
      toast.error(parsedEmail.error.issues[0]?.message ?? "Invalid email");
      return;
    }
    const consentError = consentProfileError(profile, "signup");
    if (consentError) {
      toast.error(consentError);
      return;
    }
    setSubmitting(true);
    try {
      let verdict;
      try {
        verdict = await checkNewPassword(password);
      } catch (err) {
        toast.error((err as Error).message || "Could not check the password.");
        return;
      }
      if (!verdict.ok) {
        toast.error(verdict.message ?? "Choose a different password.");
        return;
      }
      const signup = consentPayload(profile);
      const { data, error } = await supabase.auth.signUp({
        email: parsedEmail.data,
        password,
        options: {
          emailRedirectTo: `${window.location.origin}/auth`,
          data: { full_name: signup.full_name, signup },
        },
      });
      if (error) {
        toast.error(
          /already registered|already exists/i.test(error.message)
            ? "An account with this e-mail already exists. Sign in instead."
            : error.message,
        );
        return;
      }
      // With e-mail confirmation on, GoTrue hides an existing address by
      // returning a user without identities.
      if (data.user && data.user.identities?.length === 0) {
        toast.error(
          "An account with this e-mail already exists. Sign in instead.",
        );
        return;
      }
      setCreated(parsedEmail.data);
    } finally {
      setSubmitting(false);
    }
  };

  if (created) {
    return (
      <SignupShell>
        <Card>
          <CardHeader>
            <CardTitle className="flex items-center gap-2">
              <Clock className="h-5 w-5 text-amber-500" />
              Account created
            </CardTitle>
            <CardDescription>
              Your account for <strong>{created}</strong> is created and is
              undergoing an administrator review for activation. You can sign in
              now; submitting opportunities and payouts unlock once an
              administrator activates your account.
            </CardDescription>
          </CardHeader>
          <CardFooter className="flex flex-col gap-2 sm:flex-row">
            <Button onClick={() => navigate({ to: "/dashboard" })}>
              Go to my dashboard
            </Button>
            <Button variant="outline" asChild>
              <Link to="/policies">Read the policies</Link>
            </Button>
          </CardFooter>
        </Card>
      </SignupShell>
    );
  }

  return (
    <SignupShell>
      <Card>
        <CardHeader>
          <CardTitle>Create your account</CardTitle>
          <CardDescription>
            Fields marked <span className="text-destructive">*</span> are
            required. An administrator reviews every new account before it is
            activated.
          </CardDescription>
        </CardHeader>
        <form onSubmit={handleSubmit} noValidate>
          <CardContent className="space-y-4">
            <div className="space-y-2">
              <Label htmlFor="signup-email">
                Email
                <RequiredMark />
              </Label>
              <Input
                id="signup-email"
                type="email"
                autoComplete="email"
                required
                value={email}
                onChange={(e) => setEmail(e.target.value)}
                placeholder="you@company.com"
              />
            </div>
            <div className="space-y-2">
              <Label htmlFor="signup-password">
                Password
                <RequiredMark />
              </Label>
              <Input
                id="signup-password"
                type="password"
                autoComplete="new-password"
                required
                minLength={PASSWORD_MIN_CHARS}
                value={password}
                onChange={(e) => setPassword(e.target.value)}
                placeholder={`At least ${PASSWORD_MIN_CHARS} characters`}
              />
              <p className="text-xs text-muted-foreground">
                A long passphrase works best. Common passwords and passwords
                found in known data breaches are refused (checked without
                sending your password).
              </p>
            </div>
            <ConsentFields
              source="signup"
              value={profile}
              onChange={setProfile}
            />
          </CardContent>
          <CardFooter className="flex flex-col gap-2">
            <Button type="submit" className="w-full" disabled={submitting}>
              {submitting ? (
                <Loader2 className="mr-2 h-4 w-4 animate-spin" />
              ) : (
                <UserPlus className="mr-2 h-4 w-4" />
              )}
              Create account
            </Button>
            <p className="text-xs text-muted-foreground">
              Already a member?{" "}
              <Link to="/auth" className="underline underline-offset-2">
                Sign in
              </Link>
            </p>
          </CardFooter>
        </form>
      </Card>
    </SignupShell>
  );
}

function SignupShell({ children }: { children: React.ReactNode }) {
  return (
    <div className="relative flex min-h-screen items-center justify-center bg-background px-4 py-10">
      <div className="absolute right-4 top-4">
        <ThemeToggle />
      </div>
      <div className="w-full max-w-lg space-y-6">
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
