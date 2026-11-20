import { describe, expect, it } from "vitest";
import { signFrappeBody, verifyFrappeSignature } from "../src/modules/webhooks/signature.js";
import { frappeTimeToEpochMs } from "../src/modules/webhooks/frappe-time.js";
import { loadEnv } from "../src/env.js";
import { loadWorkerEnv } from "../src/worker-env.js";
import { retryDelaySec } from "../src/jobs/runner.js";
import { ratingBadge, splitName } from "../src/jobs/handlers.js";
import { LOCAL_DEFAULTS } from "./helpers.js";

const SECRET = "s".repeat(48);

describe("verifyFrappeSignature", () => {
  // Frappe: base64(hmac_sha256(secret, frappe.as_json(data))) — the same bytes it sends.
  const body = Buffer.from('{\n "doctype": "Opportunity",\n "name": "CRM-OPP-1"\n}');
  it("accepts the exact signature, with surrounding whitespace in the header", () => {
    expect(verifyFrappeSignature(body, signFrappeBody(body, SECRET), SECRET)).toBe(true);
    expect(verifyFrappeSignature(body, ` ${signFrappeBody(body, SECRET)} `, SECRET)).toBe(true);
  });
  it("rejects arrays, oversize, wrong key, flipped bit, missing padding", () => {
    const sig = signFrappeBody(body, SECRET);
    expect(verifyFrappeSignature(body, [sig, sig], SECRET)).toBe(false);
    expect(verifyFrappeSignature(body, sig + "A".repeat(200), SECRET)).toBe(false);
    expect(verifyFrappeSignature(body, signFrappeBody(body, SECRET + "!"), SECRET)).toBe(false);
    const flipped = Buffer.from(body);
    flipped[3] = flipped[3]! ^ 1;
    expect(verifyFrappeSignature(flipped, sig, SECRET)).toBe(false);
    expect(verifyFrappeSignature(body, sig.replace(/=+$/, "") + "!", SECRET)).toBe(false);
  });
});

describe("frappeTimeToEpochMs", () => {
  it("reads naive Frappe datetimes in the site's zone", () => {
    expect(frappeTimeToEpochMs("2026-11-06 10:00:00.250000", "Africa/Nairobi")).toBe(Date.UTC(2026, 10, 6, 7, 0, 0, 250));
    expect(frappeTimeToEpochMs("2026-11-06 10:00:00", "UTC")).toBe(Date.UTC(2026, 10, 6, 10));
    expect(frappeTimeToEpochMs("2026-07-01 12:00:00", "Europe/Berlin")).toBe(Date.UTC(2026, 6, 1, 10)); // DST
  });
  it("honours explicit offsets and rejects junk", () => {
    expect(frappeTimeToEpochMs("2026-11-06T10:00:00Z", "Africa/Nairobi")).toBe(Date.UTC(2026, 10, 6, 10));
    expect(frappeTimeToEpochMs("2026-11-06 10:00:00+03:00", "UTC")).toBe(Date.UTC(2026, 10, 6, 7));
    expect(frappeTimeToEpochMs("yesterday", "UTC")).toBeNaN();
    expect(frappeTimeToEpochMs("2026-11-06", "UTC")).toBeNaN();
  });
});

describe("gateway env — webhook settings", () => {
  it("refuses a short webhook secret and an unknown time zone, naming keys not values", () => {
    let message = "";
    try {
      loadEnv({ ...LOCAL_DEFAULTS, ERPNEXT_WEBHOOK_SECRET: "too-short-secret", ERPNEXT_TIME_ZONE: "Mars/Olympus" });
    } catch (e) {
      message = (e as Error).message;
    }
    expect(message).toMatch(/ERPNEXT_WEBHOOK_SECRET/);
    expect(message).toMatch(/ERPNEXT_TIME_ZONE/);
    expect(message).not.toMatch(/too-short-secret/);
  });
  it("leaves the secret optional (routes then answer 503)", () => {
    expect(loadEnv(LOCAL_DEFAULTS).ERPNEXT_WEBHOOK_SECRET).toBeUndefined();
  });
});

