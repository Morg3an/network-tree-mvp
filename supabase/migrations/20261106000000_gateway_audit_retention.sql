-- ==============================================================================
-- Gateway audit log retention (user decision 2026-11-05: keep 12 months)
--
-- gateway_audit_log becomes a RANGE-partitioned table (one partition per UTC
-- month, gateway_audit_log_pYYYYMM, plus gateway_audit_log_default as a
-- catch-all so an audit insert can never fail for want of a partition).
--
-- Retention = DROP of whole monthly partitions older than the retention
-- window, done by public.gateway_audit_maintain() which:
--   * is NOT security definer and is executable by nobody but its owner
--     (postgres); pg_cron runs it nightly as postgres;
--   * never disables a trigger and never DELETEs rows: rows stay immutable
--     (enforce_immutable on UPDATE/DELETE/TRUNCATE) for their whole life;
--     a partition simply ceases to exist once every row in it is older than
--     the window. Retention therefore keeps between 12 and 13 months.
--
-- Supabase's default privileges grant ALL on new public tables to anon,
-- authenticated and service_role. Every partition (created here or later by
-- the maintenance function) is therefore explicitly locked down: no grants,
-- RLS on with no policy, and its own BEFORE TRUNCATE trigger — so the only
-- read path is the parent's admin-only policy and the only removal path is
-- the owner's DROP.
--
-- Requires PG17 (identity column on a partitioned table). Idempotent.
-- ==============================================================================

CREATE EXTENSION IF NOT EXISTS pg_cron WITH SCHEMA pg_catalog;

-- ------------------------------------------------------------------------------
-- 1. Move the plain table aside (first run only).
-- ------------------------------------------------------------------------------
DO $$
BEGIN
    IF (SELECT c.relkind FROM pg_class c
         WHERE c.oid = to_regclass('public.gateway_audit_log')) = 'r' THEN
        ALTER TABLE public.gateway_audit_log RENAME TO gateway_audit_log_legacy;
        ALTER INDEX public.gateway_audit_log_pkey RENAME TO gateway_audit_log_legacy_pkey;
        ALTER INDEX IF EXISTS public.idx_gateway_audit_occurred RENAME TO idx_gateway_audit_legacy_occurred;
        ALTER INDEX IF EXISTS public.idx_gateway_audit_auth RENAME TO idx_gateway_audit_legacy_auth;
        ALTER SEQUENCE IF EXISTS public.gateway_audit_log_id_seq RENAME TO gateway_audit_log_legacy_id_seq;
    END IF;
END
$$;

-- ------------------------------------------------------------------------------
-- 2. Partitioned table (same columns and checks as 20261104000002).
-- ------------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.gateway_audit_log (
    id           BIGINT GENERATED ALWAYS AS IDENTITY,
    occurred_at  TIMESTAMPTZ NOT NULL DEFAULT timezone('utc'::text, now()),
    request_id   UUID NOT NULL,
    auth_id      UUID,
    method       TEXT NOT NULL,
    route        TEXT NOT NULL,
    status_code  SMALLINT NOT NULL,
    client_ip    INET,
    error_code   TEXT,
    duration_ms  INTEGER,

    CONSTRAINT gateway_audit_log_pkey PRIMARY KEY (id, occurred_at),
    CONSTRAINT gateway_audit_method_valid
        CHECK (method IN ('GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS')),
    CONSTRAINT gateway_audit_route_len CHECK (length(route) BETWEEN 1 AND 200),
    CONSTRAINT gateway_audit_status_range CHECK (status_code BETWEEN 100 AND 599),
    CONSTRAINT gateway_audit_error_code_len CHECK (error_code IS NULL OR length(error_code) <= 64),
    CONSTRAINT gateway_audit_duration_nonneg CHECK (duration_ms IS NULL OR duration_ms >= 0)
) PARTITION BY RANGE (occurred_at);

COMMENT ON TABLE public.gateway_audit_log IS
    'Append-only gateway request audit, partitioned by UTC month. Written only via gateway_record_audit(); partitions older than 12 months are dropped by gateway_audit_maintain() (pg_cron, owner only).';

CREATE INDEX IF NOT EXISTS idx_gateway_audit_occurred ON public.gateway_audit_log (occurred_at DESC);
CREATE INDEX IF NOT EXISTS idx_gateway_audit_auth ON public.gateway_audit_log (auth_id, occurred_at DESC);

-- Row triggers on a partitioned table are cloned onto every partition.
DROP TRIGGER IF EXISTS trg_immutable_gateway_audit_log ON public.gateway_audit_log;
CREATE TRIGGER trg_immutable_gateway_audit_log
    BEFORE UPDATE OR DELETE ON public.gateway_audit_log
    FOR EACH ROW EXECUTE FUNCTION public.enforce_immutable();
