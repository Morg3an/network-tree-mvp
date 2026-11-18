-- ==============================================================================
-- Phase 4 (Gateway): invitation e-mail through the outbox (decision D4)
--
-- The raw invitation token exists in exactly three places: the inviter's
-- response (shown once, as today), the e-mail, and — while the e-mail job is
-- pending/running — outbox_job.sealed_secret, encrypted by the gateway with
-- the WORKER's RSA-OAEP-SHA256 public key. Only the worker process holds the
-- private key (server/.env, never in the database), so neither an admin nor
-- a database dump can turn a queued job into a usable join link.
--
--   outbox_job.sealed_secret   ciphertext (base64), wiped by trigger as soon
--                              as the job is done or dead (sent, expired,
--                              out of attempts, parked by an operator), and a
--                              CHECK makes a sealed done/dead row impossible.
--                              Admins lose column access to it.
--   outbox_job.expires_at      the invitation's own expiry: an expired job is
--                              never claimed; outbox_claim and the 15-minute
--                              pg_cron sweep (outbox_expire) mark it dead.
--   outbox_claim(limit, lease, kinds)  optional kind filter, so the worker can
--                              keep sending e-mail while the ERPNext circuit
--                              is open (and skip e-mail when it has no
--                              transport configured).
--   queue_invitation_email(invitation, token_hash, sealed)
--                              authenticated, gateway transactions only. The
--                              caller must own the invitation and prove the
--                              token (sha256 match); the token itself never
--                              reaches SQL in clear on this path.
--   invitation_email_context(invitation)  crm_worker only.
--
-- No function here is executable by anon (test_security_p0 K4 unchanged).
-- Idempotent.
-- ==============================================================================

-- ------------------------------------------------------------------------------
-- 1. Outbox columns + constraints
-- ------------------------------------------------------------------------------
ALTER TABLE public.outbox_job ADD COLUMN IF NOT EXISTS sealed_secret TEXT;
ALTER TABLE public.outbox_job ADD COLUMN IF NOT EXISTS expires_at TIMESTAMPTZ;

ALTER TABLE public.outbox_job DROP CONSTRAINT IF EXISTS outbox_job_kind_valid;
ALTER TABLE public.outbox_job ADD CONSTRAINT outbox_job_kind_valid
    CHECK (kind IN ('crm.create_opportunity', 'crm.push_standing', 'email.invitation'));

ALTER TABLE public.outbox_job DROP CONSTRAINT IF EXISTS outbox_job_sealed_only_while_open;
ALTER TABLE public.outbox_job ADD CONSTRAINT outbox_job_sealed_only_while_open
    CHECK (sealed_secret IS NULL OR status IN ('pending', 'running'));

ALTER TABLE public.outbox_job DROP CONSTRAINT IF EXISTS outbox_job_sealed_len;
ALTER TABLE public.outbox_job ADD CONSTRAINT outbox_job_sealed_len
    CHECK (sealed_secret IS NULL OR length(sealed_secret) BETWEEN 16 AND 2048);

COMMENT ON COLUMN public.outbox_job.sealed_secret IS
    'RSA-OAEP ciphertext for the worker (invitation token). Wiped when the job is done/dead; no client or admin column access.';
COMMENT ON COLUMN public.outbox_job.expires_at IS
    'Job is never claimed after this instant (invitation expiry); outbox_claim/outbox_expire mark it dead.';

-- Wipe on terminal status. Runs before the CHECK, so a terminal UPDATE that
-- forgets the column (outbox_complete, outbox_fail, manual parking,
-- isolateOutbox in the gateway tests) still succeeds and leaves no secret.
CREATE OR REPLACE FUNCTION public.outbox_wipe_sealed_secret()
RETURNS TRIGGER
LANGUAGE plpgsql
SET search_path = public, pg_temp
AS $$
BEGIN
    IF NEW.status IN ('done', 'dead') THEN
        NEW.sealed_secret := NULL;
    END IF;
    RETURN NEW;
END;
$$;
DROP TRIGGER IF EXISTS trg_outbox_wipe_sealed_secret ON public.outbox_job;
CREATE TRIGGER trg_outbox_wipe_sealed_secret
    BEFORE INSERT OR UPDATE ON public.outbox_job
    FOR EACH ROW EXECUTE FUNCTION public.outbox_wipe_sealed_secret();

