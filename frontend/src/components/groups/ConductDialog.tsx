// frontend/src/components/groups/ConductDialog.tsx
//
// Shows a group's code of conduct and records acceptance of that exact
// version through request_to_join_group (join, accept an invitation, or
// re-accept a changed version). The RPC refuses a stale version.

import { useState } from "react";
import { Loader2 } from "lucide-react";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { useRequestToJoinGroup, type Group } from "@/hooks/use-groups";

export function ConductDialog({
  group,
  open,
  onOpenChange,
  actionLabel,
}: {
  group: Group;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /** e.g. "Accept and join", "Accept". */
  actionLabel: string;
}) {
  const join = useRequestToJoinGroup();
  const [agreed, setAgreed] = useState(false);

  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        if (!next) setAgreed(false);
        onOpenChange(next);
      }}
    >
      <DialogContent className="max-h-[90vh] overflow-y-auto sm:max-w-lg">
        <DialogHeader>
          <DialogTitle>{group.name}: code of conduct</DialogTitle>
          <DialogDescription>
            Version {group.conduct_version}. Members accept it to join, post in
            the discussion and answer events. Leads and administrators may hide
            messages that break it.
          </DialogDescription>
        </DialogHeader>
        <div className="whitespace-pre-wrap rounded-md border bg-muted/40 p-3 text-sm">
          {group.conduct_text}
        </div>
        <label className="flex items-start gap-2 text-sm">
          <Checkbox
            checked={agreed}
            onCheckedChange={(v) => setAgreed(v === true)}
            className="mt-0.5"
          />
          <span>I have read this code of conduct and agree to follow it.</span>
        </label>
        <DialogFooter>
          <Button variant="outline" onClick={() => onOpenChange(false)}>
            Cancel
          </Button>
          <Button
            disabled={!agreed || join.isPending}
            onClick={() =>
              join.mutate(
                { groupId: group.id, conductVersion: group.conduct_version },
                {
                  onSuccess: () => {
                    setAgreed(false);
                    onOpenChange(false);
                  },
                },
              )
            }
          >
            {join.isPending && <Loader2 className="h-4 w-4 animate-spin" />}
            {actionLabel}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
