-- ==============================================================================
-- MEMBER ACTIVATION + IDENTITY SIGNALS (plan week 3/4 — audit §4.3, §6)
--
-- 1. identity_signal: append-only ledger of per-member verification signals
--    (email_verified, erpnext_contact_mapped, member_activated). One row per
--    (member, signal) — writes are idempotent by construction via
--    ON CONFLICT DO NOTHING. Gives the dashboard's "Verified" label a real
--    basis and anchors the week-4 deduplication abuse tests.
-- 2. activate_member(UUID): admin-only RPC promoting a pending member to
--    active. This unblocks the network — new members currently stay
--    'pending' forever and can see no events, back nobody, and are not
--    sign-off eligible.
-- 3. member_select_admin: admins may list all member records (needed by the
--    /members activation panel); non-admins still see only their own.
-- 4. redeem_invitation: now records an 'email_verified' signal (source:
--    'auth') — redemption of an inviter-bound one-time token proves email
--    ownership.
-- ==============================================================================

-- ------------------------------------------------------------------------------
-- 1. identity_signal (append-only)
-- ------------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.identity_signal (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    member_id UUID NOT NULL REFERENCES public.member(id) ON DELETE RESTRICT,
    signal TEXT NOT NULL
        CONSTRAINT identity_signal_type_valid
        CHECK (signal IN ('email_verified', 'erpnext_contact_mapped', 'member_activated')),
    source TEXT NOT NULL DEFAULT 'app'
        CONSTRAINT identity_signal_source_valid
        CHECK (source IN ('auth', 'app', 'admin', 'webhook')),
    signal_metadata JSONB NOT NULL DEFAULT '{}'::jsonb,
    created_at TIMESTAMPTZ NOT NULL DEFAULT timezone('utc'::text, now()),

    -- One firing per signal type per member; re-writes are no-ops.
    CONSTRAINT identity_signal_unique_member_type UNIQUE (member_id, signal)
);

COMMENT ON TABLE public.identity_signal IS
    'Append-only verification signals per member: the basis for "Verified" display and abuse tests.';

CREATE INDEX IF NOT EXISTS idx_identity_signal_member
    ON public.identity_signal (member_id);

ALTER TABLE public.identity_signal ENABLE ROW LEVEL SECURITY;

-- A member sees their own signals; admins see all (function bypasses RLS internally).
CREATE POLICY identity_signal_select_own ON public.identity_signal
    FOR SELECT TO authenticated
    USING (member_id = public.current_member_id());

CREATE POLICY identity_signal_select_admin ON public.identity_signal
    FOR SELECT TO authenticated
    USING (public.is_admin());

-- Client roles never write directly: signals are appended by SECURITY
-- DEFINER RPCs and the webhook's service role only.
REVOKE INSERT, UPDATE, DELETE, TRUNCATE ON public.identity_signal
    FROM anon, authenticated, public;
GRANT SELECT ON public.identity_signal TO authenticated, service_role;
GRANT INSERT ON public.identity_signal TO service_role;

-- Append-only enforcement (UPDATE/DELETE forbidden; DELETE never allowlisted).
DROP TRIGGER IF EXISTS trg_append_only_identity_signal ON public.identity_signal;
CREATE TRIGGER trg_append_only_identity_signal
    BEFORE UPDATE OR DELETE ON public.identity_signal
    FOR EACH ROW EXECUTE FUNCTION public.enforce_append_only();

-- ------------------------------------------------------------------------------
-- 2. activate_member — admin-only promotion of a pending member
-- ------------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.activate_member(p_member_id UUID)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
    v_caller_member_id UUID;
    v_target           RECORD;
