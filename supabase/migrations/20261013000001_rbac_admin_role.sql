-- ==============================================================================
-- S1 — RBAC HARDENING: ADMIN STATUS AS ENFORCED DATA (PLAN.md §5)
--
-- Problem: admin status lives in free-text `member.metadata->>'role' = 'admin'`.
-- Today only DEFINER paths can write member rows, so it is not client-exploitable,
-- but it is fragile: no dedup, no audit of who granted, no data-level "at least
-- two admins" control (plan §6.1), and any script touching `metadata` can mint
-- or destroy admins silently.
--
-- Changes (all existing call-sites keep their behaviour — `is_admin()` semantics
-- are preserved; only the function body changes):
--   1. member_role: DEFINER-only-writable role ledger (grant/revoke with actor
--      attribution — the audit trail lives in the row).
--   2. is_admin(): rewritten to read member_role. The free-text metadata channel
--      becomes dead data (proven by test_rbac.sql).
--   3. Backfill: metadata->>'role'='admin' rows → member_role; role key stripped
--      from member.metadata everywhere.
--   4. grant_admin / revoke_admin RPCs: admin-only, caller ≠ target, revoke
--      refused when fewer than two admins would remain.
--   5. redeem_invitation: member.metadata no longer carries a `role` key at all.
-- ==============================================================================

-- ------------------------------------------------------------------------------
-- 1. member_role (DEFINER-only writes; audited in-row)
-- ------------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.member_role (
    member_id  UUID PRIMARY KEY REFERENCES public.member(id) ON DELETE RESTRICT,
    role       TEXT NOT NULL
        CONSTRAINT member_role_role_valid CHECK (role = 'admin'),
    granted_by UUID NOT NULL REFERENCES public.member(id) ON DELETE RESTRICT,
    granted_at TIMESTAMPTZ NOT NULL DEFAULT timezone('utc'::text, now()),
    revoked_by UUID REFERENCES public.member(id) ON DELETE RESTRICT,
    revoked_at TIMESTAMPTZ,

    -- A revoked role cannot sit undecided: revoke always names an actor.
    CONSTRAINT member_role_revokes_paired CHECK (
        (revoked_at IS NULL) = (revoked_by IS NULL)
    )
    -- Note: there is deliberately no "granted_by <> member_id" constraint.
    -- Bootstrap (backfill + seed) must self-grant the first admins; the
    -- anti-self-grant rule is enforced behaviorally in the RPCs (§4).
);

COMMENT ON TABLE public.member_role IS
    'RBAC: admin status as enforced data (PLAN S1). Only SECURITY DEFINER RPCs and the service role write here; re-granting a revoked role reuses the row.';

ALTER TABLE public.member_role ENABLE ROW LEVEL SECURITY;

-- Clients: read-only, admin-only visibility. Writes DEFINER-only.
REVOKE ALL ON public.member_role FROM anon, authenticated, PUBLIC;
GRANT SELECT ON public.member_role TO authenticated, service_role;
GRANT INSERT, UPDATE ON public.member_role TO service_role;

CREATE POLICY member_role_select_admin ON public.member_role
    FOR SELECT TO authenticated
    USING (public.is_admin());

-- ------------------------------------------------------------------------------
-- 2. Backfill from metadata and strip the dead key
--    (member is not append-only; the metadata edit is safe for DEFINER paths and
--     trg_member_prevent_tampering keeps updating updated_at automatically.)
-- ------------------------------------------------------------------------------
INSERT INTO public.member_role (member_id, role, granted_by)
SELECT m.id, 'admin', m.id
FROM public.member m
WHERE m.metadata->>'role' = 'admin'
ON CONFLICT (member_id) DO NOTHING;

UPDATE public.member
SET metadata = metadata - 'role'
WHERE metadata ? 'role';

-- ------------------------------------------------------------------------------
-- 3. is_admin(): consults member_role, not metadata. Same signature,
--    same STABLE/SECURITY DEFINER posture; all call-sites unchanged.
-- ------------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.is_admin()
RETURNS BOOLEAN
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
    SELECT EXISTS (
        SELECT 1
        FROM public.member_role r
        JOIN public.member m ON m.id = r.member_id
        WHERE m.auth_id = auth.uid()
          AND m.status = 'active'
          AND r.role = 'admin'
          AND r.revoked_at IS NULL
    );
$$;

COMMENT ON FUNCTION public.is_admin() IS
    'Active member holding a live (non-revoked) admin role in member_role.';

-- ------------------------------------------------------------------------------
-- 4. grant_admin / revoke_admin (admin-only; caller ≠ target; ≥2 admin floor)
--    Authorization runs BEFORE any target lookup: no existence probing for
--    non-admins (same discipline as activate_member / confirm_value_event).
-- ------------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.grant_admin(p_member_id UUID)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
    v_caller_member_id UUID;
    v_target_status    TEXT;
