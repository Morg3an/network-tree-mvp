-- =============================================================================
-- Phase 4 (gateway): redemption routes — Idempotency-Key store + decision
-- hardening.
--
--   POST /v1/redemptions               → request_redemption(...) under an Idempotency-Key
--   GET  /v1/redemptions               → redemption_request (own rows)
--   GET  /v1/admin/redemptions         → redemption_request (admin payout queue)
--   POST /v1/redemptions/:id/decision  → process_redemption_request(...)
--
-- 1. gateway_idempotency_key: one row per (auth id, route, key). The row is
--    inserted in the SAME transaction as the money write, so:
--      - success  → row + redemption commit together; a retry replays the stored response;
--      - failure  → both roll back; a retry executes again;
--      - a concurrent request with the same key blocks on the unique index
--        until the first commits (then replays) or aborts (then executes).
--    The caller is always auth.uid() (never a parameter), and both functions
--    refuse to run outside a gateway transaction (app.gateway_request = 'on').
--    Keys live 24 h (pg_cron purge, hourly).
-- 2. process_redemption_request: reads the row FOR UPDATE (two admins deciding
--    concurrently serialize; the loser gets 23001 instead of a trigger error),
--    and an administrator can no longer decide their OWN redemption request
--    (maker-checker, AGENTS.md §9.4) — 42501. Backed by a NOT VALID CHECK so
--    any other future writer is held to the same rule for new decisions.
--
-- Idempotent: CREATE … IF NOT EXISTS, CREATE OR REPLACE, guarded DO blocks.
-- =============================================================================

-- ------------------------------------------------------------------------------
-- 1. Idempotency-Key store
-- ------------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.gateway_idempotency_key (
    auth_id      UUID        NOT NULL,
    scope        TEXT        NOT NULL CHECK (length(scope) BETWEEN 1 AND 128),
    key          TEXT        NOT NULL CHECK (key ~ '^[!-~]{8,255}$'),
    request_hash TEXT        NOT NULL CHECK (request_hash ~ '^[0-9a-f]{64}$'),
    status_code  INT         CHECK (status_code BETWEEN 200 AND 299),
    response     JSONB,
    created_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
    PRIMARY KEY (auth_id, scope, key)
);
CREATE INDEX IF NOT EXISTS gateway_idempotency_key_created_idx ON public.gateway_idempotency_key (created_at);

ALTER TABLE public.gateway_idempotency_key ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE public.gateway_idempotency_key FROM PUBLIC, anon, authenticated, service_role;

COMMENT ON TABLE public.gateway_idempotency_key IS
  'Gateway Idempotency-Key store for money routes (POST /v1/redemptions). Written only by '
  'gateway_idempotency_begin/_finish in the same transaction as the money write; 24 h retention.';

-- Begin: claim the key or return the stored outcome.
--   {"state":"new"}                                   → execute, then call _finish
--   {"state":"replay","status_code":201,"response":…} → answer with the stored response
--   {"state":"mismatch"}                              → same key, different request body
CREATE OR REPLACE FUNCTION public.gateway_idempotency_begin(p_scope TEXT, p_key TEXT, p_request_hash TEXT)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
    v_uid UUID := auth.uid();
    v_row public.gateway_idempotency_key%ROWTYPE;
