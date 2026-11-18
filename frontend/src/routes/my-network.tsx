import { createFileRoute } from "@tanstack/react-router";
import { AppShell } from "@/components/layout/AppShell";
import { NetworkTreeView } from "@/components/network/NetworkTreeView";
import { Skeleton } from "@/components/ui/skeleton";
import { requireAuth } from "@/lib/route-guards";
import { useIsAdmin } from "@/hooks/use-member";
import { useNetwork } from "@/hooks/use-network";

export const Route = createFileRoute("/my-network")({
  beforeLoad: () => requireAuth(),
  component: () => (
    <AppShell title="My Network">
      <MyNetwork />
    </AppShell>
  ),
});

function MyNetwork() {
  const { data: isAdmin } = useIsAdmin();
  const { data: network, isLoading, error } = useNetwork();
  if (isAdmin)
    return (
      <p className="text-sm text-muted-foreground">
        Administrators can review the complete tree in Global Network.
      </p>
    );
  return (
    <div className="max-w-4xl space-y-4">
      <div>
        <h1 className="text-2xl font-semibold tracking-tight">My Network</h1>
        <p className="text-sm text-muted-foreground">
          You and up to two downstream backing levels.
        </p>
      </div>
      {isLoading && <Skeleton className="h-64 w-full" />}
      {error && (
        <p className="text-sm text-destructive">
          Couldn&apos;t load your network.
        </p>
      )}
      {!isLoading && !error && <NetworkTreeView rows={network ?? []} />}
    </div>
  );
}