-- Admin visibility (outbox_job_select_admin policy) keeps every column except
-- the ciphertext. Table-level SELECT would include it, so it becomes
-- column-level.
REVOKE ALL ON public.outbox_job FROM PUBLIC, anon, authenticated, service_role;
GRANT SELECT (id, kind, dedupe_key, payload, status, attempts, max_attempts, run_after,
              lease_id, locked_until, last_error, created_at, updated_at, expires_at)
    ON public.outbox_job TO authenticated;

-- ------------------------------------------------------------------------------
-- 2. Claim with expiry + optional kind filter. The return type changes, so
--    the old (int, int) signature is dropped first (§5.3 signature rule).
-- ------------------------------------------------------------------------------
DROP FUNCTION IF EXISTS public.outbox_claim(INT, INT);
DROP FUNCTION IF EXISTS public.outbox_claim(INT, INT, TEXT[]);
CREATE FUNCTION public.outbox_claim(p_limit INT DEFAULT 5, p_lease_seconds INT DEFAULT 120, p_kinds TEXT[] DEFAULT NULL)
RETURNS TABLE (id BIGINT, kind TEXT, payload JSONB, attempts INT, max_attempts INT, lease_id UUID,
               sealed_secret TEXT, expires_at TIMESTAMPTZ)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
#variable_conflict use_column
BEGIN
    IF p_limit IS NULL OR p_limit < 1 OR p_limit > 50
       OR p_lease_seconds IS NULL OR p_lease_seconds < 10 OR p_lease_seconds > 3600
       OR (p_kinds IS NOT NULL AND cardinality(p_kinds) = 0) THEN
        RAISE EXCEPTION 'claim limits out of range' USING ERRCODE = 'invalid_parameter_value';
    END IF;

    -- A worker that died mid-job leaves an expired lease. Out of attempts → dead.
    UPDATE public.outbox_job j
       SET status = 'dead', lease_id = NULL, locked_until = NULL,
           last_error = left(coalesce(j.last_error || ' | ', '') || 'lease expired on final attempt', 500)
     WHERE j.status = 'running' AND j.locked_until < now() AND j.attempts >= j.max_attempts;

    PERFORM public.outbox_expire();

    RETURN QUERY
    WITH due AS (
        SELECT j.id
          FROM public.outbox_job j
         WHERE ((j.status = 'pending' AND j.run_after <= now())
             OR (j.status = 'running' AND j.locked_until < now()))
           AND (j.expires_at IS NULL OR j.expires_at > now())
           AND (p_kinds IS NULL OR j.kind = ANY (p_kinds))
         ORDER BY j.run_after, j.id
         LIMIT p_limit
         FOR UPDATE SKIP LOCKED
    )
    UPDATE public.outbox_job j
       SET status = 'running',
           attempts = j.attempts + 1,
           lease_id = gen_random_uuid(),
           locked_until = now() + make_interval(secs => p_lease_seconds)
      FROM due
     WHERE j.id = due.id
    RETURNING j.id, j.kind, j.payload, j.attempts, j.max_attempts, j.lease_id, j.sealed_secret, j.expires_at;
END;
$$;

-- Expired open jobs → dead (the trigger wipes the ciphertext). A running job
-- whose lease is still live is left to its worker; it will fail or complete.
CREATE OR REPLACE FUNCTION public.outbox_expire()
RETURNS INTEGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
    v_rows INTEGER;
BEGIN
    UPDATE public.outbox_job j
       SET status = 'dead', lease_id = NULL, locked_until = NULL,
           last_error = left(coalesce(j.last_error || ' | ', '') || 'expired', 500)
     WHERE j.expires_at IS NOT NULL AND j.expires_at <= now()
       AND (j.status = 'pending' OR (j.status = 'running' AND j.locked_until < now()));
    GET DIAGNOSTICS v_rows = ROW_COUNT;
    RETURN v_rows;
END;
$$;

-- ------------------------------------------------------------------------------
-- 3. Gateway enqueue: queue_invitation_email
-- ------------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.queue_invitation_email(p_invitation_id UUID, p_token_hash TEXT, p_sealed TEXT)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
    v_member_id UUID;
    v_inv       public.invitation%ROWTYPE;
    v_job_id    BIGINT;
