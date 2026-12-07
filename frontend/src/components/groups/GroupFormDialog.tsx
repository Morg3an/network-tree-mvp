// frontend/src/components/groups/GroupFormDialog.tsx
//
// Admin create/edit dialog for a group and its rules (join policy, capacity,
// visibility, who may post, code of conduct). Saves go through create_group /
// update_group (whole value); the RPC owns validation and its 22023 messages
// come back in the error toast.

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
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import {
  useCreateGroup,
  useUpdateGroup,
  type Group,
  type GroupInput,
} from "@/hooks/use-groups";

const SELECT_CLASS =
  "flex h-9 w-full rounded-md border border-input bg-transparent px-3 py-1 text-sm shadow-sm focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring";
const TEXTAREA_CLASS =
  "flex w-full rounded-md border border-input bg-transparent px-3 py-2 text-sm shadow-sm placeholder:text-muted-foreground focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring";

export function GroupFormDialog({
  open,
  onOpenChange,
  group,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /** Absent → create. */
  group?: Group;
}) {
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-h-[90vh] overflow-y-auto sm:max-w-lg">
        {/* Remount per open so the fields start from the saved values. */}
        {open && <GroupForm group={group} onDone={() => onOpenChange(false)} />}
      </DialogContent>
    </Dialog>
  );
}

