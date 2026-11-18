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
});
