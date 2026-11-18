-- ==============================================================================
-- Migration: validate_invitation_token
-- Purpose: /join pre-flight validation. Today the token is only checked when
--   the user *submits* the join form, so holders of stale or already-redeemed
--   links (e.g. after a local `db reset`, which invalidates every token)
--   discover the failure only AFTER setting a password. This RPC lets the
--   page confirm the invitation on load and show the invitee their bound
--   email — same failure surface as redeem, zero token-state leakage.
--
-- Security posture:
--   * SECURITY DEFINER but hardened: fixed search_path, read-only on
--     invitation, no writes, no secrets returned (email only — the invitee
--     already knows their own email; it confirms binding, it does not leak).
--   * Errors are uniform for unknown / expired / revoked / redeemed tokens
--     (same message redeem_invitation uses) — no state oracle.
--   * Executable by anon and authenticated (the join page is public).
-- ==============================================================================

CREATE OR REPLACE FUNCTION public.validate_invitation_token(p_token TEXT)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, extensions, pg_temp
AS $$
DECLARE
    v_token_hash TEXT;
    v_inv        public.invitation%ROWTYPE;
BEGIN
    IF p_token IS NULL OR btrim(p_token) = '' OR length(btrim(p_token)) < 20 THEN
        RAISE EXCEPTION 'Invalid or expired invitation'
            USING ERRCODE = 'invalid_parameter_value';
    END IF;

    v_token_hash := encode(digest(btrim(p_token), 'sha256'), 'hex');

    SELECT * INTO v_inv
    FROM public.invitation
    WHERE token_hash = v_token_hash
    LIMIT 1;

    -- Uniform rejection: unknown, expired, revoked, already-redeemed all look
    -- identical to the caller (mirrors redeem_invitation).
    IF NOT FOUND
       OR v_inv.status <> 'pending'
       OR v_inv.expires_at <= timezone('utc'::text, now()) THEN
        RAISE EXCEPTION 'Invalid or expired invitation'
            USING ERRCODE = 'invalid_parameter_value';
    END IF;

    RETURN jsonb_build_object(
        'valid', true,
        'email', v_inv.email,
        'expires_at', v_inv.expires_at
    );
END;
$$;

REVOKE ALL ON FUNCTION public.validate_invitation_token(TEXT) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.validate_invitation_token(TEXT)
    TO anon, authenticated, service_role;

NOTIFY pgrst, 'reload schema';
