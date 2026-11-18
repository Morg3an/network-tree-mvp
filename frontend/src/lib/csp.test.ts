import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import {
  buildCsp,
  createNonce,
  originOf,
  themeScriptHash,
  withSecurityHeaders,
} from "./csp";
import { THEME_INIT_SCRIPT } from "./theme-script";

const directives = (csp: string) =>
  new Map(
    csp.split(";").map((d) => {
      const [name = "", ...values] = d.trim().split(/\s+/);
      return [name, values] as const;
    }),
  );

describe("buildCsp", () => {
  const csp = buildCsp({
    nonce: "abcDEF123+/=",
    themeHash: "HASH",
    supabaseUrl: "http://127.0.0.1:54321/rest/v1",
    connectOrigins: [
      "https://api.example.com/v1",
      undefined,
      "not a url",
      "javascript:alert(1)",
    ],
  });
  const d = directives(csp);

  it("allows scripts only from self, the nonce and the theme hash", () => {
    expect(d.get("script-src")).toEqual([
      "'self'",
      "'nonce-abcDEF123+/='",
      "'sha256-HASH'",
    ]);
    expect(csp).not.toContain("unsafe-eval");
    expect(d.get("script-src")?.join(" ")).not.toContain("unsafe-inline");
    expect(d.get("script-src-attr")).toEqual(["'none'"]);
  });

  it("connects only to self, GoTrue and the gateway origin", () => {
    expect(d.get("connect-src")).toEqual([
      "'self'",
      "http://127.0.0.1:54321/auth/v1/",
      "https://api.example.com",
    ]);
  });

  it("locks framing, plugins, base and forms", () => {
    expect(d.get("frame-ancestors")).toEqual(["'none'"]);
    expect(d.get("object-src")).toEqual(["'none'"]);
    expect(d.get("base-uri")).toEqual(["'self'"]);
    expect(d.get("form-action")).toEqual(["'self'"]);
    expect(d.get("default-src")).toEqual(["'self'"]);
  });

  it("refuses a nonce that could inject a directive", () => {
    expect(() =>
      buildCsp({
        nonce: "x'; script-src *",
        themeHash: "h",
        supabaseUrl: undefined,
        connectOrigins: [],
      }),
    ).toThrow();
  });
});

describe("helpers", () => {
  it("nonces are random base64 of 16 bytes", () => {
    const a = createNonce();
    expect(a).toMatch(/^[A-Za-z0-9+/]{22}==$/);
    expect(createNonce()).not.toBe(a);
  });

  it("the theme hash is sha256 of the exact inline script", async () => {
    const expected = createHash("sha256")
      .update(THEME_INIT_SCRIPT)
      .digest("base64");
    expect(await themeScriptHash()).toBe(expected);
  });

  it("originOf keeps http(s) origins only", () => {
    expect(originOf(" https://a.b/c?d ")).toBe("https://a.b");
    expect(originOf("ftp://a.b")).toBeUndefined();
    expect(originOf("")).toBeUndefined();
  });
});

describe("withSecurityHeaders", () => {
  it("puts the CSP on HTML and HSTS only over https", () => {
    const html = withSecurityHeaders(
      new Response("<p>x</p>", {
        headers: {
          "content-type": "text/html; charset=utf-8",
          "x-powered-by": "h3",
        },
      }),
      { csp: "default-src 'self'", https: true },
    );
    expect(html.headers.get("content-security-policy")).toBe(
      "default-src 'self'",
    );
    expect(html.headers.get("strict-transport-security")).toContain("max-age=");
    expect(html.headers.get("x-frame-options")).toBe("DENY");
    expect(html.headers.get("x-content-type-options")).toBe("nosniff");
    expect(html.headers.get("x-powered-by")).toBeNull();

    const json = withSecurityHeaders(
      new Response("{}", {
        status: 201,
        headers: { "content-type": "application/json" },
      }),
      { csp: "default-src 'self'", https: false },
    );
    expect(json.status).toBe(201);
    expect(json.headers.get("content-security-policy")).toBeNull();
    expect(json.headers.get("strict-transport-security")).toBeNull();
    expect(json.headers.get("referrer-policy")).toBe(
      "strict-origin-when-cross-origin",
    );
  });
});
