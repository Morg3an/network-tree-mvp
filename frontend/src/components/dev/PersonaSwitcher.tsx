// frontend/src/components/dev/PersonaSwitcher.tsx
//
// Dev Persona Switcher: Interactive toolbar and modal allowing one-click
// persona switching between Admin 1, Admin 2, Partner, and Member Two,
// inspecting standing scores, toggling between Mock Engine and Live Supabase,
// and resetting the ledger fixtures to supabase/fixtures/rewards_demo.sql state.

import { useState } from "react";
import { useQueryClient } from "@tanstack/react-query";
import {
  Crown,
  Briefcase,
  User,
  ShieldAlert,
  Database,
  RotateCcw,
  Sparkles,
  ChevronDown,
  Check,
  CheckCircle2,
  ExternalLink,
} from "lucide-react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
  DialogTrigger,
} from "@/components/ui/dialog";
import { useMockSupabase } from "@/context/MockSupabaseProvider";
import { useAuth } from "@/hooks/use-auth";
import { useActiveRules } from "@/hooks/use-member";

interface PersonaMeta {
  email: string;
  name: string;
  role: "admin" | "partner" | "member";
  icon: typeof Crown;
  score: number;
  description: string;
  tag: string;
}

const PERSONAS: PersonaMeta[] = [
  {
    email: "admin1@networktree.io",
    name: "Admin Approver One",
    role: "admin",
    icon: Crown,
    score: 9500,
    description:
      "Primary admin. Dual signed off M1, M2, P1, P2; initial signer on pending P3.",
    tag: "Admin Approver 1",
  },
  {
    email: "admin2@networktree.io",
    name: "Admin Approver Two",
    role: "admin",
    icon: ShieldAlert,
    score: 11000,
    description:
      "Secondary admin. Co-signed M1, M2, P1, P2; eligible to co-sign and confirm P3.",
    tag: "Admin Co-signer",
  },
  {
    email: "partner@networktree.io",
    name: "Partner Merchant",
    role: "partner",
    icon: Briefcase,
    score: 17000,
    description:
      "Deal partner. Beneficiary of P1 (L1 14,000) & P2 (L2 3,000); awaiting P3 (L1 10,500).",
    tag: "Partner Merchant",
  },
  {
    email: "member2@networktree.io",
    name: "Member Two",
    role: "member",
    icon: User,
    score: 10500,
    description:
      "Key member. Direct backer of New Member; recipient of M1 (L1 3,500) & M2 (L1 7,000).",
    tag: "Key Member",
  },
];

