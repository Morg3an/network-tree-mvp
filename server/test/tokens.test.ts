import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { webcrypto } from "node:crypto";
import { createLocalJWKSet, exportJWK, generateKeyPair, SignJWT, type JWK } from "jose";
import { createAuthenticator } from "../src/plugins/auth.js";
import { ANON_KEY, LOCAL_SERVICE_ROLE_KEY, makeApp, PERSONAS, testEnv, type TestApp } from "./helpers.js";

/**
 * Phase 2 negative token suite (plan §5, risk R6). The app under test trusts
 * one locally generated ES256 key (kid "test-kid"), so every claim and header
 * variation can be minted. /v1/me is DB-backed: a 200 proves the harness
 * itself accepts a correct token.
 */
type CryptoKey = webcrypto.CryptoKey;

const env = testEnv();
const ISS = env.JWT_ISSUER;
const SUB = PERSONAS.partner.authId;

let t: TestApp;
let trusted: CryptoKey;
let publicJwk: JWK;
let otherKey: CryptoKey;

beforeAll(async () => {
  const pair = await generateKeyPair("ES256", { extractable: true });
  trusted = pair.privateKey as CryptoKey;
  publicJwk = { ...(await exportJWK(pair.publicKey)), kid: "test-kid", alg: "ES256", use: "sig" };
  otherKey = (await generateKeyPair("ES256")).privateKey as CryptoKey;
  const jwks = createLocalJWKSet({ keys: [publicJwk] });
  t = await makeApp({ auth: createAuthenticator(env, jwks) });
});
afterAll(async () => {
  await t.close();
});

const now = () => Math.floor(Date.now() / 1000);
const baseClaims = () => ({ sub: SUB, role: "authenticated", aud: "authenticated", iss: ISS, iat: now(), exp: now() + 300 });

async function mint(
  claims: Record<string, unknown> = baseClaims(),
  { key = trusted, kid = "test-kid", alg = "ES256" }: { key?: CryptoKey | Uint8Array; kid?: string; alg?: string } = {},
): Promise<string> {
  return new SignJWT(claims).setProtectedHeader({ alg, kid, typ: "JWT" }).sign(key);
}

const b64url = (v: unknown) => Buffer.from(JSON.stringify(v)).toString("base64url");

async function status(authorization: string | undefined, url = "/v1/me"): Promise<number> {
  const res = await t.app.inject({ method: "GET", url, headers: authorization ? { authorization } : {} });
  return res.statusCode;
}

describe("accepted", () => {
  it("a correctly signed user token → 200", async () => {
    expect(await status(`Bearer ${await mint()}`)).toBe(200);
  });

  it("the auth scheme is case-insensitive (RFC 7235)", async () => {
    expect(await status(`bearer ${await mint()}`)).toBe(200);
  });
});

describe("rejected with 401", () => {
  const cases: Array<[string, () => Promise<string | undefined>]> = [
    ["no Authorization header", async () => undefined],
    ["Basic scheme", async () => `Basic ${Buffer.from("a:b").toString("base64")}`],
    ["alg: none (unsigned)", async () => `Bearer ${b64url({ alg: "none", typ: "JWT" })}.${b64url(baseClaims())}.`],
    [
      "alg: none with a junk signature",
      async () => `Bearer ${b64url({ alg: "none", typ: "JWT", kid: "test-kid" })}.${b64url(baseClaims())}.AAAA`,
    ],
    [
      "algorithm confusion: HS256 keyed with the public JWK",
      async () => `Bearer ${await mint(baseClaims(), { key: new TextEncoder().encode(JSON.stringify(publicJwk)), alg: "HS256" })}`,
    ],
    [
      "algorithm confusion: HS256 keyed with the public x coordinate",
      async () => `Bearer ${await mint(baseClaims(), { key: new TextEncoder().encode(String(publicJwk.x)), alg: "HS256" })}`,
    ],
    ["wrong issuer", async () => `Bearer ${await mint({ ...baseClaims(), iss: "https://evil.example/auth/v1" })}`],
    ["wrong audience", async () => `Bearer ${await mint({ ...baseClaims(), aud: "anon" })}`],
    ["expired", async () => `Bearer ${await mint({ ...baseClaims(), iat: now() - 600, exp: now() - 60 })}`],
    ["not yet valid (nbf in the future)", async () => `Bearer ${await mint({ ...baseClaims(), nbf: now() + 600 })}`],
    ["missing exp", async () => {
      const { exp: _e, ...c } = baseClaims();
      return `Bearer ${await mint(c)}`;
    }],
    ["missing sub", async () => {
      const { sub: _s, ...c } = baseClaims();
      return `Bearer ${await mint(c)}`;
    }],
    ["missing role", async () => {
      const { role: _r, ...c } = baseClaims();
      return `Bearer ${await mint(c)}`;
    }],
    ["non-uuid sub", async () => `Bearer ${await mint({ ...baseClaims(), sub: "admin" })}`],
    ["role anon", async () => `Bearer ${await mint({ ...baseClaims(), role: "anon" })}`],
    ["role service_role", async () => `Bearer ${await mint({ ...baseClaims(), role: "service_role" })}`],
    ["role postgres", async () => `Bearer ${await mint({ ...baseClaims(), role: "postgres" })}`],
    ["anonymous sign-in", async () => `Bearer ${await mint({ ...baseClaims(), is_anonymous: true })}`],
    ["unknown kid", async () => `Bearer ${await mint(baseClaims(), { kid: "rotated-away" })}`],
    ["trusted kid, signed by a different key", async () => `Bearer ${await mint(baseClaims(), { key: otherKey })}`],
    ["oversized token", async () => `Bearer ${"a".repeat(6000)}.${"b".repeat(3000)}.c`],
    ["token with trailing garbage", async () => `Bearer ${await mint()} extra`],
  ];

  it.each(cases)("%s", async (_label, make) => {
    expect(await status(await make())).toBe(401);
  });

  it("rejected tokens get a generic body and a WWW-Authenticate challenge", async () => {
    const res = await t.app.inject({
      method: "GET",
      url: "/v1/me",
      headers: { authorization: `Bearer ${await mint({ ...baseClaims(), aud: "anon" })}` },
    });
    expect(res.headers["www-authenticate"]).toBe('Bearer error="invalid_token"');
    expect(res.json()).toEqual({
      error: { code: "unauthorized", message: "Authentication required", request_id: res.headers["x-request-id"] },
    });
  });

  it("an access_token query parameter is never read", async () => {
    const res = await t.app.inject({ method: "GET", url: `/v1/me?access_token=${await mint()}` });
    expect(res.statusCode).toBe(401);
  });
});

describe("real stack keys (remote JWKS authenticator)", () => {
  let real: TestApp;
  beforeAll(async () => {
    real = await makeApp();
  });
  afterAll(async () => {
    await real.close();
  });

  it.each([
    ["anon key", ANON_KEY],
    ["service_role key", LOCAL_SERVICE_ROLE_KEY],
  ])("the project's %s is refused on user routes", async (_label, key) => {
    const res = await real.app.inject({ method: "GET", url: "/v1/me", headers: { authorization: `Bearer ${key}` } });
    expect(res.statusCode).toBe(401);
    const admin = await real.app.inject({ method: "GET", url: "/v1/members", headers: { authorization: `Bearer ${key}` } });
    expect(admin.statusCode).toBe(401);
  });
});
