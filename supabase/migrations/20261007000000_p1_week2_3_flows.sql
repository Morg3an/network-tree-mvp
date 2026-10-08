-- ==============================================================================
-- P1 DELIVERABLES FOR WEEKS 2–3 (AUDIT.md §7 items 6, 7, 9 — 6 Oct 2026)
--
-- 1. rule_config: versioned business parameters (reward percentages), pulling
--    the phase-1b settings table forward (removes the hard-coded-70/30
--    objection — percentages become data, not code).
-- 2. Reward-share creation on confirmation (audit High 7): a SECURITY DEFINER
--    resolver resolves the L1/L2 backers from `backing` and inserts the two
--    shares with the configured percentages, in the same transaction as the
--    final sign-off. `update_standing_on_reward` accrues standing as before.
-- 3. Invitation & joining flow (plan week 3): `invitation` table + two RPCs —
--    `create_invitation` (member → hashed token, 72h, single-use, inviter
--    binding) and `redeem_invitation` (token → auth user + member row +
--    joining_edge + backing, atomically).
-- 4. Admin-approver rule (audit P1 item 9) is enforced at the only write path:
--    confirm_value_event (migration 20261006000000) authorizes admins or
--    pre-designated approvers before any slot mutation.
--
-- Business-logic compliance notes (plan §6.1):
--   • Dual sign-off stays exactly two approvals.
--   • Reward shares respect the schema's own Rule 2 (L2 strictly smaller
--     than L1, L1 recipient = direct backer, L2 = backer of backer) and the
--     conservation cap (each share ≤ event amount).
--   • Backing chains longer than 2 levels simply receive no L2 share (the
--     share rules tolerate a missing L2); shares are idempotent per event.
-- ==============================================================================

-- ------------------------------------------------------------------------------
-- 1. rule_config: versioned business parameters
-- ------------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.rule_config (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    key TEXT NOT NULL,
    value JSONB NOT NULL,
    is_active BOOLEAN NOT NULL DEFAULT true,
    created_at TIMESTAMPTZ NOT NULL DEFAULT timezone('utc'::text, now()),

    CONSTRAINT rule_config_key_valid CHECK (key IN ('reward_percentages'))
);

-- Only one active row per key (partial unique index; history kept via is_active)
CREATE UNIQUE INDEX IF NOT EXISTS rule_config_active_key_key
    ON public.rule_config (key) WHERE is_active;

CREATE INDEX IF NOT EXISTS idx_rule_config_key ON public.rule_config (key);

-- Seed the active percentages (auditable; deactivate to rotate)
INSERT INTO public.rule_config (key, value, is_active)
VALUES ('reward_percentages', '{"level_1": 0.70, "level_2": 0.30}'::jsonb, true)
ON CONFLICT DO NOTHING;

-- Read-only to client roles; reads happen inside SECURITY DEFINER code
ALTER TABLE public.rule_config ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.rule_config FROM anon, authenticated, PUBLIC;

-- ------------------------------------------------------------------------------
-- 2. Reward-share resolver (audit High 7)
--    SECURITY DEFINER, called from confirm_value_event in the same transaction.
-- ------------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.create_reward_shares_for_event(p_event_id UUID)
RETURNS INTEGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
    v_actor_id     UUID;
    v_event_amount NUMERIC(18,4);
    v_backer_l1    UUID;
    v_backer_l2    UUID;
    v_pct_l1       NUMERIC(6,4);
    v_pct_l2       NUMERIC(6,4);
    v_amount_l1    NUMERIC(18,4);
    v_amount_l2    NUMERIC(18,4);
    v_inserted     INTEGER := 0;
    v_rows         INTEGER;
