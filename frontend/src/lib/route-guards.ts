// frontend/src/lib/route-guards.ts
import { redirect } from "@tanstack/react-router";
import { gatewayEnabled, gatewayRequest } from "@/lib/api";
import { supabase } from "@/lib/supabase";

/**
 * Route-level auth guard for `beforeLoad` (audit P1 item 10).
 *
 * - Server (SSR): a no-op — the server holds no browser session; AppShell
 *   still performs its post-mount check.
 * - Client: blocks rendering of the protected route by redirecting to /auth
 *   before it renders when no Supabase session exists. This removes the
 *   render-then-redirect flash of the per-page effect, and stores the
 *   intended path so auth.tsx can return the user after sign-in.
 */
export async function requireAuth(): Promise<void> {
  if (typeof window === "undefined") return;

  const { data } = await supabase.auth.getSession();
  if (!data.session) {
    const href = `${window.location.pathname}${window.location.search}`;
    try {
      sessionStorage.setItem("redirectAfterAuth", href);
    } catch {
      // Storage may be unavailable (private mode) — redirect regardless.
    }
    throw redirect({ to: "/auth", replace: true });
  }
}

/**
 * Admin-only guard: requires a session, an active member record, and the
 * admin role (via the is_admin() SECURITY DEFINER RPC). Non-admins land on
 * the dashboard — never expose admin panel existence to unauthorized users.
 */
/** GET /v1/me, or null when it fails (the guard then redirects). */
async function gatewayMe(): Promise<{
  member: { status?: string } | null;
  is_admin: boolean;
} | null> {
  try {
    return await gatewayRequest("/me");
  } catch {
    return null;
  }
}

export async function requireAdmin(): Promise<void> {
  if (typeof window === "undefined") return;

  await requireAuth();

  if (gatewayEnabled()) {
    const me = await gatewayMe();
    if (me?.is_admin !== true) {
      throw redirect({ to: "/dashboard", replace: true });
    }
    return;
  }

  const { data, error } = await supabase.rpc("is_admin");
  if (error || !data) {
    throw redirect({ to: "/dashboard", replace: true });
  }
}

/**
 * Guard for the dual sign-off page: requires a session AND an active member
 * record. Suspended/revoked/pending members are sent to /settings where their
 * account status is surfaced instead of the approval UI.
 */
export async function verifyUserForConfirm(): Promise<void> {
  await requireAuth();

  if (typeof window === "undefined") return;

  const { data } = await supabase.auth.getSession();
  const userId = data.session?.user.id;
  if (!userId) return; // requireAuth already redirected

  if (gatewayEnabled()) {
    const me = await gatewayMe();
    if (me?.member?.status !== "active") {
      throw redirect({ to: "/settings", replace: true });
    }
    return;
  }

  const { data: member } = await supabase
    .from("member")
    .select("status")
    .eq("auth_id", userId)
    .maybeSingle();

  if (!member || member.status !== "active") {
    throw redirect({ to: "/settings", replace: true });
  }
}
