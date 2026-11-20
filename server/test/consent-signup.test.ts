// Migration 20261120000000 and src/security/password.ts: consent at signup
// (GoTrue user metadata → member + member_consent rows through the
// confirmation trigger), and the gateway's password pre-check
// (POST /v1/password-check) against an in-process HIBP range stand-in.
import { createHash, randomUUID } from "node:crypto";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import type pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { ANON_KEY, adminPool, makeApp, testEnv, type TestApp } from "./helpers.js";
import { createPasswordPolicy } from "../src/security/password.js";

const accepted = { terms: true, privacy: true, reward_rules: true, acceptable_use: true, age_18: true };
const signupPayload = (over: Record<string, unknown> = {}) => ({
  policy_version: "2026-11-20",
  full_name: "Signup Tester",
  phone: "+254 700 000 000",
  accepted,
  marketing_email: false,
  ...over,
});

let admin: pg.Pool;
let hibp: Server;
let hibpUrl: string;
let hibpHits = 0;
const BREACHED = `Breached-${randomUUID()}`;

beforeAll(async () => {
  admin = adminPool();
  const sha = createHash("sha1").update(BREACHED).digest("hex").toUpperCase();
  hibp = createServer((req, res) => {
    hibpHits += 1;
    const prefix = (req.url ?? "").split("/").pop() ?? "";
    const rows = ["0000000000000000000000000000000000A:0"]; // a padding row
    if (prefix === sha.slice(0, 5)) rows.push(`${sha.slice(5)}:42`);
    res.writeHead(200, { "content-type": "text/plain" });
    res.end(rows.join("\r\n"));
  });
  await new Promise<void>((r) => hibp.listen(0, "127.0.0.1", r));
  hibpUrl = `http://127.0.0.1:${(hibp.address() as AddressInfo).port}/range/`;
});

afterAll(async () => {
  await admin.end();
  await new Promise<void>((r) => hibp.close(() => r()));
});

async function signUp(email: string, data: Record<string, unknown>): Promise<Response> {
  return fetch(`${testEnv().SUPABASE_URL}/auth/v1/signup`, {
    method: "POST",
    headers: { apikey: ANON_KEY, "content-type": "application/json" },
    body: JSON.stringify({ email, password: `Pw-${randomUUID()}`, data }),
  });
}

async function memberFor(email: string) {
  const { rows } = await admin.query<{ id: string; status: string; metadata: Record<string, unknown> }>(
    "select m.id, m.status, m.metadata from public.member m join auth.users u on u.id = m.auth_id where u.email = $1",
    [email],
  );
  return rows[0];
}

describe("signup consent (GoTrue metadata → member_consent)", () => {
  it("a valid consent payload creates a pending member with the profile and one row per policy", async () => {
    const email = `signup-${randomUUID().slice(0, 8)}@test.internal`;
    const res = await signUp(email, { full_name: "Signup Tester", signup: signupPayload({ marketing_email: true }) });
    expect(res.status, await res.clone().text()).toBe(200);
    const m = await memberFor(email);
    expect(m).toMatchObject({ status: "pending" });
    expect(m!.metadata).toMatchObject({ email, joined_via: "signup", full_name: "Signup Tester", phone: "+254 700 000 000" });
    const { rows } = await admin.query<{ policy: string; accepted: boolean; source: string }>(
      "select policy, accepted, source from public.member_consent where member_id = $1 order by policy",
      [m!.id],
    );
    expect(rows.map((r) => `${r.policy}:${r.accepted}:${r.source}`)).toEqual([
      "acceptable_use:true:signup", "age_18:true:signup", "marketing_email:true:signup",
      "privacy:true:signup", "reward_rules:true:signup", "terms:true:signup",
    ]);
  });

  it("fails closed: no consent, a missing required policy or a stale version creates no member", async () => {
    for (const data of [
      { full_name: "No Consent" },
      { signup: signupPayload({ accepted: { ...accepted, privacy: false } }) },
      { signup: signupPayload({ policy_version: "2025-01-01" }) },
      { signup: signupPayload({ full_name: "x" }) },
      { signup: signupPayload({ phone: "call me" }) },
      { signup: signupPayload({ marketing_email: "yes" }) },
    ]) {
      const email = `signup-${randomUUID().slice(0, 8)}@test.internal`;
      const res = await signUp(email, data);
      expect(res.status, JSON.stringify(data)).toBe(200); // the auth account exists; no member row
      expect(await memberFor(email), JSON.stringify(data)).toBeUndefined();
    }
  });

  it("member_consent is readable by its owner only, and never writable by clients", async () => {
    const { rows } = await admin.query<{ grantee: string; privilege_type: string }>(
      `select grantee, privilege_type from information_schema.role_table_grants
        where table_schema = 'public' and table_name = 'member_consent' and grantee in ('anon','authenticated')`,
    );
    expect(rows).toEqual([{ grantee: "authenticated", privilege_type: "SELECT" }]);
  });
});