describe("worker env", () => {
  const base = {
    DATABASE_URL_WORKER: "postgres://crm_worker:x@127.0.0.1:54322/postgres",
    ERPNEXT_URL: "https://erp.example.com",
    ERPNEXT_API_KEY: "k",
    ERPNEXT_API_SECRET: "s",
  };
  it("accepts a crm_worker URL and https ERPNext", () => {
    expect(loadWorkerEnv(base).ERPNEXT_WRITEBACK_DISABLED).toBe(false);
  });
  it.each(["postgres", "service_role", "api_authenticator"])("refuses to connect as %s", (user) => {
    expect(() => loadWorkerEnv({ ...base, DATABASE_URL_WORKER: `postgres://${user}:x@h/db` })).toThrow(/DATABASE_URL_WORKER/);
  });
  it("refuses plain http for remote ERPNext, and any http in production", () => {
    expect(() => loadWorkerEnv({ ...base, ERPNEXT_URL: "http://erp.example.com" })).toThrow(/ERPNEXT_URL/);
    expect(loadWorkerEnv({ ...base, ERPNEXT_URL: "http://127.0.0.1:8000" }).ERPNEXT_URL).toBe("http://127.0.0.1:8000");
    expect(() => loadWorkerEnv({ ...base, NODE_ENV: "production", ERPNEXT_URL: "http://127.0.0.1:8000" })).toThrow(/https in production/);
  });
  it("IntaSend dispatch needs a secret key; production refuses a test key and the sandbox host", () => {
    const on = { ...base, PAYOUT_DISPATCH: "intasend" };
    expect(() => loadWorkerEnv(on)).toThrow(/INTASEND_SECRET_KEY: required when PAYOUT_DISPATCH=intasend/);
    const testKey = `ISSecretKey_test_${"0".repeat(8)}`;
    expect(loadWorkerEnv({ ...on, INTASEND_SECRET_KEY: testKey }).INTASEND_BASE_URL).toMatch(/sandbox\.intasend\.com/);
    const prod = { ...on, NODE_ENV: "production", INTASEND_BASE_URL: "https://payment.intasend.com/api/v1" };
    let message = "";
    try {
      loadWorkerEnv({ ...prod, INTASEND_SECRET_KEY: testKey });
    } catch (e) {
      message = (e as Error).message;
    }
    expect(message).toMatch(/INTASEND_SECRET_KEY: is a sandbox key/);
    expect(message).not.toContain(testKey);
    expect(() =>
      loadWorkerEnv({ ...prod, INTASEND_SECRET_KEY: "ISSecretKey_live_x", INTASEND_BASE_URL: "https://sandbox.intasend.com/api/v1" }),
    ).toThrow(/INTASEND_BASE_URL: is the sandbox host/);
    expect(loadWorkerEnv({ ...prod, INTASEND_SECRET_KEY: "ISSecretKey_live_x" }).PAYOUT_DISPATCH).toBe("intasend");
  });
  it("does not echo the API secret on errors", () => {
    let message = "";
    try {
      loadWorkerEnv({ ...base, ERPNEXT_API_SECRET: "sup3r-secret-value", ERPNEXT_URL: "nope" });
    } catch (e) {
      message = (e as Error).message;
    }
    expect(message).not.toMatch(/sup3r-secret-value/);
  });
});

describe("job helpers", () => {
  it("backs off exponentially with a 1 h cap", () => {
    expect(retryDelaySec(1)).toBeGreaterThanOrEqual(30);
    expect(retryDelaySec(1)).toBeLessThanOrEqual(36);
    expect(retryDelaySec(20)).toBeLessThanOrEqual(4320);
  });
  it("badges match the Edge Function thresholds", () => {
    expect([0, 50, 250, 1000, 5000, 10000].map(ratingBadge)).toEqual(["Standard", "Bronze", "Silver", "Gold", "Platinum", "Diamond"]);
  });
  it("splits names for Lead/Contact", () => {
    expect(splitName("  Ada   Lovelace King ", "abcdef12-x")).toEqual({ first_name: "Ada", last_name: "Lovelace King" });
    expect(splitName(null, "abcdef12-0000")).toEqual({ first_name: "Cygnite Member", last_name: "abcdef12" });
  });
});
