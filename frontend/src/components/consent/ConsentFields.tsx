// Profile fields and policy consent shared by /signup and /join. Required
// fields carry "*"; the database re-validates everything
// (consent_payload_error in 20261120000000).
import { Link } from "@tanstack/react-router";
import { Checkbox } from "@/components/ui/checkbox";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import {
  POLICY_VERSION,
  consentItems,
  type ConsentKey,
  type ConsentProfile,
} from "@/lib/policies";

export function RequiredMark() {
  return (
    <span className="text-destructive" aria-hidden="true">
      {" "}
      *
    </span>
  );
}

export function ConsentFields({
  source,
  value,
  onChange,
}: {
  source: "signup" | "invitation";
  value: ConsentProfile;
  onChange: (next: ConsentProfile) => void;
}) {
  const set = (patch: Partial<ConsentProfile>) =>
    onChange({ ...value, ...patch });
  const setAccepted = (key: ConsentKey, checked: boolean) =>
    onChange({ ...value, accepted: { ...value.accepted, [key]: checked } });
  const items = consentItems(source);
  const allChecked = items.every((i) => value.accepted[i.key] === true);

  return (
    <div className="space-y-4">
      <div className="space-y-2">
        <Label htmlFor="consent-name">
          Full name
          <RequiredMark />
        </Label>
        <Input
          id="consent-name"
          autoComplete="name"
          required
          aria-required="true"
          maxLength={140}
          value={value.full_name}
          onChange={(e) => set({ full_name: e.target.value })}
          placeholder="As on your national ID"
        />
      </div>
      <div className="grid gap-3 sm:grid-cols-2">
        <div className="space-y-2">
          <Label htmlFor="consent-phone">Phone (optional)</Label>
          <Input
            id="consent-phone"
            type="tel"
            autoComplete="tel"
            maxLength={20}
            value={value.phone ?? ""}
            onChange={(e) => set({ phone: e.target.value })}
            placeholder="+254 7XX XXX XXX"
          />
        </div>
        <div className="space-y-2">
          <Label htmlFor="consent-org">Organisation (optional)</Label>
          <Input
            id="consent-org"
            autoComplete="organization"
            maxLength={140}
            value={value.organisation ?? ""}
            onChange={(e) => set({ organisation: e.target.value })}
          />
        </div>
      </div>

      <fieldset className="space-y-3 rounded-lg border p-3">
        <legend className="px-1 text-sm font-medium">
          Policies (version {POLICY_VERSION})
          <RequiredMark />
        </legend>
        <p className="text-xs text-muted-foreground">
          Read the full texts on the{" "}
          <Link
            to="/policies"
            target="_blank"
            className="underline underline-offset-2"
          >
            policies page
          </Link>{" "}
          (opens in a new tab).
        </p>
        <label className="flex items-start gap-2 text-sm font-medium">
          <Checkbox
            checked={allChecked}
            onCheckedChange={(c) =>
              onChange({
                ...value,
                accepted: Object.fromEntries(
                  items.map((i) => [i.key, c === true]),
                ),
              })
            }
            className="mt-0.5"
          />
          Accept all required items
        </label>
        {items.map((item) => (
          <label key={item.key} className="flex items-start gap-2 text-sm">
            <Checkbox
              checked={value.accepted[item.key] === true}
              onCheckedChange={(c) => setAccepted(item.key, c === true)}
              aria-required="true"
              className="mt-0.5"
            />
            <span>
              {item.label}
              <RequiredMark />
              {item.doc && (
                <>
                  {" "}
                  <Link
                    to="/policies"
                    hash={item.doc}
                    target="_blank"
                    className="text-xs text-primary underline underline-offset-2"
                  >
                    read
                  </Link>
                </>
              )}
            </span>
          </label>
        ))}
      </fieldset>

      <label className="flex items-start gap-2 text-sm">
        <Checkbox
          checked={value.marketing_email}
          onCheckedChange={(c) => set({ marketing_email: c === true })}
          className="mt-0.5"
        />
        <span>
          Send me occasional product updates by e-mail (optional; you can stop
          them at any time)
        </span>
      </label>
    </div>
  );
}