BEGIN
    IF auth.uid() IS NULL THEN
        RAISE EXCEPTION 'Authentication required' USING ERRCODE = 'insufficient_privilege';
    END IF;

    SELECT id INTO v_caller_member_id
    FROM public.member
    WHERE auth_id = auth.uid() AND status = 'active';

    IF v_caller_member_id IS NULL THEN
        RAISE EXCEPTION 'No active member record found for this user'
            USING ERRCODE = 'insufficient_privilege';
    END IF;

    -- Admin-only: both the authorization and the target lookup must be
    -- admin-gated so non-admins cannot probe member UUIDs for existence.
    IF NOT public.is_admin() THEN
        RAISE EXCEPTION
            'Not authorized: only administrators can activate members'
            USING ERRCODE = 'insufficient_privilege';
    END IF;

    SELECT * INTO v_target
    FROM public.member
    WHERE id = p_member_id;

    IF NOT FOUND THEN
        RAISE EXCEPTION 'Member not found' USING ERRCODE = 'no_data_found';
    END IF;

    IF v_target.status <> 'pending' THEN
        RAISE EXCEPTION 'Member is not pending activation (status: %)',
            v_target.status
            USING ERRCODE = 'invalid_parameter_value';
    END IF;

    UPDATE public.member
    SET status = 'active'
    WHERE id = p_member_id;

    -- Signal append (idempotent); ledger stays append-only.
    INSERT INTO public.identity_signal (member_id, signal, source)
    VALUES (p_member_id, 'member_activated', 'admin')
    ON CONFLICT (member_id, signal) DO NOTHING;

    RETURN jsonb_build_object(
        'success', true,
        'member_id', p_member_id,
        'status', 'active',
        'activated_by', v_caller_member_id
    );
END;
$$;

REVOKE ALL ON FUNCTION public.activate_member(UUID) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.activate_member(UUID)
    TO authenticated, service_role;

-- ------------------------------------------------------------------------------
-- 3. Admins may list all members (the /members activation panel reads this;
--    non-admins keep the own-record-only policy from the core schema).
-- ------------------------------------------------------------------------------
DROP POLICY IF EXISTS member_select_admin ON public.member;
CREATE POLICY member_select_admin ON public.member
    FOR SELECT TO authenticated
    USING (public.is_admin());

-- ------------------------------------------------------------------------------
-- 4. redeem_invitation: append the email_verified signal.
--    Re-emitted with a single addition after the member row is secured.
-- ------------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.redeem_invitation(p_token TEXT, p_password TEXT)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, extensions, pg_temp
AS $$
DECLARE
    v_token_hash  TEXT;
    v_invitation  public.invitation%ROWTYPE;
    v_email       TEXT;
    v_new_user_id UUID;
    v_member_id   UUID;