BEGIN
    IF coalesce(current_setting('app.gateway_request', true), '') <> 'on' THEN
        RAISE EXCEPTION 'gateway transactions only' USING ERRCODE = 'insufficient_privilege';
    END IF;
    IF v_uid IS NULL THEN
        RAISE EXCEPTION 'Authentication required' USING ERRCODE = 'insufficient_privilege';
    END IF;
    IF p_scope IS NULL OR length(p_scope) NOT BETWEEN 1 AND 128 THEN
        RAISE EXCEPTION 'Invalid idempotency scope' USING ERRCODE = 'invalid_parameter_value';
    END IF;
    IF p_key IS NULL OR p_key !~ '^[!-~]{8,255}$' THEN
        RAISE EXCEPTION 'Idempotency-Key must be 8-255 visible ASCII characters' USING ERRCODE = 'invalid_parameter_value';
    END IF;
    IF p_request_hash IS NULL OR p_request_hash !~ '^[0-9a-f]{64}$' THEN
        RAISE EXCEPTION 'Invalid request hash' USING ERRCODE = 'invalid_parameter_value';
    END IF;

    -- Blocks behind an in-flight transaction holding the same key.
    INSERT INTO public.gateway_idempotency_key (auth_id, scope, key, request_hash)
    VALUES (v_uid, p_scope, p_key, p_request_hash)
    ON CONFLICT (auth_id, scope, key) DO NOTHING;
    IF FOUND THEN
        RETURN jsonb_build_object('state', 'new');
    END IF;

    SELECT * INTO v_row FROM public.gateway_idempotency_key
     WHERE auth_id = v_uid AND scope = p_scope AND key = p_key;
    IF NOT FOUND THEN
        -- Purged between the conflict and this read (24 h edge): treat as a retry signal.
        RAISE EXCEPTION 'Idempotency key changed concurrently' USING ERRCODE = 'serialization_failure';
    END IF;
    IF v_row.request_hash <> p_request_hash THEN
        RETURN jsonb_build_object('state', 'mismatch');
    END IF;
    IF v_row.status_code IS NULL THEN
        -- Committed without an outcome cannot happen through the gateway (begin and
        -- finish share one transaction); fail safe rather than execute twice.
        RAISE EXCEPTION 'Idempotency key has no stored outcome' USING ERRCODE = 'serialization_failure';
    END IF;
    RETURN jsonb_build_object('state', 'replay', 'status_code', v_row.status_code, 'response', v_row.response);
END;
$$;

-- Finish: store the outcome on the row begun in this transaction.
CREATE OR REPLACE FUNCTION public.gateway_idempotency_finish(p_scope TEXT, p_key TEXT, p_status_code INT, p_response JSONB)
RETURNS VOID
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
BEGIN
    IF coalesce(current_setting('app.gateway_request', true), '') <> 'on' THEN
        RAISE EXCEPTION 'gateway transactions only' USING ERRCODE = 'insufficient_privilege';
    END IF;
    IF auth.uid() IS NULL THEN
        RAISE EXCEPTION 'Authentication required' USING ERRCODE = 'insufficient_privilege';
    END IF;
    IF p_status_code IS NULL OR p_status_code NOT BETWEEN 200 AND 299 OR p_response IS NULL THEN
        RAISE EXCEPTION 'Only successful outcomes are stored' USING ERRCODE = 'invalid_parameter_value';
    END IF;

    -- Only an open row (no outcome yet) of this caller: a stored outcome is final.
    UPDATE public.gateway_idempotency_key
       SET status_code = p_status_code, response = p_response
     WHERE auth_id = auth.uid() AND scope = p_scope AND key = p_key AND status_code IS NULL;
    IF NOT FOUND THEN
        RAISE EXCEPTION 'No open idempotency key to finish' USING ERRCODE = 'no_data_found';
    END IF;
END;
$$;

