import type { BrowserContext, Page } from "@playwright/test";

/** Origins the mock mode must never reach (overridable for other stacks). */
export const SUPABASE_ORIGIN = new URL(
  process.env["E2E_SUPABASE_URL"] ?? "http://127.0.0.1:54321",
).origin;
export const GATEWAY_ORIGIN = new URL(
  process.env["E2E_API_URL"] ?? "http://127.0.0.1:8788",
).origin;

export const PASSWORD = "Password123!";
export const PARTNER = "partner@networktree.io";
export const ADMIN1 = "admin1@networktree.io";

export interface Recorder {
  urls: string[];
  violations: () => Promise<string[]>;
  pageErrors: string[];
}

/**
 * Records every request of the context (pages, workers, prefetches) and
 * every CSP violation the page reports.
 */
export async function record(
  context: BrowserContext,
  page: Page,
): Promise<Recorder> {
  const urls: string[] = [];
  const pageErrors: string[] = [];
  const consoleCsp: string[] = [];
  context.on("request", (req) => urls.push(req.url()));
  page.on("pageerror", (err) => pageErrors.push(err.message));
  page.on("console", (msg) => {
    if (/Content Security Policy/i.test(msg.text()))
      consoleCsp.push(msg.text());
  });
  await context.addInitScript(() => {
    const w = window as unknown as { __cspViolations?: string[] };
    w.__cspViolations = [];
    document.addEventListener("securitypolicyviolation", (e) => {
      w.__cspViolations?.push(`${e.violatedDirective} ${e.blockedURI}`);
    });
  });
  return {
    urls,
    pageErrors,
    violations: async () => {
      const fromPage = await page
        .evaluate(
          () =>
            (window as unknown as { __cspViolations?: string[] })
              .__cspViolations ?? [],
        )
        .catch(() => [] as string[]);
      return [...fromPage, ...consoleCsp];
    },
  };
}

export async function signIn(page: Page, email: string) {
  await page.goto("/auth");
  await page.locator("#password-email").fill(email);
  await page.locator("#password-input").fill(PASSWORD);
  await page.getByRole("button", { name: "Sign in with Password" }).click();
  await page.waitForURL(/\/dashboard/, { timeout: 20_000 });
}

export async function visit(page: Page, path: string) {
  await page.goto(path);
  await page.waitForLoadState("networkidle");
}