DROP TRIGGER IF EXISTS trg_immutable_gateway_audit_log_truncate ON public.gateway_audit_log;
CREATE TRIGGER trg_immutable_gateway_audit_log_truncate
    BEFORE TRUNCATE ON public.gateway_audit_log
    FOR EACH STATEMENT EXECUTE FUNCTION public.enforce_immutable();

ALTER TABLE public.gateway_audit_log ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.gateway_audit_log FROM PUBLIC, anon, authenticated, service_role;
GRANT SELECT ON public.gateway_audit_log TO authenticated;

DROP POLICY IF EXISTS gateway_audit_select_admin ON public.gateway_audit_log;
CREATE POLICY gateway_audit_select_admin ON public.gateway_audit_log
    FOR SELECT TO authenticated
    USING (public.is_admin());

-- ------------------------------------------------------------------------------
-- 3. Partition helpers (owner-only; EXECUTE revoked from everyone else).
-- ------------------------------------------------------------------------------

-- Locks one partition down: no grants, RLS on without policies, own TRUNCATE guard.
CREATE OR REPLACE FUNCTION public.gateway_audit_lock_partition(p_partition REGCLASS)
RETURNS VOID
LANGUAGE plpgsql
SET search_path = public, pg_temp
AS $$
BEGIN
    EXECUTE format('REVOKE ALL ON %s FROM PUBLIC, anon, authenticated, service_role', p_partition);
    EXECUTE format('ALTER TABLE %s ENABLE ROW LEVEL SECURITY', p_partition);
    EXECUTE format('DROP TRIGGER IF EXISTS trg_immutable_partition_truncate ON %s', p_partition);
    EXECUTE format('CREATE TRIGGER trg_immutable_partition_truncate BEFORE TRUNCATE ON %s '
                   'FOR EACH STATEMENT EXECUTE FUNCTION public.enforce_immutable()', p_partition);
END;
$$;

-- Ensures monthly partitions [p_from_month, p_from_month + p_months] exist.
-- Returns the names it created. A month whose rows already sit in the
-- default partition is skipped with a WARNING (operator moves them).
CREATE OR REPLACE FUNCTION public.gateway_audit_ensure_partitions(p_from_month DATE, p_months INT)
RETURNS TEXT[]
LANGUAGE plpgsql
SET search_path = public, pg_temp
AS $$
DECLARE
    v_month   DATE := date_trunc('month', p_from_month)::date;
    v_last    DATE := (date_trunc('month', p_from_month) + make_interval(months => p_months))::date;
    v_name    TEXT;
    v_created TEXT[] := ARRAY[]::text[];
BEGIN
    IF p_months < 0 OR p_months > 240 THEN
        RAISE EXCEPTION 'p_months out of range' USING ERRCODE = 'invalid_parameter_value';
    END IF;
    WHILE v_month <= v_last LOOP
        v_name := 'gateway_audit_log_p' || to_char(v_month, 'YYYYMM');
        IF to_regclass('public.' || v_name) IS NULL THEN
            BEGIN
                EXECUTE format(
                    'CREATE TABLE public.%I PARTITION OF public.gateway_audit_log FOR VALUES FROM (%L) TO (%L)',
                    v_name,
                    (v_month::timestamp AT TIME ZONE 'UTC'),
                    ((v_month + interval '1 month')::timestamp AT TIME ZONE 'UTC'));
                PERFORM public.gateway_audit_lock_partition(('public.' || v_name)::regclass);
                v_created := v_created || v_name;
            EXCEPTION WHEN check_violation THEN
                RAISE WARNING 'gateway_audit_log: rows for % are in the default partition; partition % not created',
                    to_char(v_month, 'YYYY-MM'), v_name;
            END;
        END IF;
        v_month := (v_month + interval '1 month')::date;
    END LOOP;
    RETURN v_created;
END;
$$;

-- Nightly maintenance: create partitions ahead, drop partitions entirely
-- older than the retention window. Never touches the default partition.
CREATE OR REPLACE FUNCTION public.gateway_audit_maintain(
    p_retain_months INT DEFAULT 12,
    p_months_ahead  INT DEFAULT 3,
    p_now           TIMESTAMPTZ DEFAULT now()
)
RETURNS JSONB
LANGUAGE plpgsql
SET search_path = public, pg_temp
AS $$
DECLARE
    v_this_month   DATE := date_trunc('month', p_now AT TIME ZONE 'UTC')::date;
    v_cutoff       DATE;
    v_created      TEXT[];
    v_dropped      TEXT[] := ARRAY[]::text[];
    v_part         RECORD;
    v_default_rows BIGINT := 0;