-- Retention: owner only (pg_cron). Rows are disposable: losing one only means
-- a retry after 24 h executes again (and the RPC's own rules still apply).
CREATE OR REPLACE FUNCTION public.gateway_idempotency_purge(p_older_than INTERVAL DEFAULT interval '24 hours')
RETURNS INT
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
    v_n INT;
BEGIN
    IF p_older_than IS NULL OR p_older_than < interval '1 hour' THEN
        RAISE EXCEPTION 'Idempotency retention must be at least 1 hour' USING ERRCODE = 'invalid_parameter_value';
    END IF;
    DELETE FROM public.gateway_idempotency_key WHERE created_at < now() - p_older_than;
    GET DIAGNOSTICS v_n = ROW_COUNT;
    RETURN v_n;
END;
$$;

DO $$
BEGIN
    IF EXISTS (SELECT 1 FROM pg_extension WHERE extname = 'pg_cron') THEN
        PERFORM cron.schedule('gateway-idempotency-purge', '41 * * * *', 'SELECT public.gateway_idempotency_purge()');
    ELSE
        RAISE WARNING 'pg_cron unavailable: gateway_idempotency_purge() is not scheduled';
    END IF;
END $$;

REVOKE ALL ON FUNCTION public.gateway_idempotency_begin(TEXT, TEXT, TEXT) FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION public.gateway_idempotency_finish(TEXT, TEXT, INT, JSONB) FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION public.gateway_idempotency_purge(INTERVAL) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.gateway_idempotency_begin(TEXT, TEXT, TEXT) TO authenticated;
GRANT EXECUTE ON FUNCTION public.gateway_idempotency_finish(TEXT, TEXT, INT, JSONB) TO authenticated;

-- ------------------------------------------------------------------------------
-- 2. process_redemption_request: row lock + no self-decision (maker-checker)
-- ------------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.process_redemption_request(
    p_request_id UUID,
    p_status     TEXT,
    p_reason     TEXT DEFAULT NULL
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
    v_caller_member_id UUID;
    v_current_status   TEXT;
    v_member_id        UUID;
BEGIN
    IF auth.uid() IS NULL THEN
        RAISE EXCEPTION 'Authentication required' USING ERRCODE = 'insufficient_privilege';
    END IF;

    SELECT id INTO v_caller_member_id
    FROM public.member
    WHERE auth_id = auth.uid() AND status = 'active';

    IF v_caller_member_id IS NULL OR NOT public.is_admin() THEN
        RAISE EXCEPTION
            'Not authorized: only administrators can process redemption requests'
            USING ERRCODE = 'insufficient_privilege';
    END IF;

    IF p_status NOT IN ('processing', 'paid', 'rejected') THEN
        RAISE EXCEPTION 'Target status must be processing, paid, or rejected'
            USING ERRCODE = 'invalid_parameter_value';
    END IF;

    -- Locked: concurrent decisions on one request serialize; the second sees
    -- the first's status and gets 23001 below.
    SELECT status, member_id INTO v_current_status, v_member_id
    FROM public.redemption_request
    WHERE id = p_request_id
    FOR UPDATE;

    IF NOT FOUND THEN
        RAISE EXCEPTION 'Redemption request not found' USING ERRCODE = 'no_data_found';
    END IF;

    -- Maker-checker (§9.4): the requester never decides their own payout.
    IF v_member_id = v_caller_member_id THEN
        RAISE EXCEPTION 'Another administrator must decide your own redemption request'
            USING ERRCODE = 'insufficient_privilege';
    END IF;

    IF (v_current_status = 'processing' AND p_status = 'processing')
       OR v_current_status IN ('paid', 'rejected') THEN
        RAISE EXCEPTION 'Request % is already in terminal state %', p_request_id, v_current_status
            USING ERRCODE = 'restrict_violation';
    END IF;

    UPDATE public.redemption_request
    SET status = p_status,
        decided_at = timezone('utc'::text, now()),
        decided_by = v_caller_member_id,
        decided_reason = p_reason
    WHERE id = p_request_id;

    RETURN jsonb_build_object(
        'success', true,
        'request_id', p_request_id,
        'status', p_status,
        'decided_by', v_caller_member_id
    );
END;
$$;

REVOKE ALL ON FUNCTION public.process_redemption_request(UUID, TEXT, TEXT) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.process_redemption_request(UUID, TEXT, TEXT) TO authenticated, service_role;

-- Defence in depth for any other writer. NOT VALID: enforced on every new
-- insert/update; historical rows (none locally) are not re-checked, so the
-- push cannot fail on hosted data. Detection query for hosted:
--   SELECT id FROM public.redemption_request WHERE decided_by = member_id;
DO $$
BEGIN
    IF NOT EXISTS (
        SELECT 1 FROM pg_constraint
         WHERE conrelid = 'public.redemption_request'::regclass
           AND conname = 'redemption_request_not_self_decided'
    ) THEN
        ALTER TABLE public.redemption_request
            ADD CONSTRAINT redemption_request_not_self_decided
            CHECK (decided_by IS NULL OR decided_by <> member_id) NOT VALID;
    END IF;
END $$;

NOTIFY pgrst, 'reload schema';
