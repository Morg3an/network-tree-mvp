// Public policy texts (drafts). The version shown is the one new members
// accept; consent rows in member_consent record it.
import { createFileRoute, Link } from "@tanstack/react-router";
import { Network } from "lucide-react";
import { ThemeToggle } from "@/components/layout/ThemeToggle";
import { POLICY_DOCS, POLICY_VERSION } from "@/lib/policies";

export const Route = createFileRoute("/policies")({
  head: () => ({
    meta: [
      { title: "Policies — Network Tree" },
      {
        name: "description",
        content:
          "Terms, privacy notice, reward and payout rules and other Network Tree policies.",
      },
    ],
  }),
  component: PoliciesPage,
});

function PoliciesPage() {
  return (
    <main className="relative min-h-screen bg-background px-4 py-10">
      <div className="absolute right-4 top-4">
        <ThemeToggle />
      </div>
      <div className="mx-auto max-w-3xl space-y-8">
        <header className="space-y-2">
          <Link to="/auth" className="flex items-center gap-2 text-foreground">
            <Network className="h-6 w-6 text-primary" />
            <span className="text-lg font-semibold tracking-tight">
              Network Tree
            </span>
          </Link>
          <h1 className="text-2xl font-semibold tracking-tight">Policies</h1>
          <p className="text-sm text-muted-foreground">
            Version {POLICY_VERSION}. Draft texts pending legal review. When a
            policy changes we publish a new version and ask members to accept
            it.
          </p>
          <nav aria-label="Policies" className="flex flex-wrap gap-2 pt-2">
            {POLICY_DOCS.map((doc) => (
              <a
                key={doc.id}
                href={`#${doc.id}`}
                className="rounded-md border px-2 py-1 text-xs hover:bg-muted"
              >
                {doc.title}
              </a>
            ))}
          </nav>
        </header>

        {POLICY_DOCS.map((doc) => (
          <section
            key={doc.id}
            id={doc.id}
            className="scroll-mt-6 space-y-3 rounded-lg border p-5"
          >
            <h2 className="text-lg font-semibold">{doc.title}</h2>
            <p className="text-sm text-muted-foreground">{doc.summary}</p>
            {doc.sections.map((s) => (
              <div key={s.heading} className="space-y-1.5">
                <h3 className="text-sm font-medium">{s.heading}</h3>
                <ul className="list-disc space-y-1 pl-5 text-sm">
                  {s.body.map((line) => (
                    <li key={line}>{line}</li>
                  ))}
                </ul>
              </div>
            ))}
          </section>
        ))}
      </div>
    </main>
  );
}
