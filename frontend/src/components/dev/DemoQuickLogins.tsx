// frontend/src/components/dev/DemoQuickLogins.tsx
//
// Demo persona quick logins for the mock data engine. Rendered only when
// DEV_TOOLS_ENABLED (dev server or a VITE_USE_MOCK_DATA=true build), so a
// live build contains neither this component nor the mock engine.

import { useState } from "react";
import { Crown, Briefcase, User, ShieldAlert, Sparkles } from "lucide-react";
import { toast } from "sonner";
import { useMockSupabase } from "@/context/MockSupabaseProvider";

export function DemoQuickLogins() {
  const { simulateLogin } = useMockSupabase();
  const [quickLoading, setQuickLoading] = useState<string | null>(null);

  const handleQuickLogin = async (email: string, name: string) => {
    setQuickLoading(email);
    try {
      await simulateLogin(email);
      toast.success(`Welcome, ${name}!`);
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : "Failed to log in";
      toast.error(msg);
    } finally {
      setQuickLoading(null);
    }
  };

  return (
    <div className="mt-6 border-t border-border/80 pt-4">
      <div className="flex items-center justify-between mb-2.5">
        <div className="flex items-center gap-1.5 text-xs font-semibold uppercase tracking-wider text-muted-foreground">
          <Sparkles className="h-3.5 w-3.5 text-primary" />
          <span>Demo Personas (Mock Data Engine)</span>
        </div>
      </div>

      <div className="space-y-2">
        <button
          type="button"
          disabled={quickLoading !== null}
          onClick={() =>
            handleQuickLogin("admin1@networktree.io", "Admin Approver One")
          }
          className="w-full flex items-center justify-between rounded-lg border border-border/70 bg-accent/30 p-2.5 text-left text-xs transition-all hover:bg-accent hover:border-primary/40 focus:outline-none"
        >
          <div className="flex items-center gap-2.5 min-w-0">
            <div className="flex h-7 w-7 items-center justify-center rounded-md bg-amber-500/10 text-amber-500 shrink-0">
              <Crown className="h-4 w-4" />
            </div>
            <div className="truncate">
              <p className="font-semibold text-foreground">
                Admin 1 (Approver One)
              </p>
              <p className="text-[11px] text-muted-foreground truncate">
                admin1@networktree.io
              </p>
            </div>
          </div>
          <span className="shrink-0 font-medium text-xs text-primary tabular-nums">
            9,500 KES
          </span>
        </button>

        <button
          type="button"
          disabled={quickLoading !== null}
          onClick={() =>
            handleQuickLogin("partner@networktree.io", "Partner Merchant")
          }
          className="w-full flex items-center justify-between rounded-lg border border-border/70 bg-accent/30 p-2.5 text-left text-xs transition-all hover:bg-accent hover:border-primary/40 focus:outline-none"
        >
          <div className="flex items-center gap-2.5 min-w-0">
            <div className="flex h-7 w-7 items-center justify-center rounded-md bg-sky-500/10 text-sky-500 shrink-0">
              <Briefcase className="h-4 w-4" />
            </div>
            <div className="truncate">
              <p className="font-semibold text-foreground">
                Partner (Partner Merchant)
              </p>
              <p className="text-[11px] text-muted-foreground truncate">
                partner@networktree.io
              </p>
            </div>
          </div>
          <span className="shrink-0 font-medium text-xs text-primary tabular-nums">
            17,000 KES
          </span>
        </button>

        <button
          type="button"
          disabled={quickLoading !== null}
          onClick={() =>
            handleQuickLogin("member2@networktree.io", "Member Two")
          }
          className="w-full flex items-center justify-between rounded-lg border border-border/70 bg-accent/30 p-2.5 text-left text-xs transition-all hover:bg-accent hover:border-primary/40 focus:outline-none"
        >
          <div className="flex items-center gap-2.5 min-w-0">
            <div className="flex h-7 w-7 items-center justify-center rounded-md bg-emerald-500/10 text-emerald-500 shrink-0">
              <User className="h-4 w-4" />
            </div>
            <div className="truncate">
              <p className="font-semibold text-foreground">
                Member Two (Key Member)
              </p>
              <p className="text-[11px] text-muted-foreground truncate">
                member2@networktree.io
              </p>
            </div>
          </div>
          <span className="shrink-0 font-medium text-xs text-primary tabular-nums">
            10,500 KES
          </span>
        </button>

        <button
          type="button"
          disabled={quickLoading !== null}
          onClick={() =>
            handleQuickLogin("admin2@networktree.io", "Admin Approver Two")
          }
          className="w-full flex items-center justify-between rounded-lg border border-border/50 bg-accent/15 p-2 text-left text-xs transition-all hover:bg-accent focus:outline-none"
        >
          <div className="flex items-center gap-2 min-w-0">
            <div className="flex h-6 w-6 items-center justify-center rounded bg-violet-500/10 text-violet-500 shrink-0">
              <ShieldAlert className="h-3.5 w-3.5" />
            </div>
            <div className="truncate">
              <p className="font-medium text-foreground">
                Admin 2 (Co-signer for P3)
              </p>
              <p className="text-[10px] text-muted-foreground truncate">
                admin2@networktree.io
              </p>
            </div>
          </div>
          <span className="shrink-0 font-medium text-xs text-muted-foreground tabular-nums">
            11,000 KES
          </span>
        </button>
      </div>
    </div>
  );
}
