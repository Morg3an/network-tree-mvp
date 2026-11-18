-- ==============================================================================
-- Phase 1 (Gateway): least-privilege login roles for the Node gateway
--
--   api_authenticator  NOINHERIT login. Its only power is SET ROLE
--                      authenticated inside a request transaction (withUser),
--                      exactly like PostgREST's `authenticator`. Holds no
--                      object privileges of its own, so a query without
--                      request context fails closed.
--   webhook_ingest     NOINHERIT login for ERPNext inbound webhooks. Gets
--                      EXECUTE on the ingest RPC only (granted in Phase 3).
--
-- Neither role is superuser, BYPASSRLS, CREATEROLE or CREATEDB, and the
-- gateway never connects as service_role (risk R2).
-- Passwords are NOT set here (no secrets in migrations): seed.sql sets dev
-- passwords locally; hosted projects set them out-of-band
-- (ALTER ROLE … PASSWORD …) — see server/README.md.
-- Idempotent.
-- ==============================================================================

DO $$
BEGIN
    IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'api_authenticator') THEN
        CREATE ROLE api_authenticator LOGIN NOINHERIT;
    END IF;
    IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'webhook_ingest') THEN
        CREATE ROLE webhook_ingest LOGIN NOINHERIT;
    END IF;
END
$$;

-- CREATE ROLE defaults are NOSUPERUSER NOBYPASSRLS NOCREATEDB NOCREATEROLE
-- NOREPLICATION. (Re-stating SUPERUSER/BYPASSRLS needs superuser on PG16+,
-- which the migration runner is not.) Enforce instead of re-stating:
ALTER ROLE api_authenticator NOCREATEDB NOCREATEROLE NOINHERIT;
ALTER ROLE webhook_ingest    NOCREATEDB NOCREATEROLE NOINHERIT;

DO $$
BEGIN
    IF EXISTS (
        SELECT 1 FROM pg_roles
        WHERE rolname IN ('api_authenticator', 'webhook_ingest')
          AND (rolsuper OR rolbypassrls OR rolreplication OR rolcreaterole OR rolcreatedb OR rolinherit)
    ) THEN
        RAISE EXCEPTION 'Gateway login roles must not be privileged (superuser/bypassrls/replication/createrole/createdb/inherit)';
    END IF;
END
$$;

-- Statement ceiling for both gateway roles (a runaway query must not pin a pool slot).
ALTER ROLE api_authenticator SET statement_timeout = '10s';
ALTER ROLE webhook_ingest    SET statement_timeout = '10s';

-- api_authenticator may switch to `authenticated` (and nothing else).
GRANT authenticated TO api_authenticator;

-- Both roles can resolve objects in public / auth (needed for auth.uid() and
-- RPC lookup) but hold no table or function privileges directly.
GRANT USAGE ON SCHEMA public TO api_authenticator, webhook_ingest;
