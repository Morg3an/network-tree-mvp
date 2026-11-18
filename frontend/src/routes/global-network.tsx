import { createFileRoute } from "@tanstack/react-router";
import { AppShell } from "@/components/layout/AppShell";
import { NetworkTreeView } from "@/components/network/NetworkTreeView";
import { Skeleton } from "@/components/ui/skeleton";
import { requireAdmin } from "@/lib/route-guards";
import { useIsAdmin } from "@/hooks/use-member";
import { useNetwork } from "@/hooks/use-network";

export const Route = createFileRoute("/global-network")({
  beforeLoad: () => requireAdmin(),
  component: () => (
    <AppShell title="Global Network">
      <GlobalNetwork />
    </AppShell>
  ),
});

function GlobalNetwork() {
  const { data: isAdmin } = useIsAdmin();
  const { data: network, isLoading, error } = useNetwork();
  if (isAdmin === false)
    return (
      <p className="text-sm text-destructive">
        Global Network is available to administrators only.
      </p>
    );
  return (
    <div className="max-w-4xl space-y-4">
      <div>
        <h1 className="text-2xl font-semibold tracking-tight">
          Global Network
        </h1>
        <p className="text-sm text-muted-foreground">
          An accessible outline of every backing chain.
        </p>
      </div>
      {isLoading && <Skeleton className="h-64 w-full" />}
      {error && (
        <p className="text-sm text-destructive">
          Couldn&apos;t load the global network.
        </p>
      )}
      {!isLoading && !error && <NetworkTreeView rows={network ?? []} />}
    </div>
  );
}