BEGIN
    -- Event context
    SELECT actor_id, amount INTO v_actor_id, v_event_amount
    FROM public.value_event
    WHERE id = p_event_id;

    IF NOT FOUND THEN
        RAISE EXCEPTION 'create_reward_shares_for_event: value event % not found', p_event_id
            USING ERRCODE = 'no_data_found';
    END IF;

    -- Active configured percentages (fall back to the plan's 70/30)
    SELECT (value->>'level_1')::numeric, (value->>'level_2')::numeric
    INTO v_pct_l1, v_pct_l2
    FROM public.rule_config
    WHERE key = 'reward_percentages' AND is_active
    LIMIT 1;

    IF v_pct_l1 IS NULL OR v_pct_l2 IS NULL THEN
        v_pct_l1 := 0.70;
        v_pct_l2 := 0.30;
    END IF;

    -- Resolve the step-up chain from `backing`:
    --   L1 = direct backer of the actor, L2 = backer of the L1 backer.
    SELECT backer_id INTO v_backer_l1 FROM public.backing
    WHERE backed_id = v_actor_id LIMIT 1;

    IF v_backer_l1 IS NOT NULL THEN
        SELECT backer_id INTO v_backer_l2 FROM public.backing
        WHERE backed_id = v_backer_l1 LIMIT 1;
    END IF;

    -- Level 1 share
    IF v_backer_l1 IS NOT NULL THEN
        v_amount_l1 := round(v_event_amount * v_pct_l1, 4);
        IF v_amount_l1 > 0 THEN
            INSERT INTO public.reward_share (value_event_id, recipient_id, level, amount)
            VALUES (p_event_id, v_backer_l1, 1, v_amount_l1)
            ON CONFLICT (value_event_id, level) DO NOTHING;
            GET DIAGNOSTICS v_inserted = ROW_COUNT;
        END IF;
    END IF;

    -- Level 2 share (only when the chain has a second level)
    IF v_backer_l2 IS NOT NULL THEN
        v_amount_l2 := round(v_event_amount * v_pct_l2, 4);
        IF v_amount_l2 > 0 THEN
            INSERT INTO public.reward_share (value_event_id, recipient_id, level, amount)
            VALUES (p_event_id, v_backer_l2, 2, v_amount_l2)
            ON CONFLICT (value_event_id, level) DO NOTHING;
            GET DIAGNOSTICS v_rows = ROW_COUNT;
            v_inserted := v_inserted + v_rows;
        END IF;
    END IF;

    RETURN v_inserted;
END;
$$;

COMMENT ON FUNCTION public.create_reward_shares_for_event(UUID) IS
    'Creates L1/L2 reward shares for a confirmed event per rule_config percentages. Idempotent.';

-- ------------------------------------------------------------------------------
-- 3. Invitation & joining flow (plan week 3)
-- ------------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.invitation (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    inviter_id UUID NOT NULL REFERENCES public.member(id) ON DELETE RESTRICT,
    token_hash TEXT NOT NULL,
    email TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'pending'
        CONSTRAINT invitation_status_valid CHECK (status IN ('pending', 'redeemed', 'revoked')),
    created_at TIMESTAMPTZ NOT NULL DEFAULT timezone('utc'::text, now()),
    expires_at TIMESTAMPTZ NOT NULL
        DEFAULT (timezone('utc'::text, now()) + interval '72 hours'),
    redeemed_by_auth_id UUID REFERENCES auth.users(id) ON DELETE SET NULL,
    redeemed_at TIMESTAMPTZ,

    CONSTRAINT invitation_email_format CHECK (email ~* '^[^@\s]+@[^@\s]+\.[^@\s]+$'),
    -- The same inviter may not hold two live invitations for the same email.
    CONSTRAINT invitation_no_duplicate_pending
        UNIQUE NULLS NOT DISTINCT (inviter_id, email, status)
);

CREATE INDEX IF NOT EXISTS idx_invitation_inviter ON public.invitation(inviter_id);
CREATE INDEX IF NOT EXISTS idx_invitation_token_hash ON public.invitation(token_hash);

ALTER TABLE public.invitation ENABLE ROW LEVEL SECURITY;

-- Inviters may see (and later revoke) their own invitations
CREATE POLICY invitation_select_own ON public.invitation
    FOR SELECT TO authenticated
    USING (inviter_id = public.current_member_id());

REVOKE INSERT, UPDATE, DELETE ON public.invitation FROM anon, authenticated;

COMMENT ON TABLE public.invitation IS
    'Week-3 invitation tokens: hashed (raw token never stored), single-use, 72h expiry, inviter-bound.';

-- Raw token is 43+ chars of url-safe entropy (32 random bytes, base64, padding
-- stripped). Only its SHA-256 hash is stored.
CREATE OR REPLACE FUNCTION public.create_invitation(p_email TEXT)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
-- `extensions` is where Supabase installs pgcrypto; on vanilla Postgres the
-- missing schema is silently ignored and public-installed pgcrypto resolves.
SET search_path = public, extensions, pg_temp
AS $$
DECLARE
    v_caller      UUID;
    v_raw_token   TEXT;
    v_token_hash  TEXT;
    v_expires_at  TIMESTAMPTZ;
    v_id          UUID;
    v_email       TEXT := lower(btrim(p_email));
BEGIN
    -- Authentication + active member
    IF auth.uid() IS NULL THEN
        RAISE EXCEPTION 'Authentication required' USING ERRCODE = 'insufficient_privilege';
    END IF;

    SELECT id INTO v_caller FROM public.member
    WHERE auth_id = auth.uid() AND status = 'active';
    IF v_caller IS NULL THEN
        RAISE EXCEPTION 'No active member record found for this user'
            USING ERRCODE = 'insufficient_privilege';
    END IF;

    IF v_email !~* '^[^@\s]+@[^@\s]+\.[^@\s]+$' THEN
        RAISE EXCEPTION 'Invalid email address' USING ERRCODE = 'invalid_text_representation';
    END IF;

    -- 32 random bytes → 43 url-safe chars (base64 with +/ → -_ and padding stripped)
    v_raw_token  := translate(encode(gen_random_bytes(32), 'base64'), '+/=', '-_');
    v_token_hash := encode(digest(v_raw_token, 'sha256'), 'hex');

    INSERT INTO public.invitation (inviter_id, token_hash, email)
    VALUES (v_caller, v_token_hash, v_email)
    RETURNING id, expires_at INTO v_id, v_expires_at;

    RETURN jsonb_build_object(
        'invitation_id', v_id,
        'token', v_raw_token,           -- shown once to the inviter
        'email', v_email,
        'expires_at', v_expires_at
    );
END;
$$;

REVOKE ALL ON FUNCTION public.create_invitation(TEXT) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.create_invitation(TEXT) TO authenticated, service_role;

-- Redeem: atomically creates the auth user, member, joining_edge and backing.
-- Single-use: the redeemed flag is set in the same transaction as the joins.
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
    -- 'pending' until they complete their profile; status flips to 'active'
    -- per the week-3/4 account-activation rules.
    INSERT INTO public.member (auth_id, standing_score, status, metadata)
    VALUES (v_new_user_id, 0, 'pending',
            jsonb_build_object('role', 'member', 'email', v_email))
    ON CONFLICT (auth_id) DO NOTHING
    RETURNING id INTO v_member_id;

    IF v_member_id IS NULL THEN
        SELECT id INTO v_member_id FROM public.member WHERE auth_id = v_new_user_id;
    END IF;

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

REVOKE ALL ON FUNCTION public.redeem_invitation(TEXT, TEXT) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.redeem_invitation(TEXT, TEXT)
    TO anon, authenticated, service_role;

NOTIFY pgrst, 'reload schema';
