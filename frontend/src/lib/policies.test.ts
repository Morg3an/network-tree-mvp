import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import {
  POLICY_VERSION,
  consentItems,
  consentProfileError,
  type ConsentProfile,
} from "./policies";

const MIGRATIONS = join(
  fileURLToPath(new URL("../../../", import.meta.url)),
  "supabase",
  "migrations",
);

/** The last definition of consent_policy_version() across the migrations. */
function sqlPolicyVersion(): string | null {
  let version: string | null = null;
  for (const f of readdirSync(MIGRATIONS)
    .filter((x) => x.endsWith(".sql"))
    .sort()) {
    const sql = readFileSync(join(MIGRATIONS, f), "utf8");
    const re =
      /FUNCTION public\.consent_policy_version\(\)[\s\S]*?SELECT '(\d{4}-\d{2}-\d{2})'/g;
    for (const m of sql.matchAll(re)) version = m[1] ?? version;
  }
  return version;
}

const ok = (over: Partial<ConsentProfile> = {}): ConsentProfile => ({
  policy_version: POLICY_VERSION,
  full_name: "Test Joiner",
  accepted: {
    terms: true,
    privacy: true,
    reward_rules: true,
    acceptable_use: true,
    age_18: true,
    invitation_notice: true,
  },
  marketing_email: false,
  ...over,
});

describe("policies", () => {
  it("POLICY_VERSION equals consent_policy_version() in the migrations", () => {
    expect(sqlPolicyVersion()).toBe(POLICY_VERSION);
  });

  it("invitations require the invitation notice; signups do not", () => {
    expect(consentItems("signup").map((i) => i.key)).not.toContain(
      "invitation_notice",
    );
    expect(consentItems("invitation").map((i) => i.key)).toContain(
      "invitation_notice",
    );
    const noNotice = ok({
      accepted: { ...ok().accepted, invitation_notice: false },
    });
    expect(consentProfileError(noNotice, "signup")).toBeNull();
    expect(consentProfileError(noNotice, "invitation")).toBe(
      "Accept every required policy (marked *) to continue",
    );
  });

  it("mirrors the database messages", () => {
    expect(consentProfileError(ok(), "invitation")).toBeNull();
    expect(
      consentProfileError(ok({ policy_version: "2020-01-01" }), "signup"),
    ).toMatch(/^The policies changed/);
    expect(consentProfileError(ok({ full_name: " x " }), "signup")).toBe(
      "Enter your full name (2 to 140 characters)",
    );
    expect(consentProfileError(ok({ phone: "abc" }), "signup")).toBe(
      "Enter a valid phone number, or leave it empty",
    );
    expect(
      consentProfileError(ok({ phone: "+254 712 345678" }), "signup"),
    ).toBeNull();
    expect(
      consentProfileError(ok({ organisation: "o".repeat(141) }), "signup"),
    ).toBe("Organisation must be at most 140 characters");
  });
});
