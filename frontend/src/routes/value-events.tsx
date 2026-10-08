// frontend/src/routes/value-events.tsx

import { createFileRoute, Link } from "@tanstack/react-router";
import { useState } from "react";
import { ArrowRight, CheckCircle2, Clock } from "lucide-react";
import { requireAuth } from "@/lib/route-guards";
import { AppShell } from "@/components/layout/AppShell";
import { Button } from "@/components/ui/button";
import { Card, CardContent } from "@/components/ui/card";
import { Skeleton } from "@/components/ui/skeleton";
import { Badge } from "@/components/ui/badge";
import { useValueEvents } from "@/hooks/use-value-events";

export const Route = createFileRoute("/value-events")({
  beforeLoad: () => requireAuth(),
  head: () => ({
    meta: [
      { title: "Value Events — Network Tree" },
      {
        name: "description",
        content: "Browse value events visible to your Network Tree account.",
      },
      { property: "og:title", content: "Value Events — Network Tree" },
      {
        property: "og:description",
        content: "Browse value events visible to your Network Tree account.",
      },
    ],
  }),
  component: () => (
    <AppShell title="Value Events">
      <ValueEventsList />
    </AppShell>
  ),
});

const PAGE_SIZE = 10;

function ValueEventsList() {
  const [page, setPage] = useState(0);
  const { data, isLoading, error } = useValueEvents({
    page,
    pageSize: PAGE_SIZE,
  });

  const totalPages = Math.max(1, Math.ceil((data?.count ?? 0) / PAGE_SIZE));

  return (
    <div className="max-w-3xl space-y-4">
      <div className="flex items-center justify-between">
        <h1 className="text-2xl font-semibold tracking-tight">Value Events</h1>
        <span className="text-sm text-muted-foreground">
          {data?.count ?? 0} total events
        </span>
      </div>

      <Card>
        <CardContent className="divide-y divide-border/60 p-0">
          {isLoading &&
            Array.from({ length: 4 }).map((_, i) => (
              <div key={i} className="p-4">
                <Skeleton className="h-6 w-full" />
              </div>
            ))}

          {error && (
            <p className="p-4 text-sm text-destructive">
              Couldn't load value events. Please try again.
            </p>
          )}

          {!isLoading && data?.rows.length === 0 && (
            <p className="p-4 text-sm text-muted-foreground">
              No value events recorded for this account yet.
            </p>
          )}

          {data?.rows.map((r) => {
            const isConfirmed =
              r.status === "confirmed" ||
              (Boolean(r.approver_1_id) && Boolean(r.approver_2_id));

            return (
              <Link
                key={r.id}
                to="/confirm-event"
                search={{ event_id: r.id }}
                className="flex items-center justify-between p-4 text-sm transition-colors hover:bg-accent/50"
              >
                <div className="flex items-center gap-3">
                  {isConfirmed ? (
                    <CheckCircle2 className="h-4 w-4 text-emerald-500" />
                  ) : (
                    <Clock className="h-4 w-4 text-amber-500" />
                  )}
                  <div>
                    <div className="flex items-center gap-2">
                      <span className="font-medium tabular-nums">
                        {Number(r.amount).toLocaleString()} {r.currency}
                      </span>
                      <Badge
                        variant={isConfirmed ? "default" : "secondary"}
                        className={
                          isConfirmed
                            ? "bg-emerald-500/10 text-emerald-500 text-xs border-emerald-500/20"
                            : "bg-amber-500/10 text-amber-500 text-xs border-amber-500/20"
                        }
                      >
                        {isConfirmed ? "Confirmed" : "Pending"}
                      </Badge>
                    </div>
                    <span className="text-xs text-muted-foreground">
                      {new Date(r.created_at).toLocaleDateString()}
                    </span>
                  </div>
                </div>

                <div className="flex items-center gap-1 text-xs text-muted-foreground">
                  <span>View Details</span>
                  <ArrowRight className="h-3.5 w-3.5" />
                </div>
              </Link>
            );
          })}
        </CardContent>
      </Card>

      {totalPages > 1 && (
        <div className="flex items-center justify-between text-sm">
          <Button
            variant="outline"
            size="sm"
            disabled={page === 0}
            onClick={() => setPage((p) => p - 1)}
          >
            Previous
          </Button>
          <span className="text-muted-foreground">
            Page {page + 1} of {totalPages}
          </span>
          <Button
            variant="outline"
            size="sm"
            disabled={page + 1 >= totalPages}
            onClick={() => setPage((p) => p + 1)}
          >
            Next
          </Button>
        </div>
      )}
    </div>
  );
}