BEGIN
    IF p_token IS NULL OR btrim(p_token) = '' THEN
        RAISE EXCEPTION 'Invitation token is required' USING ERRCODE = 'invalid_parameter_value';
    END IF;
    IF p_password IS NULL OR length(p_password) < 8 THEN
        RAISE EXCEPTION 'Password must be at least 8 characters' USING ERRCODE = 'invalid_parameter_value';
    END IF;

    v_token_hash := encode(digest(btrim(p_token), 'sha256'), 'hex');

    SELECT * INTO v_invitation
    FROM public.invitation
    WHERE token_hash = v_token_hash
    LIMIT 1;

    -- Same message for unknown / expired / already-redeemed / revoked:
    -- no information about the token's state leaks to the caller.
    IF NOT FOUND
       OR v_invitation.status <> 'pending'
       OR v_invitation.expires_at <= timezone('utc'::text, now()) THEN
        RAISE EXCEPTION 'Invalid or expired invitation' USING ERRCODE = 'invalid_parameter_value';
    END IF;

    v_email := v_invitation.email;

    -- Auth user: create when absent; when the email already exists (invited
    -- person signed up earlier), bind the invitation to that account instead.
    SELECT id INTO v_new_user_id FROM auth.users WHERE email = v_email LIMIT 1;

    IF v_new_user_id IS NULL THEN
        INSERT INTO auth.users (
            instance_id, id, aud, role, email, encrypted_password,
            email_confirmed_at, raw_app_meta_data, raw_user_meta_data,
            created_at, updated_at, is_sso_user, is_anonymous,
            confirmation_token, recovery_token, email_change_token_new,
            email_change_token_current, email_change, phone_change,
            phone_change_token, reauthentication_token
        ) VALUES (
            '00000000-0000-0000-0000-000000000000'::uuid,
            gen_random_uuid(),
            'authenticated', 'authenticated', v_email,
            crypt(p_password, gen_salt('bf', 10)),
            timezone('utc'::text, now()), -- redemption of an inviter-bound token proves email ownership
            '{"provider": "email", "providers": ["email"]}'::jsonb,
            jsonb_build_object('full_name', split_part(v_email, '@', 1),
                               'invited_by', v_invitation.inviter_id::text),
            timezone('utc'::text, now()), timezone('utc'::text, now()),
            false, false, '', '', '', '', '', '', '', ''
        )
        RETURNING id INTO v_new_user_id;

        INSERT INTO auth.identities (
            id, user_id, identity_data, provider, provider_id,
            last_sign_in_at, created_at, updated_at
        ) VALUES (
            v_new_user_id, v_new_user_id,
            jsonb_build_object('sub', v_new_user_id::text, 'email', v_email),
            'email', v_email,
            timezone('utc'::text, now()), timezone('utc'::text, now()), timezone('utc'::text, now())
        );
    ELSE
        UPDATE auth.users
        SET encrypted_password = crypt(p_password, gen_salt('bf', 10)),
            email_confirmed_at = COALESCE(email_confirmed_at, timezone('utc'::text, now())),
            updated_at = timezone('utc'::text, now())
        WHERE id = v_new_user_id;
    END IF;

    -- Member row (auth_id is UNIQUE, so one per auth user). New members start
    -- 'pending' until an admin activates them via activate_member.
    INSERT INTO public.member (auth_id, standing_score, status, metadata)
    VALUES (v_new_user_id, 0, 'pending',
            jsonb_build_object('role', 'member', 'email', v_email))
    ON CONFLICT (auth_id) DO NOTHING
    RETURNING id INTO v_member_id;

    IF v_member_id IS NULL THEN
        SELECT id INTO v_member_id FROM public.member WHERE auth_id = v_new_user_id;
    END IF;

    -- The invited email was proven by holding the inviter-bound one-time
    -- token — record it as a verification signal (idempotent append).
    INSERT INTO public.identity_signal (member_id, signal, source)
    VALUES (v_member_id, 'email_verified', 'auth')
    ON CONFLICT (member_id, signal) DO NOTHING;

    -- joining_edge: invitee_id is globally UNIQUE, so a second redemption for
    -- the same person is impossible.
    BEGIN
        INSERT INTO public.joining_edge (inviter_id, invitee_id)
        VALUES (v_invitation.inviter_id, v_member_id);
    EXCEPTION WHEN unique_violation THEN
        RAISE EXCEPTION 'This account has already joined the network'
            USING ERRCODE = 'unique_violation';
    END;

    -- backing: the inviter backs their invitee (Rule: chains form on joining).
    INSERT INTO public.backing (backer_id, backed_id)
    VALUES (v_invitation.inviter_id, v_member_id);

    -- Mark redeemed. The status guard makes double redemption a no-op race loss.
    UPDATE public.invitation
    SET status = 'redeemed',
        redeemed_by_auth_id = v_new_user_id,
        redeemed_at = timezone('utc'::text, now())
    WHERE id = v_invitation.id AND status = 'pending';

    IF NOT FOUND THEN
        RAISE EXCEPTION 'Invalid or expired invitation' USING ERRCODE = 'invalid_parameter_value';
    END IF;

    RETURN jsonb_build_object(
        'success', true,
        'member_id', v_member_id,
        'auth_user_id', v_new_user_id,
        'email', v_email,
        'inviter_id', v_invitation.inviter_id,
        'joined_via_invitation_id', v_invitation.id
    );
END;
$$;

NOTIFY pgrst, 'reload schema';