BEGIN
    IF auth.uid() IS NULL THEN
        RAISE EXCEPTION 'Authentication required' USING ERRCODE = 'insufficient_privilege';
    END IF;

    SELECT id INTO v_caller_member_id
    FROM public.member
    WHERE auth_id = auth.uid() AND status = 'active';

    IF v_caller_member_id IS NULL OR NOT public.is_admin() THEN
        RAISE EXCEPTION
            'Not authorized: only administrators can change admin roles'
            USING ERRCODE = 'insufficient_privilege';
    END IF;

    IF p_member_id = v_caller_member_id THEN
        RAISE EXCEPTION 'You cannot change your own admin role'
            USING ERRCODE = 'restrict_violation';
    END IF;

    SELECT status INTO v_target_status
    FROM public.member WHERE id = p_member_id;
    IF NOT FOUND THEN
        RAISE EXCEPTION 'Member not found' USING ERRCODE = 'no_data_found';
    END IF;
    IF v_target_status <> 'active' THEN
        RAISE EXCEPTION 'Only active members can be granted the admin role (status: %)',
            v_target_status
            USING ERRCODE = 'invalid_parameter_value';
    END IF;

    -- Insert if absent, revive if previously revoked; idempotent for a live row.
    INSERT INTO public.member_role (member_id, role, granted_by)
    VALUES (p_member_id, 'admin', v_caller_member_id)
    ON CONFLICT (member_id) DO UPDATE
        SET granted_by = v_caller_member_id,
            granted_at = timezone('utc'::text, now()),
            revoked_by = NULL,
            revoked_at = NULL
        WHERE public.member_role.revoked_at IS NOT NULL;

    RETURN jsonb_build_object(
        'success', true,
        'member_id', p_member_id,
        'role', 'admin',
        'granted_by', v_caller_member_id
    );
END;
$$;

CREATE OR REPLACE FUNCTION public.revoke_admin(p_member_id UUID)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
    v_caller_member_id UUID;
    v_remaining_admins INT;
BEGIN
    IF auth.uid() IS NULL THEN
        RAISE EXCEPTION 'Authentication required' USING ERRCODE = 'insufficient_privilege';
    END IF;

    SELECT id INTO v_caller_member_id
    FROM public.member
    WHERE auth_id = auth.uid() AND status = 'active';

    IF v_caller_member_id IS NULL OR NOT public.is_admin() THEN
        RAISE EXCEPTION
            'Not authorized: only administrators can change admin roles'
            USING ERRCODE = 'insufficient_privilege';
    END IF;

    IF p_member_id = v_caller_member_id THEN
        RAISE EXCEPTION 'You cannot revoke your own admin role'
            USING ERRCODE = 'restrict_violation';
    END IF;

    UPDATE public.member_role
    SET revoked_by = v_caller_member_id,
        revoked_at = timezone('utc'::text, now())
    WHERE member_id = p_member_id
      AND role = 'admin'
      AND revoked_at IS NULL
    RETURNING member_id INTO p_member_id;

    IF NOT FOUND THEN
        RAISE EXCEPTION 'Member is not currently an admin'
            USING ERRCODE = 'no_data_found';
    END IF;

    SELECT count(*) INTO v_remaining_admins
    FROM public.member_role
    WHERE role = 'admin' AND revoked_at IS NULL;

    -- Plan §6.1 "at least two admins", enforced as data.
    IF v_remaining_admins < 2 THEN
        RAISE EXCEPTION 'At least two administrators must remain'
            USING ERRCODE = 'restrict_violation';
    END IF;

    RETURN jsonb_build_object(
        'success', true,
        'member_id', p_member_id,
        'role', 'admin',
        'revoked_by', v_caller_member_id,
        'remaining_admins', v_remaining_admins
    );
END;
$$;

REVOKE ALL ON FUNCTION public.grant_admin(UUID) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.grant_admin(UUID) TO authenticated, service_role;
REVOKE ALL ON FUNCTION public.revoke_admin(UUID) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.revoke_admin(UUID) TO authenticated, service_role;

-- ------------------------------------------------------------------------------
-- 5. redeem_invitation: member.metadata no longer carries a role key.
--    (Re-emitted per repo convention; only the member-row metadata literal
--     changes — the token/join/backing logic is byte-identical.)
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
    -- 'pending' until an admin activates them via activate_member. No `role`
    -- key in metadata: the admin role lives in member_role (S1).
    INSERT INTO public.member (auth_id, standing_score, status, metadata)
    VALUES (v_new_user_id, 0, 'pending',
            jsonb_build_object('email', v_email))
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
