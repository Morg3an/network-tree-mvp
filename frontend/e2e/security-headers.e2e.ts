import { expect, test } from "@playwright/test";
import { GATEWAY_ORIGIN, SUPABASE_ORIGIN, record } from "./helpers";

const nonceOf = (csp: string) => /'nonce-([A-Za-z0-9+/=]+)'/.exec(csp)?.[1];

test("HTML responses carry the CSP and the security headers", async ({
  request,
}) => {
  const res = await request.get("/auth");
  expect(res.status()).toBe(200);
  const h = res.headers();
  const csp = h["content-security-policy"] ?? "";
  expect(csp).toContain("default-src 'self'");
  expect(csp).toMatch(/script-src 'self' 'nonce-[A-Za-z0-9+/=]+' 'sha256-/);
  expect(csp).not.toMatch(/script-src[^;]*'unsafe-(inline|eval)'/);
  expect(csp).toContain("frame-ancestors 'none'");
  expect(csp).toContain("object-src 'none'");
  // Phase 6: Supabase is reachable for GoTrue only (path-scoped source).
  const connect = /connect-src ([^;]*)/.exec(csp)?.[1]?.split(" ") ?? [];
  expect(connect).toContain(`${SUPABASE_ORIGIN}/auth/v1/`);
  expect(connect).not.toContain(SUPABASE_ORIGIN);
  expect(connect).toContain(GATEWAY_ORIGIN);
  expect(h["x-frame-options"]).toBe("DENY");
  expect(h["x-content-type-options"]).toBe("nosniff");
  expect(h["referrer-policy"]).toBe("strict-origin-when-cross-origin");
  expect(h["cross-origin-opener-policy"]).toBe("same-origin");
  expect(h["permissions-policy"]).toContain("camera=()");

  const again = await request.get("/auth");
  expect(nonceOf(again.headers()["content-security-policy"] ?? "")).not.toBe(
    nonceOf(csp),
  );
});

test("static files carry the security headers (nitro.config.ts route rule)", async ({
  request,
}) => {
  const html = await (await request.get("/auth")).text();
  const asset = /(?:src|href)="(\/assets\/[^"]+\.js)"/.exec(html)?.[1];
  expect(asset).toBeTruthy();
  for (const path of [asset ?? "", "/robots.txt"]) {
    const res = await request.get(path);
    expect(res.status(), path).toBe(200);
    const h = res.headers();
    expect(h["x-content-type-options"], path).toBe("nosniff");
    expect(h["cross-origin-resource-policy"], path).toBe("same-origin");
    expect(h["x-frame-options"], path).toBe("DENY");
    expect(h["permissions-policy"], path).toContain("camera=()");
    expect(h["strict-transport-security"], path).toContain("max-age=31536000");
  }
});

test("every script carries the nonce, the page hydrates, no violations", async ({
  context,
  page,
}) => {
  const rec = await record(context, page);
  const res = await page.goto("/auth");
  const nonce = nonceOf(res?.headers()["content-security-policy"] ?? "");
  expect(nonce).toBeTruthy();

  await expect(page.locator('meta[property="csp-nonce"]')).toHaveAttribute(
    "content",
    nonce ?? "",
  );
  const scripts = await page.locator("script").evaluateAll((els) =>
    els.map((s) => ({
      nonce: (s as HTMLScriptElement).nonce,
      text: s.textContent ?? "",
    })),
  );
  for (const s of scripts) {
    if (s.nonce !== nonce)
      expect(s.text).toContain("localStorage.getItem('theme')");
  }

  // Hydration: Radix tabs switch only once React has attached its handlers.
  const magic = page.getByRole("tab", { name: "Magic Link" });
  await magic.click();
  await expect(magic).toHaveAttribute("aria-selected", "true");
  await expect(page.locator("#password-email")).toHaveCount(0);

  await page.waitForLoadState("networkidle");
  expect(await rec.violations()).toEqual([]);
  expect(rec.pageErrors).toEqual([]);
});

test("the CSP is enforced: an injected inline script does not run", async ({
  context,
  page,
}) => {
  const rec = await record(context, page);
  await page.goto("/auth");
  await page.evaluate(() => {
    const s = document.createElement("script");
    s.textContent = "window.__injected = true";
    document.body.appendChild(s);
    const img = document.createElement("img");
    img.setAttribute("onerror", "window.__attr = true");
    img.src = "data:,x";
    document.body.appendChild(img);
  });
  await page.waitForTimeout(300);
  expect(
    await page.evaluate(
      () => (window as unknown as { __injected?: boolean }).__injected,
    ),
  ).toBeUndefined();
  expect(
    await page.evaluate(
      () => (window as unknown as { __attr?: boolean }).__attr,
    ),
  ).toBeUndefined();
  const v = await rec.violations();
  expect(v.some((x) => x.startsWith("script-src"))).toBe(true);
});
