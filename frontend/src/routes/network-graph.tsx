// frontend/src/routes/network-graph.tsx
//
// Visual Network Tree (Phase 2). Partners see a top-down tree of themselves
// and two levels of invitees; admins see the global network. Node data comes
// exclusively from the get_network() SECURITY DEFINER RPC — visibility (and
// staleness) is decided server-side.

import { createFileRoute } from "@tanstack/react-router";
import { useMemo, useState } from "react";
import {
  Background,
  BackgroundVariant,
  Controls,
  MiniMap,
  ReactFlow,
  type Edge,
  type Node,
  type NodeProps,
  Handle,
  Position,
} from "@xyflow/react";
import "@xyflow/react/dist/style.css";
import { ShieldCheck, ThumbsUp, X } from "lucide-react";
import { requireAuth } from "@/lib/route-guards";
import { AppShell } from "@/components/layout/AppShell";
import { Card, CardContent } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { Skeleton } from "@/components/ui/skeleton";
import { Label } from "@/components/ui/label";
import {
  Sheet,
  SheetContent,
  SheetDescription,
  SheetHeader,
  SheetTitle,
} from "@/components/ui/sheet";
import {
  useNetwork,
  useSkillVouches,
  useVouchForSkill,
  type NetworkMemberRow,
} from "@/hooks/use-network";
import { useCurrentMember, useIsAdmin } from "@/hooks/use-member";

export const Route = createFileRoute("/network-graph")({
  beforeLoad: () => requireAuth(),
  head: () => ({
    meta: [
      { title: "Network Graph — Network Tree" },
      {
        name: "description",
        content: "Visualise your Network Tree backing chain and invitees.",
      },
    ],
  }),
  component: () => (
    <AppShell title="Network Graph">
      <NetworkGraphPage />
    </AppShell>
  ),
});

type FlowNodeData = {
  member: NetworkMemberRow;
  isSelf: boolean;
  /** Positive-only (AGENTS.md §8.2): peer standing scores stay hidden unless
   *  the viewer is an admin or the node is the viewer themselves. */
  showScore: boolean;
  onOpen: (member: NetworkMemberRow) => void;
};

/** Positive-only badge: quality is derived from live ledger standing. */
function memberBadge(
  status: string,
  standing: number,
): { label: string; className: string } | null {
  if (status === "active" && standing > 0) {
    return {
      label: "Trusted",
      className: "bg-emerald-500/10 text-emerald-500 border-emerald-500/20",
    };
  }
  if (status === "active") {
    return {
      label: "Active",
      className: "bg-sky-500/10 text-sky-500 border-sky-500/20",
    };
  }
  return null;
}

function MemberNode({ data }: NodeProps) {
  const { member, isSelf, showScore, onOpen } = data as unknown as FlowNodeData;
  const badge = memberBadge(member.status, member.standing_score);

  return (
    <button
      type="button"
      onClick={() => onOpen(member)}
      className={`min-w-[9rem] rounded-lg border bg-background px-3 py-2 text-left text-xs shadow-sm transition-colors hover:bg-accent/60 ${
        isSelf ? "border-primary" : "border"
      }`}
    >
      <Handle type="target" position={Position.Top} className="opacity-0" />
      <p className="font-medium">
        {member.full_name || member.email || "Member"}
      </p>
      {showScore && (
        <p className="text-[10px] text-muted-foreground">
          {member.standing_score.toLocaleString()} standing
        </p>
      )}
      <div className="mt-1 flex gap-1">
        {isSelf && (
          <Badge
            variant="outline"
            className="border-primary/40 text-[10px] text-primary"
          >
            You
          </Badge>
        )}
        {badge && (
          <Badge variant="outline" className={`text-[10px] ${badge.className}`}>
            {badge.label}
          </Badge>
        )}
      </div>
      <Handle type="source" position={Position.Bottom} className="opacity-0" />
    </button>
  );
}

const nodeTypes = { member: MemberNode };
const SKILLS = [
  "Sales",
  "Partnerships",
  "Integration",
  "Support",
  "Leadership",
];