BEGIN
    IF coalesce(current_setting('app.gateway_request', true), '') <> 'on' THEN
        RAISE EXCEPTION 'Invitation e-mail is queued through the gateway only' USING ERRCODE = 'insufficient_privilege';
    END IF;
    v_member_id := public.active_caller_member_id();  -- 42501 unless an active member

    IF p_invitation_id IS NULL OR p_token_hash IS NULL OR p_token_hash !~ '^[0-9a-f]{64}$'
       OR p_sealed IS NULL OR length(p_sealed) NOT BETWEEN 16 AND 2048 THEN
        RAISE EXCEPTION 'Invalid invitation e-mail request' USING ERRCODE = 'invalid_parameter_value';
    END IF;

    SELECT * INTO v_inv FROM public.invitation WHERE id = p_invitation_id FOR UPDATE;
    -- Not found, someone else's invitation, or a token that does not match:
    -- one uniform answer (no ownership/token oracle).
    IF NOT FOUND OR v_inv.inviter_id <> v_member_id OR v_inv.token_hash <> p_token_hash THEN
        RAISE EXCEPTION 'Invitation not found' USING ERRCODE = 'no_data_found';
    END IF;
    IF v_inv.status <> 'pending' OR v_inv.expires_at <= now() THEN
        RAISE EXCEPTION 'This invitation is no longer pending' USING ERRCODE = 'invalid_parameter_value';
    END IF;

    INSERT INTO public.outbox_job (kind, dedupe_key, payload, max_attempts, sealed_secret, expires_at)
    VALUES ('email.invitation', 'invitation-email:' || v_inv.id,
            jsonb_build_object('invitation_id', v_inv.id), 5, p_sealed, v_inv.expires_at)
    ON CONFLICT (dedupe_key) WHERE status = 'pending' DO NOTHING
    RETURNING id INTO v_job_id;

    RETURN jsonb_build_object(
        'invitation_id', v_inv.id,
        'email_delivery', CASE WHEN v_job_id IS NULL THEN 'already_queued' ELSE 'queued' END);
END;
$$;

-- ------------------------------------------------------------------------------
-- 4. Worker context: invitation_email_context
-- ------------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.invitation_email_context(p_invitation_id UUID)
RETURNS JSONB
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
    v_r JSONB;
BEGIN
    SELECT jsonb_build_object(
               'invitation_id', i.id,
               'status', i.status,
               'email', i.email,
               'token_hash', i.token_hash,
               'expires_at', i.expires_at,
               'inviter_status', m.status,
               'inviter_name', nullif(btrim(coalesce(m.metadata->>'full_name', '')), ''),
               'inviter_email', m.metadata->>'email')
      INTO v_r
      FROM public.invitation i
      JOIN public.member m ON m.id = i.inviter_id
     WHERE i.id = p_invitation_id;
    IF v_r IS NULL THEN
        RAISE EXCEPTION 'invitation not found' USING ERRCODE = 'no_data_found';
    END IF;
    RETURN v_r;
END;
$$;

-- ------------------------------------------------------------------------------
-- 5. Sweep every 15 minutes (pg_cron; cron.schedule upserts by job name).
-- ------------------------------------------------------------------------------
DO $$
BEGIN
    IF EXISTS (SELECT 1 FROM pg_extension WHERE extname = 'pg_cron') THEN
        PERFORM cron.schedule('outbox-expire', '*/15 * * * *', 'SELECT public.outbox_expire()');
    ELSE
        RAISE WARNING 'pg_cron unavailable: outbox_expire() is not scheduled (outbox_claim still expires jobs)';
    END IF;
END $$;

-- ------------------------------------------------------------------------------
-- 6. Grants (Supabase default privileges: revoke everything first).
-- ------------------------------------------------------------------------------
REVOKE ALL ON FUNCTION public.outbox_wipe_sealed_secret() FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION public.outbox_expire() FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION public.outbox_claim(INT, INT, TEXT[]) FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION public.queue_invitation_email(UUID, TEXT, TEXT) FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION public.invitation_email_context(UUID) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.outbox_claim(INT, INT, TEXT[]) TO crm_worker;
GRANT EXECUTE ON FUNCTION public.invitation_email_context(UUID) TO crm_worker;
GRANT EXECUTE ON FUNCTION public.queue_invitation_email(UUID, TEXT, TEXT) TO authenticated;

-- ------------------------------------------------------------------------------
-- 7. Public join routes (POST /v1/join/validate, /v1/join/redeem) run as
--    `anon` inside the gateway (withAnon): api_authenticator may SET ROLE anon.
--    NOINHERIT → it inherits nothing from anon. Assert it rather than trust it.
-- ------------------------------------------------------------------------------
GRANT anon TO api_authenticator;
DO $$
BEGIN
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'api_authenticator' AND rolinherit) THEN
        RAISE EXCEPTION 'api_authenticator must be NOINHERIT';
    END IF;
END $$;

NOTIFY pgrst, 'reload schema';