describe("POST /v1/password-check", () => {
  let t: TestApp;
  beforeAll(async () => {
    t = await makeApp({ env: { PASSWORD_BREACH_CHECK: "hibp", HIBP_RANGE_URL: hibpUrl } });
  });
  afterAll(async () => {
    await t.close();
  });
  const check = (password: unknown) =>
    t.app.inject({ method: "POST", url: "/v1/password-check", payload: { password } as Record<string, unknown> });

  it("reports length, common and breached passwords; a clean one passes the breach check", async () => {
    expect((await check("short")).json().data).toMatchObject({ ok: false, reason: "too_short", message: "Use at least 12 characters." });
    expect((await check("é".repeat(37))).json().data).toMatchObject({ ok: false, reason: "too_long" });
    for (const p of ["Password1234!", "aaaaaaaaaaaaaa", "abcdefghijklmn", "Networktree2026"]) {
      expect((await check(p)).json().data, p).toMatchObject({ ok: false, reason: "common" });
    }
    const before = hibpHits;
    expect((await check(BREACHED)).json().data).toMatchObject({ ok: false, reason: "breached" });
    expect((await check(`Clean-${randomUUID()}`)).json().data).toEqual({ ok: true, breach_check: "passed" });
    expect(hibpHits - before).toBe(2);
  });

  it("400 for a missing or oversized password; the route is public", async () => {
    expect((await check(undefined)).statusCode).toBe(400);
    expect((await check("x".repeat(257))).statusCode).toBe(400);
    expect((await t.app.inject({ method: "POST", url: "/v1/password-check", payload: { password: "a", extra: 1 } })).statusCode).toBe(400);
  });

  it("join/redeem refuses a breached password with 422 weak_password before touching the invitation", async () => {
    const res = await t.app.inject({
      method: "POST",
      url: "/v1/join/redeem",
      payload: { token: "x".repeat(43), password: BREACHED, profile: { policy_version: "2026-11-20", full_name: "X Y", accepted: { ...accepted, invitation_notice: true } } },
    });
    expect(res.statusCode).toBe(422);
    expect(res.json().error.code).toBe("weak_password");
  });
});

describe("password policy units", () => {
  it("fails open when the breach API is unreachable, and only the 5-char prefix leaves the process", async () => {
    const seen: string[] = [];
    const down = createPasswordPolicy({
      mode: "hibp",
      rangeUrl: "https://hibp.invalid/range/",
      fetchImpl: (async (url: string) => {
        seen.push(url);
        throw new Error("offline");
      }) as unknown as typeof fetch,
    });
    const pw = `Clean-${randomUUID()}`;
    expect(await down(pw)).toEqual({ ok: true, breach_check: "unavailable" });
    expect(seen).toHaveLength(1);
    expect(seen[0]).toBe(`https://hibp.invalid/range/${createHash("sha1").update(pw).digest("hex").toUpperCase().slice(0, 5)}`);
    const off = createPasswordPolicy({ mode: "disabled", rangeUrl: "https://hibp.invalid/range/" });
    expect(await off(pw)).toEqual({ ok: true, breach_check: "disabled" });
  });
});