function NetworkGraphPage() {
  const { data: network, isLoading, error } = useNetwork();
  const { data: member } = useCurrentMember();
  // Admins may see red-banded status bands and raw scores of everyone;
  // partners get the positive-only projection (AGENTS.md §8.2).
  const { data: isAdmin } = useIsAdmin();
  const [selected, setSelected] = useState<NetworkMemberRow | null>(null);
  const [skill, setSkill] = useState(SKILLS[0]);
  const vouch = useVouchForSkill();
  const { data: skillVouches } = useSkillVouches(selected?.member_id);

  const { nodes, edges } = useMemo(() => {
    const rows = network ?? [];
    // Simple layered layout: group by depth, place horizontally.
    const byDepth = new Map<number, NetworkMemberRow[]>();
    for (const r of rows) {
      const arr = byDepth.get(r.depth) ?? [];
      arr.push(r);
      byDepth.set(r.depth, arr);
    }
    const maxPerRow = Math.max(
      ...Array.from(byDepth.values(), (a) => a.length),
      1,
    );
    const spread = Math.max(maxPerRow * 190, 400);

    const nodes: Node[] = [];
    const idToDepth = new Map(rows.map((r) => [r.member_id, r.depth] as const));
    for (const r of rows) {
      const row = byDepth.get(r.depth) ?? [r];
      const idx = row.findIndex((x) => x.member_id === r.member_id);
      const width = row.length * 190;
      const offset = (spread - width) / 2;
      nodes.push({
        id: r.member_id,
        type: "member",
        data: {
          member: r,
          isSelf: member?.id === r.member_id,
          showScore: isAdmin === true || member?.id === r.member_id,
          onOpen: setSelected,
        } as unknown as Record<string, unknown>,
        position: { x: offset + idx * 190, y: r.depth * 120 },
        draggable: true,
      });
    }

    const edges: Edge[] = [];
    for (const r of rows) {
      if (r.backer_id && idToDepth.has(r.backer_id)) {
        edges.push({
          id: `${r.backer_id}->${r.member_id}`,
          source: r.backer_id,
          target: r.member_id,
          animated: false,
          style: { stroke: "var(--primary)", opacity: 0.4 },
        });
      }
    }
    return { nodes, edges };
  }, [network, member, isAdmin]);

  const isVouchable =
    selected &&
    member?.id !== selected.member_id &&
    selected.status === "active";

  return (
    <div className="space-y-4">
      <div>
        <h1 className="text-2xl font-semibold tracking-tight">Network Graph</h1>
        <p className="text-sm text-muted-foreground">
          Backing connections across the network — nodes carry a positive-only
          trust badge derived from live ledger standing.
        </p>
      </div>

      {error && (
        <p className="text-sm text-destructive">
          {(error as Error).message || "Failed to load the network."}
        </p>
      )}

      {isLoading && <Skeleton className="h-[480px] w-full" />}

      {!isLoading && !error && (
        <div>
          <Card className="h-[520px] min-w-0 flex-1 overflow-hidden">
            <CardContent className="h-full p-0">
              <ReactFlow
                nodes={nodes}
                edges={edges}
                nodeTypes={nodeTypes}
                fitView
                fitViewOptions={{
                  padding: 0.25,
                  duration: 800,
                }}
                defaultEdgeOptions={{
                  type: "smoothstep",
                }}
                panOnScroll
                selectionOnDrag={false}
                zoomOnPinch
                proOptions={{ hideAttribution: true }}
              >
                <Background variant={BackgroundVariant.Dots} gap={16} />
                <Controls showInteractive={false} />
                <MiniMap pannable zoomable />
              </ReactFlow>
            </CardContent>
          </Card>
        </div>
      )}

      <Sheet
        open={selected !== null}
        onOpenChange={(open) => !open && setSelected(null)}
      >
        <SheetContent className="w-full overflow-y-auto sm:max-w-md">
          {selected && (
            <div className="space-y-5">
              <SheetHeader>
                <SheetTitle>{selected.full_name || "Member"}</SheetTitle>
                <SheetDescription>{selected.email ?? "—"}</SheetDescription>
              </SheetHeader>
              <div className="flex flex-wrap items-center gap-2">
                {isAdmin && <StatusChip status={selected.status} />}
                <Badge variant="outline" className="text-[10px]">
                  L{Math.max(selected.depth, 1)}
                </Badge>
                {(isAdmin || member?.id === selected.member_id) && (
                  <Badge variant="outline" className="text-[10px]">
                    {selected.standing_score.toLocaleString()} standing
                  </Badge>
                )}
              </div>
              {isVouchable && (
                <div className="space-y-2 rounded-md border p-3">
                  <Label htmlFor="skill-vouch">Skill</Label>
                  <select
                    id="skill-vouch"
                    className="h-9 w-full rounded-md border border-input bg-background px-3 text-sm"
                    value={skill}
                    onChange={(event) => setSkill(event.target.value)}
                  >
                    {SKILLS.map((option) => (
                      <option key={option}>{option}</option>
                    ))}
                  </select>
                  <Button
                    className="w-full"
                    size="sm"
                    onClick={() =>
                      vouch.mutate({ memberId: selected.member_id, skill })
                    }
                    disabled={vouch.isPending}
                  >
                    <ThumbsUp className="h-3.5 w-3.5" />
                    Vouch for Skill
                  </Button>
                </div>
              )}
              <div className="space-y-2">
                <p className="text-xs font-medium uppercase tracking-wide text-muted-foreground">
                  Vouch history
                </p>
                {!skillVouches?.length ? (
                  <p className="text-sm text-muted-foreground">
                    No skill vouches are recorded yet.
                  </p>
                ) : (
                  skillVouches.map((vouchRow) => (
                    <div
                      key={vouchRow.id}
                      className="rounded border px-3 py-2 text-sm"
                    >
                      <p>
                        <span className="font-medium">{vouchRow.skill}</span>
                        <span className="text-muted-foreground">
                          {" "}
                          · {vouchRow.vouched_by_name ?? "Member"}
                        </span>
                      </p>
                      <p className="text-xs text-muted-foreground">
                        {new Date(vouchRow.created_at).toLocaleString()}
                      </p>
                    </div>
                  ))
                )}
              </div>
              <Button
                size="sm"
                variant="ghost"
                onClick={() => setSelected(null)}
              >
                <X className="h-3.5 w-3.5" />
                Close
              </Button>
            </div>
          )}
        </SheetContent>
      </Sheet>
    </div>
  );
}

function StatusChip({ status }: { status: string }) {
  if (status === "suspended" || status === "revoked") {
    return (
      <Badge
        variant="outline"
        className="text-[10px] text-destructive border-destructive/30"
      >
        <ShieldCheck className="h-3 w-3" /> {status}
      </Badge>
    );
  }
  return null;
}
