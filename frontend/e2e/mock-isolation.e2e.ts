// Phase 6 (owner, 2026-11-13): the mock engine exists only in the dev server and
// in VITE_USE_MOCK_DATA=true builds. A LIVE build must ignore the runtime switch
// `localStorage.use_mock_data = "true"`: no mock UI, no mock engine (its modules
// are stubs that throw, so reaching one would be a page error), and the only
// foreign requests allowed are GoTrue's `/auth/v1/` and the gateway's `/v1/`.
// The live specs (live-gateway.e2e.ts) also run with the switch on.
import { expect, test } from "@playwright/test";
import { GATEWAY_ORIGIN, SUPABASE_ORIGIN, record, visit } from "./helpers";

test.beforeEach(async ({ context }) => {
  await context.addInitScript(() => {
    localStorage.setItem("use_mock_data", "true");
  });
});

test("live build: the auth page has no demo tooling", async ({
  context,
  page,
}) => {
  const rec = await record(context, page);
  await visit(page, "/auth");
  await expect(page.locator("#password-email")).toBeVisible();
  await expect(page.getByText("Demo Personas")).toHaveCount(0);
  await expect(page.getByText("Mock Engine Active")).toHaveCount(0);
  expect(rec.pageErrors).toEqual([]);
  expect(await rec.violations()).toEqual([]);
});

test("live build: use_mock_data is ignored, no mock session, no foreign data path", async ({
  context,
  page,
  baseURL,
}) => {
  const rec = await record(context, page);
  for (const path of ["/dashboard", "/rewards", "/members", "/value-events"]) {
    await visit(page, path);
    // No mock persona signs anyone in: every protected page sends you to /auth.
    await expect(page).toHaveURL(/\/auth/);
  }

  const own = new URL(baseURL ?? "").origin;
  const foreign = rec.urls.filter((u) => {
    if (u.startsWith("data:") || u.startsWith("blob:")) return false;
    if (new URL(u).origin === own) return false;
    if (u.startsWith(`${SUPABASE_ORIGIN}/auth/v1/`)) return false;
    if (u.startsWith(`${GATEWAY_ORIGIN}/v1/`)) return false;
    return true;
  });
  expect(foreign).toEqual([]);
  expect(rec.pageErrors).toEqual([]);
  expect(await rec.violations()).toEqual([]);
});
