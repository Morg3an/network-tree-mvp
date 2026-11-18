-- ==============================================================================
-- Phase 2 (Gateway): append-only request audit log
--
-- Written ONLY by the gateway login role (api_authenticator) through
-- gateway_record_audit(); client roles cannot insert (no grant, no EXECUTE),
-- so PostgREST callers cannot forge audit rows. Admins read via RLS.
-- auth_id is recorded only from a verified JWT (the gateway passes NULL for
-- unauthenticated requests). No request bodies, tokens or query strings.
-- Idempotent.
-- ==============================================================================

CREATE TABLE IF NOT EXISTS public.gateway_audit_log (
    id           BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    occurred_at  TIMESTAMPTZ NOT NULL DEFAULT timezone('utc'::text, now()),
    request_id   UUID NOT NULL,
    auth_id      UUID,
    method       TEXT NOT NULL,
    route        TEXT NOT NULL,
    status_code  SMALLINT NOT NULL,
    client_ip    INET,
    error_code   TEXT,
    duration_ms  INTEGER,

    CONSTRAINT gateway_audit_method_valid
        CHECK (method IN ('GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS')),
    CONSTRAINT gateway_audit_route_len CHECK (length(route) BETWEEN 1 AND 200),
    CONSTRAINT gateway_audit_status_range CHECK (status_code BETWEEN 100 AND 599),
    CONSTRAINT gateway_audit_error_code_len CHECK (error_code IS NULL OR length(error_code) <= 64),
    CONSTRAINT gateway_audit_duration_nonneg CHECK (duration_ms IS NULL OR duration_ms >= 0)
);

COMMENT ON TABLE public.gateway_audit_log IS
    'Append-only gateway request audit (mutations, auth failures, admin routes, 5xx). Written only via gateway_record_audit().';

CREATE INDEX IF NOT EXISTS idx_gateway_audit_occurred ON public.gateway_audit_log (occurred_at DESC);
CREATE INDEX IF NOT EXISTS idx_gateway_audit_auth ON public.gateway_audit_log (auth_id, occurred_at DESC);

-- enforce_immutable, NOT enforce_append_only: the latter lets UPDATEs through
-- whenever app.ledger_internal_write is on in the transaction (set by ledger
-- RPCs). Audit rows have no legitimate update path at all.
DROP TRIGGER IF EXISTS trg_append_only_gateway_audit_log ON public.gateway_audit_log;
DROP TRIGGER IF EXISTS trg_immutable_gateway_audit_log ON public.gateway_audit_log;
CREATE TRIGGER trg_immutable_gateway_audit_log
    BEFORE UPDATE OR DELETE ON public.gateway_audit_log
    FOR EACH ROW EXECUTE FUNCTION public.enforce_immutable();
DROP TRIGGER IF EXISTS trg_immutable_gateway_audit_log_truncate ON public.gateway_audit_log;
CREATE TRIGGER trg_immutable_gateway_audit_log_truncate
    BEFORE TRUNCATE ON public.gateway_audit_log
    FOR EACH STATEMENT EXECUTE FUNCTION public.enforce_immutable();

ALTER TABLE public.gateway_audit_log ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.gateway_audit_log FROM anon, authenticated, PUBLIC;
GRANT SELECT ON public.gateway_audit_log TO authenticated;

DROP POLICY IF EXISTS gateway_audit_select_admin ON public.gateway_audit_log;
CREATE POLICY gateway_audit_select_admin ON public.gateway_audit_log
    FOR SELECT TO authenticated
    USING (public.is_admin());

CREATE OR REPLACE FUNCTION public.gateway_record_audit(
    p_request_id  UUID,
    p_auth_id     UUID,
    p_method      TEXT,
    p_route       TEXT,
    p_status_code INTEGER,
    p_client_ip   INET,
    p_error_code  TEXT,
    p_duration_ms INTEGER
)
RETURNS VOID
LANGUAGE sql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
    INSERT INTO public.gateway_audit_log
        (request_id, auth_id, method, route, status_code, client_ip, error_code, duration_ms)
    VALUES
        (p_request_id, p_auth_id, upper(p_method), left(p_route, 200), p_status_code,
         p_client_ip, left(p_error_code, 64), p_duration_ms);
$$;

REVOKE ALL ON FUNCTION public.gateway_record_audit(UUID, UUID, TEXT, TEXT, INTEGER, INET, TEXT, INTEGER)
    FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.gateway_record_audit(UUID, UUID, TEXT, TEXT, INTEGER, INET, TEXT, INTEGER)
    TO api_authenticator;
