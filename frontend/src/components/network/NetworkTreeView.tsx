import { Card, CardContent } from "@/components/ui/card";
import { Badge } from "@/components/ui/badge";
import type { NetworkMemberRow } from "@/hooks/use-network";

/** Accessible hierarchy view for the same server-scoped data as React Flow. */
export function NetworkTreeView({ rows }: { rows: NetworkMemberRow[] }) {
  const children = new Map<string | null, NetworkMemberRow[]>();
  const ids = new Set(rows.map((row) => row.member_id));
  for (const row of rows) {
    const parent =
      row.backer_id && ids.has(row.backer_id) ? row.backer_id : null;
    children.set(parent, [...(children.get(parent) ?? []), row]);
  }

  const roots = children.get(null) ?? [];
  if (rows.length === 0) {
    return (
      <p className="text-sm text-muted-foreground">
        No network members are visible.
      </p>
    );
  }

  return (
    <Card>
      <CardContent className="p-4">
        <ul className="divide-y">
          {roots.map((row) => (
            <TreeNode
              key={row.member_id}
              row={row}
              depth={0}
              children={children}
            />
          ))}
        </ul>
      </CardContent>
    </Card>
  );
}

function TreeNode({
  row,
  depth,
  children,
}: {
  row: NetworkMemberRow;
  depth: number;
  children: Map<string | null, NetworkMemberRow[]>;
}) {
  const directChildren = children.get(row.member_id) ?? [];
  return (
    <li>
      <div
        className="flex flex-wrap items-center justify-between gap-2 py-3 text-sm"
        style={{ paddingLeft: depth * 20 }}
      >
        <div className="min-w-0">
          <p className="truncate font-medium">
            {depth > 0 && <span className="text-muted-foreground">└ </span>}
            {row.full_name || row.email || "Member"}
          </p>
          <p className="truncate text-xs text-muted-foreground">
            {row.email ?? ""}
          </p>
        </div>
        <div className="flex items-center gap-2">
          {row.status === "active" && (
            <Badge variant="outline" className="text-[10px]">
              {row.standing_score > 0 ? "Trusted" : "Active"}
            </Badge>
          )}
          {/* Positive-only peers (AGENTS.md §8.2): raw standing scores are
              never rendered next to a peer row — quality shows as a badge
              only. Suspended/revoked peers simply render unbadged. */}
        </div>
      </div>
      {directChildren.length > 0 && (
        <ul>
          {directChildren.map((child) => (
            <TreeNode
              key={child.member_id}
              row={child}
              depth={depth + 1}
              children={children}
            />
          ))}
        </ul>
      )}
    </li>
  );
}
