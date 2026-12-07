import { describe, expect, it } from "vitest";
import { loadEnv } from "../src/env.js";
import { LOCAL_DEFAULTS } from "./helpers.js";

const base = { ...LOCAL_DEFAULTS };

describe("loadEnv", () => {
  it("accepts the local configuration and derives issuer + JWKS", () => {
    const env = loadEnv(base);
    expect(env.JWT_ISSUER).toBe("http://127.0.0.1:54321/auth/v1");
    expect(env.JWKS_URL).toBe("http://127.0.0.1:54321/auth/v1/.well-known/jwks.json");
    expect(env.CORS_ORIGINS).toEqual(["http://localhost:8080"]);
  });

  it.each(["postgres", "service_role", "supabase_admin", "authenticator"])(
    "refuses to connect the API pool as %s",
    (user) => {
      expect(() =>
        loadEnv({ ...base, DATABASE_URL_API: `postgres://${user}:x@127.0.0.1:54322/postgres` }),
      ).toThrow(/DATABASE_URL_API: must not connect as/);
    },
  );

  it("requires each pool to use its own role", () => {
    expect(() =>
      loadEnv({ ...base, DATABASE_URL_INGEST: "postgres://api_authenticator:x@127.0.0.1:54322/postgres" }),
    ).toThrow(/DATABASE_URL_INGEST: must connect as webhook_ingest/);
  });

  it("refuses wildcard CORS", () => {
    expect(() => loadEnv({ ...base, CORS_ORIGINS: "*" })).toThrow(/wildcard/);
  });

  it("names missing keys without echoing values", () => {
    const { SUPABASE_URL: _drop, ...rest } = base;
    let message = "";
    try {
      loadEnv({ ...rest, DATABASE_URL_API: "postgres://api_authenticator:s3cret@h/db" });
    } catch (e) {
      message = (e as Error).message;
    }
    expect(message).toMatch(/SUPABASE_URL/);
    expect(message).not.toMatch(/s3cret/);
  });
  it("IntaSend: the webhook challenge needs 32+ chars; production refuses the sandbox host", () => {
    expect(loadEnv(base).PAYOUT_DISPATCH).toBe("disabled");
    expect(loadEnv({ ...base, INTASEND_WEBHOOK_CHALLENGE: "  " }).INTASEND_WEBHOOK_CHALLENGE).toBeUndefined();
    expect(() => loadEnv({ ...base, INTASEND_WEBHOOK_CHALLENGE: "x".repeat(31) })).toThrow(
      /INTASEND_WEBHOOK_CHALLENGE: must be at least 32/,
    );
    expect(() => loadEnv({ ...base, INTASEND_BASE_URL: "http://intasend.example.com/api/v1" })).toThrow(/INTASEND_BASE_URL/);
    const prod = { ...base, NODE_ENV: "production", REDIS_URL: "rediss://127.0.0.1:6380", PAYOUT_DISPATCH: "intasend" };
    expect(() => loadEnv(prod)).toThrow(/INTASEND_BASE_URL: is the sandbox host/);
    expect(loadEnv({ ...prod, INTASEND_BASE_URL: "https://payment.intasend.com/api/v1" }).PAYOUT_DISPATCH).toBe("intasend");
  });
});
