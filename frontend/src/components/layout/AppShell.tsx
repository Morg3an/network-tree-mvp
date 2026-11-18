import { Link, useNavigate, useRouterState } from "@tanstack/react-router";
import {
  LayoutDashboard,
  Coins,
  UserPlus,
  Settings,
  LogOut,
  Network,
  Gift,
  GitBranch,
  Send,
  Share2,
  Globe,
} from "lucide-react";
import { useEffect, type ReactNode } from "react";
import { Users } from "lucide-react";
import {
  Sidebar,
  SidebarContent,
  SidebarFooter,
  SidebarGroup,
  SidebarGroupContent,
  SidebarHeader,
  SidebarMenu,
  SidebarMenuButton,
  SidebarMenuItem,
  SidebarProvider,
  SidebarTrigger,
} from "@/components/ui/sidebar";
import { Skeleton } from "@/components/ui/skeleton";
import { ThemeToggle } from "./ThemeToggle";
import { useAuth } from "@/hooks/use-auth";
import { useCurrentMember, useIsAdmin } from "@/hooks/use-member";
import { supabase } from "@/lib/supabase";

import { PersonaSwitcher } from "@/components/dev/PersonaSwitcher";
import { DEV_TOOLS_ENABLED } from "@/lib/dev-tools";
import { DevOnlyWebhookEmitter } from "@/components/dev/WebhookEmitter";

/**
 * Role-Based Navigation (Phase 2 & UI revamp):
 *  - Admins see: Dashboard, Global Network, Settings, Value Events.
 *  - Partners see: My Dashboard, My Network, Propose Event, Rewards.
 *  - Secondary administrative tools (Members, Invitations) are grouped cleanly.
 */
const baseItems = [
  { title: "My Dashboard", url: "/dashboard", icon: LayoutDashboard },
  { title: "My Network", url: "/my-network", icon: GitBranch },
  { title: "Network Graph", url: "/network-graph", icon: Share2 },
  { title: "Propose Event", url: "/propose-event", icon: Send },
  { title: "Rewards", url: "/rewards", icon: Gift },
  { title: "Groups", url: "/groups", icon: Users },
] as const;

const adminItems = [
  { title: "Dashboard", url: "/dashboard", icon: LayoutDashboard },
  { title: "Global Network", url: "/global-network", icon: Globe },
  { title: "Settings", url: "/settings", icon: Settings },
  { title: "Value Events", url: "/value-events", icon: Coins },
  { title: "Groups", url: "/groups", icon: Users },
] as const;

// Secondary group rendered for non-admin users (mirrors the admin "Admin
// Tools" group): shared utilities every member can reach.
const secondaryItems = [
  { title: "Network Graph", url: "/network-graph", icon: Share2 },
  { title: "Value Events", url: "/value-events", icon: Coins },
  { title: "Invitations", url: "/invitations", icon: UserPlus },
  { title: "Settings", url: "/settings", icon: Settings },
] as const;

const adminSecondaryItems = [
  { title: "Network Graph", url: "/network-graph", icon: Share2 },
  { title: "Members", url: "/members", icon: Users },
  { title: "Invitations", url: "/invitations", icon: UserPlus },
  { title: "Rewards Ledger", url: "/rewards", icon: Gift },
] as const;

export function AppShell({
  title,
  children,
}: {
  title: string;
  children: ReactNode;
}) {
  const { user, loading } = useAuth();
  const { data: member } = useCurrentMember();
  // Admin nav comes from the is_admin() RPC — member.metadata role keys
  // are dead data since S1 (PLAN.md §5).
  const { data: isAdmin } = useIsAdmin();
  const items = isAdmin ? adminItems : baseItems;
  const navigate = useNavigate();
  const path = useRouterState({ select: (s) => s.location.pathname });
  const href = useRouterState({ select: (s) => s.location.href });

  useEffect(() => {
    if (!loading && !user) {
      sessionStorage.setItem("redirectAfterAuth", href);
      navigate({ to: "/auth", replace: true });
    }
  }, [loading, user, navigate, href]);

  const signOut = async () => {
    await supabase.auth.signOut();
    navigate({ to: "/auth", replace: true });
  };

  return (
    <SidebarProvider>
      <div className="flex min-h-screen w-full bg-background">
        <Sidebar collapsible="icon">
          <SidebarHeader>
            <Link
              to="/dashboard"
              className="flex items-center gap-2 px-2 py-1.5 font-semibold tracking-tight"
            >
              <Network className="h-5 w-5 text-primary" />
              <span className="group-data-[collapsible=icon]:hidden">
                Network Tree
              </span>
            </Link>
          </SidebarHeader>
          <SidebarContent>
            <SidebarGroup>
              <SidebarGroupContent>
                <SidebarMenu>
                  {items.map((i) => (
                    <SidebarMenuItem key={i.url}>
                      <SidebarMenuButton
                        asChild
                        isActive={path === i.url}
                        tooltip={i.title}
                      >
                        <Link to={i.url}>
                          <i.icon className="h-4 w-4" />
                          <span>{i.title}</span>
                        </Link>
                      </SidebarMenuButton>
                    </SidebarMenuItem>
                  ))}
                </SidebarMenu>
              </SidebarGroupContent>
            </SidebarGroup>

            <SidebarGroup className="pt-2">
              <div className="px-3 pb-1 text-[10px] font-semibold uppercase tracking-wider text-muted-foreground/70 group-data-[collapsible=icon]:hidden">
                {isAdmin ? "Admin Tools" : "Member Tools"}
              </div>
              <SidebarGroupContent>
                <SidebarMenu>
                  {(isAdmin ? adminSecondaryItems : secondaryItems).map((i) => (
                    <SidebarMenuItem key={i.url}>
                      <SidebarMenuButton
                        asChild
                        isActive={path === i.url}
                        tooltip={i.title}
                      >
                        <Link to={i.url}>
                          <i.icon className="h-4 w-4" />
                          <span>{i.title}</span>
                        </Link>
                      </SidebarMenuButton>
                    </SidebarMenuItem>
                  ))}
                </SidebarMenu>
              </SidebarGroupContent>
            </SidebarGroup>
          </SidebarContent>
          <SidebarFooter>
            <SidebarMenu>
              <SidebarMenuItem>
                <SidebarMenuButton onClick={signOut} tooltip="Sign out">
                  <LogOut className="h-4 w-4" />
                  <span>Sign out</span>
                </SidebarMenuButton>
              </SidebarMenuItem>
            </SidebarMenu>
          </SidebarFooter>
        </Sidebar>
        <div className="flex min-w-0 flex-1 flex-col">
          <header className="flex h-14 items-center gap-3 border-b px-4">
            <SidebarTrigger />
            <span className="text-sm text-muted-foreground">{title}</span>
            <div className="ml-auto flex items-center gap-2">
              {DEV_TOOLS_ENABLED && <PersonaSwitcher />}
              <span className="hidden truncate text-xs text-muted-foreground sm:inline">
                {user?.email}
              </span>
              <ThemeToggle />
            </div>
          </header>
          <main className="flex-1 p-4 md:p-8">
            {loading || !user ? (
              <div className="space-y-4">
                <Skeleton className="h-8 w-48" />
                <Skeleton className="h-40 w-full max-w-2xl" />
              </div>
            ) : (
              children
            )}
          </main>
          <DevOnlyWebhookEmitter />
        </div>
      </div>
    </SidebarProvider>
  );
}