function GroupForm({
  group,
  onDone,
}: {
  group: Group | undefined;
  onDone: () => void;
}) {
  const create = useCreateGroup();
  const update = useUpdateGroup();
  const [name, setName] = useState(group?.name ?? "");
  const [description, setDescription] = useState(group?.description ?? "");
  const [adminOnly, setAdminOnly] = useState(group?.admin_only ?? false);
  const [minStanding, setMinStanding] = useState(
    group?.min_standing_score == null ? "" : String(group.min_standing_score),
  );
  const [archived, setArchived] = useState(group?.archived_at != null);
  const [joinPolicy, setJoinPolicy] = useState<GroupInput["join_policy"]>(
    group?.join_policy ?? "request",
  );
  const [capacity, setCapacity] = useState(
    group?.capacity == null ? "" : String(group.capacity),
  );
  const [visibility, setVisibility] = useState<GroupInput["visibility"]>(
    group?.visibility ?? "listed",
  );
  const [postingPolicy, setPostingPolicy] = useState<
    GroupInput["posting_policy"]
  >(group?.posting_policy ?? "members");
  const [conduct, setConduct] = useState(group?.conduct_text ?? "");

  const busy = create.isPending || update.isPending;
  const trimmedName = name.trim();
  const standingValue = minStanding.trim() === "" ? null : Number(minStanding);
  const standingValid =
    standingValue === null ||
    (Number.isFinite(standingValue) && standingValue >= 0);
  const capacityValue = capacity.trim() === "" ? null : Number(capacity);
  const capacityValid =
    capacityValue === null ||
    (Number.isInteger(capacityValue) &&
      capacityValue >= 1 &&
      capacityValue <= 10000);
  const conductChanged =
    group != null && (conduct.trim() || null) !== group.conduct_text;
  const valid =
    trimmedName.length >= 2 &&
    trimmedName.length <= 100 &&
    description.trim().length <= 500 &&
    standingValid &&
    capacityValid &&
    conduct.trim().length <= 4000;

  const submit = () => {
    const value: GroupInput = {
      name: trimmedName,
      description: description.trim() === "" ? null : description.trim(),
      admin_only: adminOnly,
      min_standing_score: standingValue,
      join_policy: joinPolicy,
      capacity: capacityValue,
      visibility,
      posting_policy: postingPolicy,
      conduct_text: conduct.trim() === "" ? null : conduct.trim(),
    };
    if (group) {
      update.mutate(
        { groupId: group.id, ...value, archived },
        { onSuccess: onDone },
      );
    } else {
      create.mutate(value, { onSuccess: onDone });
    }
  };

  return (
    <form
      className="space-y-4"
      onSubmit={(e) => {
        e.preventDefault();
        if (valid && !busy) submit();
      }}
    >
      <DialogHeader>
        <DialogTitle>{group ? "Edit group" : "New group"}</DialogTitle>
        <DialogDescription>
          Groups gather members of one practice area. Joining, posting and
          attending events earn no reward points and change no standing.
        </DialogDescription>
      </DialogHeader>

      <div className="space-y-1.5">
        <Label htmlFor="group-name">Name</Label>
        <Input
          id="group-name"
          value={name}
          maxLength={100}
          onChange={(e) => setName(e.target.value)}
          aria-describedby="group-name-hint"
        />
        <p id="group-name-hint" className="text-xs text-muted-foreground">
          2 to 100 characters, unique across groups.
        </p>
      </div>

      <div className="space-y-1.5">
        <Label htmlFor="group-description">Description</Label>
        <textarea
          id="group-description"
          value={description}
          maxLength={500}
          rows={3}
          onChange={(e) => setDescription(e.target.value)}
          aria-describedby="group-description-hint"
          className={TEXTAREA_CLASS}
        />
        <p
          id="group-description-hint"
          className="text-xs text-muted-foreground"
        >
          Shown on the group card. Optional, at most 500 characters.
        </p>
      </div>

      <div className="space-y-1.5">
        <Label htmlFor="group-min-standing">Minimum standing</Label>
        <Input
          id="group-min-standing"
          type="number"
          min={0}
          step="any"
          value={minStanding}
          onChange={(e) => setMinStanding(e.target.value)}
          aria-describedby="group-min-standing-hint"
        />
        <p
          id="group-min-standing-hint"
          className="text-xs text-muted-foreground"
        >
          A member needs at least this standing score to send a request. Empty
          means no requirement. Raising it later removes no one.
        </p>
      </div>

      <div className="space-y-1.5">
        <Label htmlFor="group-join-policy">How members join</Label>
        <select
          id="group-join-policy"
          className={SELECT_CLASS}
          value={joinPolicy}
          onChange={(e) =>
            setJoinPolicy(e.target.value as GroupInput["join_policy"])
          }
          aria-describedby="group-join-policy-hint"
        >
          <option value="open">Open: eligible members join at once</option>
          <option value="request">By request: a lead or admin approves</option>
          <option value="invite">By invitation only</option>
        </select>
        <p
          id="group-join-policy-hint"
          className="text-xs text-muted-foreground"
        >
          Every policy still checks active status, standing and the
          administrators-only setting. Leads and administrators can invite
          members into any group.
        </p>
      </div>

      <div className="space-y-1.5">
        <Label htmlFor="group-capacity">Capacity</Label>
        <Input
          id="group-capacity"
          type="number"
          min={1}
          max={10000}
          step={1}
          value={capacity}
          onChange={(e) => setCapacity(e.target.value)}
          aria-describedby="group-capacity-hint"
        />
        <p id="group-capacity-hint" className="text-xs text-muted-foreground">
          Most active members at once, 1 to 10000. Empty means no limit. When
          the group is full, new requests wait as pending. Lowering it removes
          no one.
        </p>
      </div>

      <div className="space-y-1.5">
        <Label htmlFor="group-visibility">Visibility</Label>
        <select
          id="group-visibility"
          className={SELECT_CLASS}
          value={visibility}
          onChange={(e) =>
            setVisibility(e.target.value as GroupInput["visibility"])
          }
          aria-describedby="group-visibility-hint"
        >
          <option value="listed">Listed on the Groups page</option>
          <option value="unlisted">
            Unlisted: reached by link or invitation
          </option>
        </select>
        <p id="group-visibility-hint" className="text-xs text-muted-foreground">
          Unlisted groups do not appear in the list for members without a
          request or invitation; anyone with the link can still open them.
        </p>
      </div>

      <div className="space-y-1.5">
        <Label htmlFor="group-posting">Who may post in the discussion</Label>
        <select
          id="group-posting"
          className={SELECT_CLASS}
          value={postingPolicy}
          onChange={(e) =>
            setPostingPolicy(e.target.value as GroupInput["posting_policy"])
          }
          aria-describedby="group-posting-hint"
        >
          <option value="members">All members</option>
          <option value="leads">Leads and administrators only</option>
        </select>
        <p id="group-posting-hint" className="text-xs text-muted-foreground">
          "Leads only" turns the discussion into an announcement channel;
          members can still read and report.
        </p>
      </div>

      <div className="space-y-1.5">
        <Label htmlFor="group-conduct">Code of conduct</Label>
        <textarea
          id="group-conduct"
          value={conduct}
          maxLength={4000}
          rows={4}
          onChange={(e) => setConduct(e.target.value)}
          aria-describedby="group-conduct-hint"
          className={TEXTAREA_CLASS}
        />
        <p id="group-conduct-hint" className="text-xs text-muted-foreground">
          Optional, at most 4000 characters. Members accept it to join, post and
          answer events.
          {conductChanged &&
            " Saving a change asks every member to accept the new version before they post or answer again."}
        </p>
      </div>

      <label className="flex items-start gap-2 text-sm">
        <Checkbox
          checked={adminOnly}
          onCheckedChange={(v) => setAdminOnly(v === true)}
          className="mt-0.5"
        />
        <span>
          Administrators only
          <span className="block text-xs text-muted-foreground">
            Only administrators can request to join. Members still see the group
            in the list.
          </span>
        </span>
      </label>

      {group && (
        <label className="flex items-start gap-2 text-sm">
          <Checkbox
            checked={archived}
            onCheckedChange={(v) => setArchived(v === true)}
            className="mt-0.5"
          />
          <span>
            Archived
            <span className="block text-xs text-muted-foreground">
              Takes no new requests or approvals and is hidden from members who
              never joined. Current members stay and can still leave.
            </span>
          </span>
        </label>
      )}

      <DialogFooter>
        <Button type="button" variant="outline" onClick={onDone}>
          Cancel
        </Button>
        <Button type="submit" disabled={!valid || busy}>
          {busy && <Loader2 className="h-4 w-4 animate-spin" />}
          {group ? "Save" : "Create group"}
        </Button>
      </DialogFooter>
    </form>
  );
}