export function PersonaSwitcher() {
  const { isMockMode, toggleMockMode, simulateLogin, resetMockState } =
    useMockSupabase();
  const { user } = useAuth();
  const { data: rules } = useActiveRules();
  const currencyDefault = (rules?.["currency_default"] as string) ?? "KES";
  const queryClient = useQueryClient();
  const [open, setOpen] = useState(false);
  const [loadingEmail, setLoadingEmail] = useState<string | null>(null);

  const currentEmail = user?.email?.toLowerCase();
  const currentPersona = PERSONAS.find(
    (p) => p.email.toLowerCase() === currentEmail,
  );

  const handleSelectPersona = async (p: PersonaMeta) => {
    setLoadingEmail(p.email);
    try {
      await simulateLogin(p.email);
      // Invalidate all active queries so UI reflects the new persona instantly
      await queryClient.invalidateQueries();
      toast.success(`Active persona: ${p.name}`, {
        description: `Logged in as ${p.email} (${p.tag})`,
      });
      setOpen(false);
    } catch (err: unknown) {
      const msg =
        err instanceof Error ? err.message : "Failed to switch persona";
      toast.error(msg);
    } finally {
      setLoadingEmail(null);
    }
  };

  const handleReset = () => {
    resetMockState();
    queryClient.invalidateQueries();
    toast.success("Mock ledger reset to initial seed state", {
      description:
        "Events M1, M2, P1, P2, and P3 have been restored to seed fixtures.",
    });
  };

  return (
    <Dialog open={open} onOpenChange={setOpen}>
      <DialogTrigger asChild>
        <button
          type="button"
          className="inline-flex items-center gap-2 rounded-full border border-border/80 bg-accent/40 px-3 py-1 text-xs font-medium text-foreground transition-all hover:bg-accent hover:border-primary/40 focus:outline-none focus:ring-2 focus:ring-primary/20"
          title="Switch Persona / Mock Data Engine"
        >
          {isMockMode ? (
            <span className="flex h-2 w-2 rounded-full bg-emerald-500 animate-pulse" />
          ) : (
            <span className="flex h-2 w-2 rounded-full bg-sky-500" />
          )}

          {currentPersona ? (
            <>
              <currentPersona.icon className="h-3.5 w-3.5 text-primary" />
              <span className="hidden font-semibold sm:inline">
                {currentPersona.name.split(" ")[0]}
              </span>
              <Badge
                variant="outline"
                className="h-4 px-1.5 py-0 text-[10px] uppercase font-bold text-muted-foreground"
              >
                {currentPersona.role}
              </Badge>
            </>
          ) : (
            <>
              <Database className="h-3.5 w-3.5 text-muted-foreground" />
              <span>{isMockMode ? "Mock Engine" : "Supabase"}</span>
            </>
          )}

          <ChevronDown className="h-3 w-3 opacity-60" />
        </button>
      </DialogTrigger>

      <DialogContent
        onEscapeKeyDown={() => setOpen(false)}
        className="w-[calc(100vw-2rem)] sm:max-w-lg max-h-[85vh] flex flex-col p-4 sm:p-5 gap-3 overflow-hidden outline-none"
      >
        <DialogHeader className="shrink-0 space-y-1 pr-6">
          <div className="flex items-center justify-between">
            <div className="flex items-center gap-2">
              <Sparkles className="h-4.5 w-4.5 text-primary" />
              <DialogTitle className="text-base font-bold">
                Dev Persona Switcher
              </DialogTitle>
            </div>
            <Badge
              variant={isMockMode ? "default" : "secondary"}
              className="cursor-pointer text-[11px] h-5 px-2"
              onClick={toggleMockMode}
            >
              {isMockMode ? "Mock Engine Active" : "Live Supabase"}
            </Badge>
          </div>
          <DialogDescription className="text-xs text-muted-foreground line-clamp-1">
            Switch between test personas seeded from{" "}
            <code>supabase/fixtures/rewards_demo.sql</code>.
          </DialogDescription>
        </DialogHeader>

        <div className="flex-1 overflow-y-auto pr-1 space-y-2 min-h-0">
          {PERSONAS.map((persona) => {
            const isSelected = currentEmail === persona.email.toLowerCase();
            const Icon = persona.icon;
            const isLoading = loadingEmail === persona.email;

            return (
              <div
                key={persona.email}
                className={`relative flex items-center justify-between rounded-lg border p-2.5 sm:p-3 transition-all ${
                  isSelected
                    ? "border-primary/50 bg-primary/5 shadow-sm"
                    : "border-border/70 hover:border-border hover:bg-muted/40"
                }`}
              >
                <div className="flex items-center gap-2.5 min-w-0 pr-2">
                  <div
                    className={`flex h-8 w-8 shrink-0 items-center justify-center rounded-lg ${
                      isSelected
                        ? "bg-primary text-primary-foreground"
                        : "bg-muted text-muted-foreground"
                    }`}
                  >
                    <Icon className="h-4 w-4" />
                  </div>
                  <div className="min-w-0">
                    <div className="flex items-center gap-1.5 flex-wrap">
                      <p className="text-xs sm:text-sm font-semibold truncate">
                        {persona.name}
                      </p>
                      <Badge
                        variant="secondary"
                        className="h-3.5 px-1 text-[9px] uppercase font-semibold"
                      >
                        {persona.role}
                      </Badge>
                      {isSelected && (
                        <Badge
                          variant="outline"
                          className="h-3.5 border-emerald-500/30 bg-emerald-500/10 text-emerald-500 text-[9px] gap-0.5 px-1"
                        >
                          <Check className="h-2 w-2" /> Active
                        </Badge>
                      )}
                    </div>
                    <p className="text-[11px] text-muted-foreground truncate">
                      {persona.email}
                    </p>
                    <p className="text-[11px] text-muted-foreground/80 leading-tight line-clamp-1">
                      {persona.description}
                    </p>
                  </div>
                </div>

                <div className="shrink-0 flex flex-col items-end gap-1 pl-2">
                  <span className="text-xs font-semibold tabular-nums text-foreground">
                    {persona.score.toLocaleString()} {currencyDefault}
                  </span>
                  <Button
                    size="sm"
                    variant={isSelected ? "secondary" : "default"}
                    className="h-6 text-[11px] font-medium px-2.5"
                    disabled={isLoading || isSelected}
                    onClick={() => handleSelectPersona(persona)}
                  >
                    {isSelected ? "Selected" : "Switch"}
                  </Button>
                </div>
              </div>
            );
          })}
        </div>

        <div className="shrink-0 flex items-center justify-between border-t border-border/80 pt-2.5 text-xs text-muted-foreground gap-2 flex-wrap sm:flex-nowrap">
          <Button
            type="button"
            variant="ghost"
            size="sm"
            className="h-7 gap-1 text-[11px] text-muted-foreground hover:text-foreground px-2"
            onClick={handleReset}
          >
            <RotateCcw className="h-3 w-3" /> Reset Fixtures State
          </Button>

          <Button
            type="button"
            variant="outline"
            size="sm"
            className="h-7 gap-1 text-[11px] px-2"
            onClick={toggleMockMode}
          >
            <Database className="h-3 w-3" />
            Switch to {isMockMode ? "Live Supabase" : "Mock Data Engine"}
          </Button>
        </div>
      </DialogContent>
    </Dialog>
  );
}
