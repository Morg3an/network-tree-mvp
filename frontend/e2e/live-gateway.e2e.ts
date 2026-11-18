// Live smoke (opt-in: E2E_LIVE=1). Needs the local Supabase stack and the
// built gateway on E2E_API_URL (default 127.0.0.1:8788) with the frontend
// origin in its CORS_ORIGINS. Data goes through `/v1`; Supabase is used for
// GoTrue only (`/auth/v1`), never PostgREST or Edge Functions.
import { expect, test } from "@playwright/test";
import {
  ADMIN1,
  GATEWAY_ORIGIN,
  PARTNER,
  SUPABASE_ORIGIN,
  record,
  signIn,
  visit,
} from "./helpers";

test.skip(
  !process.env["E2E_LIVE"],
  "set E2E_LIVE=1 to run against the local stack",
);

// Phase 6: the runtime mock switch is ON and must be ignored by a live build.
test.beforeEach(async ({ context }) => {
  await context.addInitScript(() => {
    localStorage.setItem("use_mock_data", "true");
  });
});

for (const [who, email, pages] of [
  [
    "partner",
    PARTNER,
    [
      "/dashboard",
      "/rewards",
      "/my-network",
      "/value-events",
      "/invitations",
      "/groups",
      "/propose-event",
      "/settings",
    ],
  ],
  [
    "admin1",
    ADMIN1,
    [
      "/dashboard",
      "/members",
      "/global-network",
      "/value-events",
      "/confirm-event",
      "/groups",
      "/rewards",
    ],
  ],
] as const) {
  test(`live as ${who}: data via the gateway, GoTrue only on Supabase`, async ({
    context,
    page,
  }) => {
    const rec = await record(context, page);
    const statuses: Array<[string, number]> = [];
    page.on("response", (r) => {
      if (r.url().startsWith(`${GATEWAY_ORIGIN}/v1/`))
        statuses.push([r.url(), r.status()]);
    });
    await signIn(page, email);
    for (const path of pages) {
      await visit(page, path);
      await expect(page).not.toHaveURL(/\/auth/);
    }

    const supabase = rec.urls.filter((u) => u.startsWith(SUPABASE_ORIGIN));
    expect(supabase.length).toBeGreaterThan(0);
    expect(
      supabase.filter((u) => !u.startsWith(`${SUPABASE_ORIGIN}/auth/v1/`)),
    ).toEqual([]);
    expect(statuses.length).toBeGreaterThan(0);
    // No 4xx at all: a 404 here is usually the admin-route mask, i.e. a
    // member's page calling an admin-only route.
    expect(statuses.filter(([, s]) => s >= 400)).toEqual([]);
    if (who === "partner") {
      expect(statuses.filter(([u]) => /\/v1\/admin\//.test(u))).toEqual([]);
    }
    expect(statuses.some(([u]) => u.includes("/v1/me"))).toBe(true);
    expect(await rec.violations()).toEqual([]);
  });
}