BEGIN
    IF p_retain_months IS NULL OR p_retain_months < 1 OR p_retain_months > 120 THEN
        RAISE EXCEPTION 'p_retain_months must be between 1 and 120' USING ERRCODE = 'invalid_parameter_value';
    END IF;

    v_created := public.gateway_audit_ensure_partitions(v_this_month, p_months_ahead);
    v_cutoff  := (v_this_month - make_interval(months => p_retain_months))::date;

    FOR v_part IN
        SELECT c.relname::text AS relname,
               (regexp_match(c.relname::text, '^gateway_audit_log_p([0-9]{6})$'))[1] AS ym
          FROM pg_inherits i
          JOIN pg_class c ON c.oid = i.inhrelid
         WHERE i.inhparent = 'public.gateway_audit_log'::regclass
    LOOP
        CONTINUE WHEN v_part.ym IS NULL;   -- default partition or unknown names
        -- Upper bound of the partition's month at or before the cutoff → every
        -- row in it is older than the retention window.
        IF (to_date(v_part.ym, 'YYYYMM') + interval '1 month')::date <= v_cutoff THEN
            EXECUTE format('DROP TABLE public.%I', v_part.relname);
            v_dropped := v_dropped || v_part.relname;
        END IF;
    END LOOP;

    IF to_regclass('public.gateway_audit_log_default') IS NOT NULL THEN
        SELECT count(*) INTO v_default_rows FROM public.gateway_audit_log_default;
        IF v_default_rows > 0 THEN
            RAISE WARNING 'gateway_audit_log_default holds % rows outside the monthly partitions', v_default_rows;
        END IF;
    END IF;

    RETURN jsonb_build_object(
        'created', to_jsonb(v_created),
        'dropped', to_jsonb(v_dropped),
        'cutoff', v_cutoff,
        'default_rows', v_default_rows);
END;
$$;

REVOKE ALL ON FUNCTION public.gateway_audit_lock_partition(REGCLASS) FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION public.gateway_audit_ensure_partitions(DATE, INT) FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION public.gateway_audit_maintain(INT, INT, TIMESTAMPTZ) FROM PUBLIC, anon, authenticated, service_role;

-- ------------------------------------------------------------------------------
-- 4. Default partition + months covering legacy rows, then copy and drop legacy.
-- ------------------------------------------------------------------------------
DO $$
DECLARE
    v_min DATE;
BEGIN
    IF to_regclass('public.gateway_audit_log_default') IS NULL THEN
        CREATE TABLE public.gateway_audit_log_default PARTITION OF public.gateway_audit_log DEFAULT;
    END IF;
    PERFORM public.gateway_audit_lock_partition('public.gateway_audit_log_default'::regclass);

    IF to_regclass('public.gateway_audit_log_legacy') IS NOT NULL THEN
        SELECT date_trunc('month', min(occurred_at) AT TIME ZONE 'UTC')::date
          INTO v_min FROM public.gateway_audit_log_legacy;
        IF v_min IS NOT NULL THEN
            PERFORM public.gateway_audit_ensure_partitions(
                v_min,
                (extract(year FROM age(date_trunc('month', now() AT TIME ZONE 'UTC'), v_min)) * 12
                 + extract(month FROM age(date_trunc('month', now() AT TIME ZONE 'UTC'), v_min)))::int);
        END IF;

        INSERT INTO public.gateway_audit_log
            (id, occurred_at, request_id, auth_id, method, route, status_code, client_ip, error_code, duration_ms)
        OVERRIDING SYSTEM VALUE
        SELECT id, occurred_at, request_id, auth_id, method, route, status_code, client_ip, error_code, duration_ms
          FROM public.gateway_audit_log_legacy;

        -- DROP fires no row/TRUNCATE triggers: the rows now live in the new table.
        DROP TABLE public.gateway_audit_log_legacy;
    END IF;

    PERFORM setval(pg_get_serial_sequence('public.gateway_audit_log', 'id'),
                   greatest((SELECT coalesce(max(id), 0) FROM public.gateway_audit_log), 1),
                   (SELECT count(*) > 0 FROM public.gateway_audit_log));
END
$$;

-- Current month + 3 ahead (and the retention sweep, a no-op on a fresh table).
SELECT public.gateway_audit_maintain();

-- gateway_record_audit() is a LANGUAGE sql function resolved at call time; it
-- keeps working against the partitioned table unchanged. Re-assert its grants.
REVOKE ALL ON FUNCTION public.gateway_record_audit(UUID, UUID, TEXT, TEXT, INTEGER, INET, TEXT, INTEGER)
    FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.gateway_record_audit(UUID, UUID, TEXT, TEXT, INTEGER, INET, TEXT, INTEGER)
    TO api_authenticator;

-- ------------------------------------------------------------------------------
-- 5. Nightly schedule (03:17 UTC). cron.schedule upserts by job name.
-- ------------------------------------------------------------------------------
SELECT cron.schedule('gateway-audit-maintain', '17 3 * * *', 'SELECT public.gateway_audit_maintain()');
