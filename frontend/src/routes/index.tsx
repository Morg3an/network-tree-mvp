import { createFileRoute, Link } from "@tanstack/react-router";
import { Network } from "lucide-react";
import { Button } from "@/components/ui/button";

export const Route = createFileRoute("/")({
  head: () => ({
    meta: [
      { title: "Network Tree — Member Network Dashboard" },
      {
        name: "description",
        content:
          "Track your standing, confirm value events and grow your Network Tree.",
      },
      {
        property: "og:title",
        content: "Network Tree — Member Network Dashboard",
      },
      {
        property: "og:description",
        content:
          "Track your standing, confirm value events and grow your Network Tree.",
      },
    ],
  }),
  component: Index,
});

function Index() {
  return (
    <main className="flex min-h-screen flex-col items-center justify-center gap-6 bg-background px-4 text-center">
      <Network className="h-10 w-10 text-primary" />
      <h1 className="text-4xl font-semibold tracking-tight md:text-5xl">
        Network Tree
      </h1>
      <p className="max-w-md text-muted-foreground">
        Your standing, your network, your value — in one place.
      </p>
      <div className="flex gap-3">
        <Button asChild>
          <Link to="/auth">Sign in</Link>
        </Button>
        <Button asChild variant="outline">
          <Link to="/dashboard">Dashboard</Link>
        </Button>
      </div>
    </main>
  );
}
