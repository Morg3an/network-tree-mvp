-- =============================================================================
-- Consent at signup and invitation, 12-character passwords for invited
-- accounts, and no destination waiting period once an admin verified KYC.
--
--   member_consent          one immutable row per policy a member accepted
--                           (or declined, for the optional ones), with the
--                           policy version, the source (signup | invitation)
--                           and the time. SELECT: own + admin. No client
--                           writes; enforce_immutable on UPDATE/DELETE and
--                           TRUNCATE. Proof of consent: erasure of a member
--                           keeps these rows unless the owner decides
--                           otherwise (Kenya DPA s. 32: the controller bears
--                           the burden of proving consent).
--   consent_policy_version()  the version string of the policy set in
--                           force ('2026-11-20'). The frontend sends the same
--                           constant (frontend/src/lib/policies.ts).
--   consent_payload_error(payload, source)  NULL when the payload is valid,
--                           else an end-user message. Shape:
--                             {policy_version, full_name, phone?, organisation?,
--                              accepted: {terms, privacy, reward_rules,
--                                         acceptable_use, age_18,
--                                         invitation_notice (invitation only)},
--                              marketing_email?: bool}
--   create_member_on_email_confirmation()  a GoTrue signup becomes a pending
--                           member only with a valid
--                           raw_user_meta_data->'signup' consent payload;
--                           without one no member row is created (fail
--                           closed; the user sees "no member record").
--   redeem_invitation(token, password, profile)  replaces
--                           redeem_invitation(text, text). The profile is the
--                           consent payload (22023 with the message above);
--                           a new account needs a password of at least 12
--                           characters (the gateway also checks length in
--                           bytes and breached/common passwords).
--   payout_freeze_ends_at(changed_at, hours, kyc_status, kyc_decided_at)
--                           IMMUTABLE. changed_at + hours, but no later than
--                           the KYC verification when the profile is
--                           `verified` and was decided at or after
--                           changed_at. A destination changed AFTER the
--                           verification keeps the full freeze (takeover
--                           protection). Used by set_payout_destination,
--                           request_redemption, process_redemption_request,
--                           dispatch_payout, payout_destination_email_context
--                           and GET /v1/payout-profile.
--
-- Reward maturity (reward_maturity.business_days, default 10) is unchanged.
--
-- Detection query (expect 0 rows):
--   SELECT 'member_without_consent' AS issue, m.id::text AS ref
--     FROM public.member m
--    WHERE m.created_at > (SELECT min(c0.recorded_at) FROM public.member_consent c0)
--      AND NOT EXISTS (SELECT 1 FROM public.member_consent c WHERE c.member_id = m.id)
--   UNION ALL
--   SELECT 'ungated_rpc', p.oid::regprocedure::text
--     FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
--    WHERE n.nspname = 'public' AND p.proname = 'redeem_invitation'
--      AND pg_get_functiondef(p.oid) NOT LIKE '%require_gateway_request()%'
--   UNION ALL
--   SELECT 'old_redeem_signature', 'redeem_invitation(text,text)'
--    WHERE to_regprocedure('public.redeem_invitation(text,text)') IS NOT NULL;
--   member_without_consent counts only members created after the first consent
--   row (owner-created members before the new flow are not flagged). Gateway
--   test fixtures create members without consent: run it locally right after
--   db reset.
-- =============================================================================

-- 1. Consent record ------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.member_consent (
    id          BIGINT      GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    member_id   UUID        NOT NULL REFERENCES public.member(id),
    policy      TEXT        NOT NULL,
    version     TEXT        NOT NULL,
    accepted    BOOLEAN     NOT NULL,
    source      TEXT        NOT NULL,
    recorded_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    CONSTRAINT member_consent_policy_valid CHECK (policy IN (
        'terms', 'privacy', 'reward_rules', 'acceptable_use', 'age_18', 'invitation_notice', 'marketing_email')),
    CONSTRAINT member_consent_source_valid CHECK (source IN ('signup', 'invitation')),
    CONSTRAINT member_consent_version_format CHECK (version ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}$')
);
CREATE INDEX IF NOT EXISTS member_consent_member_idx ON public.member_consent (member_id, recorded_at);

ALTER TABLE public.member_consent ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.member_consent FROM PUBLIC, anon, authenticated, service_role;
GRANT SELECT ON public.member_consent TO authenticated;
DO $$ BEGIN
    IF EXISTS (SELECT 1 FROM pg_class WHERE relname = 'member_consent_id_seq' AND relnamespace = 'public'::regnamespace) THEN
        EXECUTE 'REVOKE ALL ON SEQUENCE public.member_consent_id_seq FROM PUBLIC, anon, authenticated, service_role';
    END IF;
END $$;

DROP POLICY IF EXISTS member_consent_select_own ON public.member_consent;
CREATE POLICY member_consent_select_own ON public.member_consent
    FOR SELECT TO authenticated USING (member_id = public.current_member_id());
DROP POLICY IF EXISTS member_consent_select_admin ON public.member_consent;
CREATE POLICY member_consent_select_admin ON public.member_consent
    FOR SELECT TO authenticated USING (public.is_admin());

DROP TRIGGER IF EXISTS trg_member_consent_immutable ON public.member_consent;
CREATE TRIGGER trg_member_consent_immutable
    BEFORE UPDATE OR DELETE ON public.member_consent
    FOR EACH ROW EXECUTE FUNCTION public.enforce_immutable();
DROP TRIGGER IF EXISTS trg_member_consent_no_truncate ON public.member_consent;
CREATE TRIGGER trg_member_consent_no_truncate
    BEFORE TRUNCATE ON public.member_consent
    FOR EACH STATEMENT EXECUTE FUNCTION public.enforce_immutable();

CREATE OR REPLACE FUNCTION public.consent_policy_version()
RETURNS TEXT
LANGUAGE sql
IMMUTABLE
SET search_path = public, pg_temp
AS $$ SELECT '2026-11-20'::text $$;

-- NULL when valid; otherwise a message an end user can act on.
CREATE OR REPLACE FUNCTION public.consent_payload_error(p_payload JSONB, p_source TEXT)
RETURNS TEXT
LANGUAGE plpgsql
IMMUTABLE
SET search_path = public, pg_temp
AS $$
DECLARE
    v_required TEXT[] := ARRAY['terms', 'privacy', 'reward_rules', 'acceptable_use', 'age_18'];
    v_key      TEXT;
    v_name     TEXT;
BEGIN
    IF p_payload IS NULL OR jsonb_typeof(p_payload) <> 'object'
       OR jsonb_typeof(p_payload->'accepted') IS DISTINCT FROM 'object' THEN
        RETURN 'Accept every required policy (marked *) to continue';
    END IF;
    IF p_payload->>'policy_version' IS DISTINCT FROM public.consent_policy_version() THEN
        RETURN 'The policies changed while you were signing up. Reload the page and accept the current version.';
    END IF;
    IF p_source = 'invitation' THEN
        v_required := v_required || 'invitation_notice'::text;
    END IF;
    FOREACH v_key IN ARRAY v_required LOOP
        IF (p_payload->'accepted'->v_key) IS DISTINCT FROM 'true'::jsonb THEN
            RETURN 'Accept every required policy (marked *) to continue';
        END IF;
    END LOOP;
    v_name := regexp_replace(btrim(coalesce(p_payload->>'full_name', '')), '\s+', ' ', 'g');
    IF length(v_name) < 2 OR length(v_name) > 140 THEN
        RETURN 'Enter your full name (2 to 140 characters)';
    END IF;
    IF coalesce(btrim(p_payload->>'phone'), '') <> ''
       AND btrim(p_payload->>'phone') !~ '^\+?[0-9 ()-]{7,20}$' THEN
        RETURN 'Enter a valid phone number, or leave it empty';
    END IF;
    IF length(coalesce(p_payload->>'organisation', '')) > 140 THEN
        RETURN 'Organisation must be at most 140 characters';
    END IF;
    IF p_payload ? 'marketing_email' AND jsonb_typeof(p_payload->'marketing_email') <> 'boolean' THEN
        RETURN 'Invalid choice for product updates';
    END IF;
    RETURN NULL;
END;
$$;

-- Owner-only helper: the member metadata a valid payload contributes.
CREATE OR REPLACE FUNCTION public.consent_profile_metadata(p_payload JSONB)
RETURNS JSONB
LANGUAGE sql
IMMUTABLE
SET search_path = public, pg_temp
AS $$
    SELECT jsonb_strip_nulls(jsonb_build_object(
        'full_name', regexp_replace(btrim(p_payload->>'full_name'), '\s+', ' ', 'g'),
        'phone', nullif(btrim(coalesce(p_payload->>'phone', '')), ''),
        'organisation', nullif(btrim(coalesce(p_payload->>'organisation', '')), '')))
$$;

-- Owner-only: writes one row per required policy plus marketing_email.
CREATE OR REPLACE FUNCTION public.record_member_consent(p_member_id UUID, p_payload JSONB, p_source TEXT)
RETURNS VOID
LANGUAGE plpgsql
SET search_path = public, pg_temp
AS $$
DECLARE
    v_policies TEXT[] := ARRAY['terms', 'privacy', 'reward_rules', 'acceptable_use', 'age_18'];
    v_key      TEXT;
BEGIN
    IF p_source = 'invitation' THEN
        v_policies := v_policies || 'invitation_notice'::text;
    END IF;
    FOREACH v_key IN ARRAY v_policies LOOP
        INSERT INTO public.member_consent (member_id, policy, version, accepted, source)
        VALUES (p_member_id, v_key, public.consent_policy_version(), true, p_source);
    END LOOP;
    INSERT INTO public.member_consent (member_id, policy, version, accepted, source)
    VALUES (p_member_id, 'marketing_email', public.consent_policy_version(),
            coalesce((p_payload->>'marketing_email')::boolean, false), p_source);
END;
$$;

-- 2. Signup trigger: a member only with consent ---------------------------------
CREATE OR REPLACE FUNCTION public.create_member_on_email_confirmation()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
    v_email     TEXT;
    v_signup    JSONB;
    v_member_id UUID;
BEGIN
    -- First confirmation of a GoTrue-managed signup only (GoTrue writes
    -- `email_verified` into raw_user_meta_data). Seed fixtures and
    -- redeem_invitation rows never set that key.
    IF NEW.email IS NULL OR NEW.email_confirmed_at IS NULL THEN
        RETURN NEW;
    END IF;
    IF TG_OP = 'UPDATE' AND OLD.email_confirmed_at IS NOT NULL THEN
        RETURN NEW;
    END IF;
    IF NOT COALESCE(NEW.raw_user_meta_data ? 'email_verified', false) THEN
        RETURN NEW;
    END IF;

    v_email := lower(btrim(NEW.email));
    IF v_email !~* '^[^@\s]+@[^@\s]+\.[^@\s]+$' THEN
        RETURN NEW;
    END IF;

    -- Fail closed: no consent, no member. Never raise here (it would break
    -- GoTrue's own transaction); the signup page validates first.
    v_signup := NEW.raw_user_meta_data->'signup';
    IF public.consent_payload_error(v_signup, 'signup') IS NOT NULL THEN
        RAISE WARNING 'signup without valid consent: no member created for auth user %', NEW.id;
        RETURN NEW;
    END IF;

    INSERT INTO public.member (auth_id, standing_score, status, metadata)
    VALUES (NEW.id, 0, 'pending',
            jsonb_build_object('email', v_email, 'joined_via', 'signup')
              || public.consent_profile_metadata(v_signup))
    ON CONFLICT (auth_id) DO NOTHING
    RETURNING id INTO v_member_id;

    IF v_member_id IS NOT NULL THEN
        PERFORM public.record_member_consent(v_member_id, v_signup, 'signup');
    END IF;
    RETURN NEW;
END;
$$;

-- 2b. Invitation redemption with consent and a 12-character password ------------
DROP FUNCTION IF EXISTS public.redeem_invitation(text, text);
CREATE OR REPLACE FUNCTION public.redeem_invitation(p_token text, p_password text, p_profile jsonb)
RETURNS jsonb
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
    v_error       TEXT;
    v_profile     JSONB;
BEGIN
    PERFORM public.require_gateway_request();
    IF p_token IS NULL OR btrim(p_token) = '' THEN
        RAISE EXCEPTION 'Invitation token is required' USING ERRCODE = 'invalid_parameter_value';
    END IF;

    v_token_hash := encode(digest(btrim(p_token), 'sha256'), 'hex');

    SELECT * INTO v_invitation
    FROM public.invitation
    WHERE token_hash = v_token_hash
    LIMIT 1
    FOR UPDATE;

    -- Same message for unknown / expired / already-redeemed / revoked.
    IF NOT FOUND
       OR v_invitation.status <> 'pending'
       OR v_invitation.expires_at <= timezone('utc'::text, now()) THEN
        RAISE EXCEPTION 'Invalid or expired invitation' USING ERRCODE = 'invalid_parameter_value';
    END IF;

    v_error := public.consent_payload_error(p_profile, 'invitation');
    IF v_error IS NOT NULL THEN
        RAISE EXCEPTION '%', v_error USING ERRCODE = 'invalid_parameter_value';
    END IF;
    v_profile := public.consent_profile_metadata(p_profile);

    v_email := v_invitation.email;

    SELECT id INTO v_new_user_id FROM auth.users WHERE email = v_email LIMIT 1;

    IF v_new_user_id IS NOT NULL THEN
        -- Existing account: binding requires that account's own session.
        IF auth.uid() IS DISTINCT FROM v_new_user_id THEN
            RAISE EXCEPTION
                'An account already exists for this email. Sign in with that account, then open the invitation link again.'
                USING ERRCODE = 'insufficient_privilege';
        END IF;
    ELSE
        IF p_password IS NULL OR length(p_password) < 12 THEN
            RAISE EXCEPTION 'Password must be at least 12 characters' USING ERRCODE = 'invalid_parameter_value';
        END IF;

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
            jsonb_build_object('full_name', v_profile->>'full_name',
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
    END IF;

    INSERT INTO public.member (auth_id, standing_score, status, metadata)
    VALUES (v_new_user_id, 0, 'pending',
            jsonb_build_object('email', v_email, 'joined_via', 'invitation') || v_profile)
    ON CONFLICT (auth_id) DO NOTHING
    RETURNING id INTO v_member_id;

    IF v_member_id IS NULL THEN
        SELECT id INTO v_member_id FROM public.member WHERE auth_id = v_new_user_id;
    END IF;

    INSERT INTO public.identity_signal (member_id, signal, source)
    VALUES (v_member_id, 'email_verified', 'auth')
    ON CONFLICT (member_id, signal) DO NOTHING;

    BEGIN
        INSERT INTO public.joining_edge (inviter_id, invitee_id)
        VALUES (v_invitation.inviter_id, v_member_id);
    EXCEPTION WHEN unique_violation THEN
        RAISE EXCEPTION 'This account has already joined the network'
            USING ERRCODE = 'unique_violation';
    END;

    INSERT INTO public.backing (backer_id, backed_id)
    VALUES (v_invitation.inviter_id, v_member_id);

    PERFORM public.record_member_consent(v_member_id, p_profile, 'invitation');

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

-- 2c. Freeze helper (pure; the gateway's GET /v1/payout-profile calls it too) ---
CREATE OR REPLACE FUNCTION public.payout_freeze_ends_at(
    p_changed_at TIMESTAMPTZ, p_freeze_hours INT, p_kyc_status TEXT, p_kyc_decided_at TIMESTAMPTZ)
RETURNS TIMESTAMPTZ
LANGUAGE sql
IMMUTABLE
SET search_path = public, pg_temp
AS $$
    SELECT CASE
        WHEN p_kyc_status = 'verified' AND p_kyc_decided_at >= p_changed_at
            THEN LEAST(p_changed_at + make_interval(hours => coalesce(p_freeze_hours, 72)), p_kyc_decided_at)
        ELSE p_changed_at + make_interval(hours => coalesce(p_freeze_hours, 72))
    END
$$;

-- 3. Freeze waiver: the five payout functions use payout_freeze_ends_at (bodies otherwise unchanged).
CREATE OR REPLACE FUNCTION public.set_payout_destination(p_method text, p_phone text DEFAULT NULL::text, p_bank_name text DEFAULT NULL::text, p_account_number text DEFAULT NULL::text, p_account_name text DEFAULT NULL::text)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
DECLARE
    v_member  UUID;
    v_phone   TEXT;
    v_bank    TEXT;
    v_account TEXT;
    v_holder  TEXT;
    v_old     public.payout_destination%ROWTYPE;
    v_row     public.payout_destination%ROWTYPE;
    v_freeze  NUMERIC;
    v_open    INT;
BEGIN
    PERFORM public.require_gateway_request();
    SELECT id INTO v_member FROM public.member WHERE auth_id = auth.uid() AND status = 'active';
    IF v_member IS NULL THEN
        RAISE EXCEPTION 'No active member record found for this user' USING ERRCODE = 'insufficient_privilege';
    END IF;

    IF p_method = 'mpesa' THEN
        v_phone := public.normalize_ke_phone(p_phone);
    ELSIF p_method = 'bank' THEN
        v_bank    := regexp_replace(btrim(coalesce(p_bank_name, '')), '\s+', ' ', 'g');
        v_account := upper(regexp_replace(coalesce(p_account_number, ''), '[\s-]', '', 'g'));
        v_holder  := regexp_replace(btrim(coalesce(p_account_name, '')), '\s+', ' ', 'g');
        IF char_length(v_bank) NOT BETWEEN 2 AND 100 OR v_bank ~ '[[:cntrl:]]' THEN
            RAISE EXCEPTION 'Enter the bank name (2 to 100 characters)' USING ERRCODE = 'invalid_parameter_value';
        END IF;
        IF v_account !~ '^[0-9A-Z]{4,34}$' THEN
            RAISE EXCEPTION 'Enter the account number (4 to 34 letters or digits)' USING ERRCODE = 'invalid_parameter_value';
        END IF;
        IF char_length(v_holder) NOT BETWEEN 2 AND 140 OR v_holder ~ '[[:cntrl:]]' THEN
            RAISE EXCEPTION 'Enter the name on the account (2 to 140 characters)' USING ERRCODE = 'invalid_parameter_value';
        END IF;
    ELSE
        RAISE EXCEPTION 'Payout method must be mpesa or bank' USING ERRCODE = 'invalid_parameter_value';
    END IF;

    -- Same lock as request_redemption: a destination change and a request of
    -- this member never interleave.
    PERFORM pg_advisory_xact_lock(hashtextextended('redemption:' || v_member::text, 0));

    SELECT * INTO v_old FROM public.payout_destination WHERE member_id = v_member FOR UPDATE;
    IF FOUND AND v_old.method = p_method
       AND v_old.phone IS NOT DISTINCT FROM v_phone
       AND v_old.bank_name IS NOT DISTINCT FROM v_bank
       AND v_old.account_number IS NOT DISTINCT FROM v_account
       AND v_old.account_name IS NOT DISTINCT FROM v_holder THEN
        v_row := v_old;
    ELSE
        INSERT INTO public.payout_destination (member_id, method, phone, bank_name, account_number, account_name)
        VALUES (v_member, p_method, v_phone, v_bank, v_account, v_holder)
        ON CONFLICT (member_id) DO UPDATE SET
            method = EXCLUDED.method, phone = EXCLUDED.phone, bank_name = EXCLUDED.bank_name,
            account_number = EXCLUDED.account_number, account_name = EXCLUDED.account_name,
            version = public.payout_destination.version + 1, changed_at = now()
        RETURNING * INTO v_row;

        PERFORM public.outbox_enqueue('email.payout_destination_changed',
            'payout-destination:' || v_member || ':' || v_row.version,
            jsonb_build_object('member_id', v_member, 'version', v_row.version));
    END IF;

    SELECT (value->>'destination_freeze_hours')::numeric INTO v_freeze
      FROM public.rule_config WHERE key = 'payout_controls' AND is_active LIMIT 1;
    SELECT count(*) INTO v_open FROM public.redemption_request
     WHERE member_id = v_member AND status IN ('pending', 'processing')
       AND destination_version IS DISTINCT FROM v_row.version;

    RETURN jsonb_build_object(
        'status', CASE WHEN v_row.version IS NOT DISTINCT FROM v_old.version THEN 'unchanged' ELSE 'saved' END,
        'method', v_row.method,
        'destination_hint', public.payout_destination_hint(v_row.method, v_row.phone, v_row.bank_name, v_row.account_number),
        'version', v_row.version,
        'changed_at', v_row.changed_at,
        'payouts_available_at', public.payout_freeze_ends_at(v_row.changed_at, v_freeze::int,
            (SELECT kyc_status FROM public.member_payout_profile WHERE member_id = v_member),
            (SELECT kyc_decided_at FROM public.member_payout_profile WHERE member_id = v_member)),
        'open_requests_affected', v_open);
END;
$function$;

CREATE OR REPLACE FUNCTION public.request_redemption(request_amount numeric, currency_code text DEFAULT NULL::text)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
DECLARE
    v_caller_member_id UUID;
    v_payable          NUMERIC;
    v_maturing         NUMERIC;
    v_points_used      NUMERIC;
    v_liquid           NUMERIC;
    v_min_points       NUMERIC;
    v_conversion_rate  NUMERIC;
    v_currency         TEXT;
    v_fiat_value       NUMERIC;
    v_request_id       UUID;
    v_controls         JSONB;
    v_tax              JSONB;
    v_dest             public.payout_destination%ROWTYPE;
    v_available_at     TIMESTAMPTZ;
    v_day_start        TIMESTAMPTZ;
    v_member_today     NUMERIC;
    v_rate             NUMERIC;
    v_tax_withheld     NUMERIC;
    v_hint             TEXT;
BEGIN
    PERFORM public.require_gateway_request();  -- Phase 6 (20261113000000)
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

    IF request_amount IS NULL OR NOT request_amount > 0 THEN
        RAISE EXCEPTION 'The requested amount must be greater than zero'
            USING ERRCODE = 'invalid_parameter_value';
    END IF;

    -- Serialize redemption requests (and destination changes) per member.
    PERFORM pg_advisory_xact_lock(
        hashtextextended('redemption:' || v_caller_member_id::text, 0));

    SELECT value INTO v_controls FROM public.rule_config WHERE key = 'payout_controls' AND is_active LIMIT 1;
    SELECT value INTO v_tax FROM public.rule_config WHERE key = 'payout_tax' AND is_active LIMIT 1;
    IF v_controls IS NULL OR v_tax IS NULL THEN
        RAISE EXCEPTION 'Payouts are not configured yet. Please try again later.'
            USING ERRCODE = 'invalid_parameter_value';
    END IF;
    IF (v_controls->>'paused')::boolean THEN
        RAISE EXCEPTION 'Payouts are paused at the moment. Your balance is safe; please try again later.'
            USING ERRCODE = 'invalid_parameter_value';
    END IF;

    IF NOT EXISTS (SELECT 1 FROM public.member_payout_profile WHERE member_id = v_caller_member_id) THEN
        RAISE EXCEPTION 'Add your legal name and KRA PIN before requesting a payout'
            USING ERRCODE = 'invalid_parameter_value';
    END IF;
    SELECT * INTO v_dest FROM public.payout_destination WHERE member_id = v_caller_member_id;
    IF NOT FOUND THEN
        RAISE EXCEPTION 'Add a payout destination before requesting a payout'
            USING ERRCODE = 'invalid_parameter_value';
    END IF;
    -- No waiting period once an admin verified the profile after this destination was saved.
    v_available_at := public.payout_freeze_ends_at(v_dest.changed_at, (v_controls->>'destination_freeze_hours')::int,
        (SELECT kyc_status FROM public.member_payout_profile WHERE member_id = v_caller_member_id),
        (SELECT kyc_decided_at FROM public.member_payout_profile WHERE member_id = v_caller_member_id));
    IF v_available_at > now() THEN
        RAISE EXCEPTION 'Your payout destination changed recently. Payouts resume at % (East Africa Time), or as soon as an administrator verifies your payout details.',
            to_char(v_available_at AT TIME ZONE 'Africa/Nairobi', 'YYYY-MM-DD HH24:MI')
            USING ERRCODE = 'invalid_parameter_value';
    END IF;

    -- Authoritative available balance (AGENTS.md §5.4).
    SELECT COALESCE(SUM(rs.amount) FILTER (
               WHERE rs.status = 'payable'
                  OR (rs.status IN ('accrued', 'reinstated') AND rs.payable_at <= now())), 0),
           COALESCE(SUM(rs.amount) FILTER (
               WHERE rs.status IN ('accrued', 'reinstated') AND rs.payable_at > now()), 0)
      INTO v_payable, v_maturing
    FROM public.reward_share rs
    WHERE rs.recipient_id = v_caller_member_id;

    SELECT COALESCE(SUM(rr.points_deducted), 0) INTO v_points_used
    FROM public.redemption_request rr
    WHERE rr.member_id = v_caller_member_id
      AND rr.status IN ('pending', 'processing', 'paid');

    v_liquid := v_payable - v_points_used;

    SELECT (value->>'min_points')::numeric, (value->>'conversion_rate')::numeric
    INTO v_min_points, v_conversion_rate
    FROM public.rule_config
    WHERE key = 'cash_redemption' AND is_active
    LIMIT 1;

    v_min_points := COALESCE(v_min_points, 0);
    v_conversion_rate := COALESCE(v_conversion_rate, 1.0);

    IF request_amount < v_min_points THEN
        RAISE EXCEPTION 'Minimum redeemable points is %', v_min_points
            USING ERRCODE = 'invalid_parameter_value';
    END IF;

    IF request_amount > v_liquid THEN
        IF v_maturing > 0 THEN
            RAISE EXCEPTION
                'Insufficient available balance: %. Requested %. A further % becomes available as your rewards mature.',
                v_liquid, request_amount, v_maturing
                USING ERRCODE = 'invalid_parameter_value';
        END IF;
        RAISE EXCEPTION
            'Insufficient available balance: %. Requested %.', v_liquid, request_amount
            USING ERRCODE = 'invalid_parameter_value';
    END IF;

    v_currency := public.active_currency();
    IF v_currency IS NULL THEN
        RAISE EXCEPTION
            'No active currency_default rule is configured; the redemption target currency is undefined'
            USING ERRCODE = 'invalid_parameter_value';
    END IF;

    IF currency_code IS NOT NULL
       AND UPPER(TRIM(currency_code)) <> v_currency THEN
        RAISE EXCEPTION
            'Currency mismatch: payouts are issued in % only', v_currency
            USING ERRCODE = 'invalid_parameter_value';
    END IF;

    v_fiat_value := round(request_amount * v_conversion_rate, 4);
    IF v_fiat_value <> trunc(v_fiat_value) THEN
        RAISE EXCEPTION 'Payouts are made in whole % amounts: % points convert to % %. Choose an amount that converts to a whole number.',
            v_currency, request_amount, v_fiat_value, v_currency
            USING ERRCODE = 'invalid_parameter_value';
    END IF;

    IF v_fiat_value > (v_controls->>'max_per_payout')::numeric THEN
        RAISE EXCEPTION 'A single payout is limited to % %', (v_controls->>'max_per_payout')::numeric, v_currency
            USING ERRCODE = 'invalid_parameter_value';
    END IF;

    v_day_start := date_trunc('day', now() AT TIME ZONE 'Africa/Nairobi') AT TIME ZONE 'Africa/Nairobi';
    SELECT COALESCE(SUM(fiat_value), 0) INTO v_member_today
      FROM public.redemption_request
     WHERE member_id = v_caller_member_id AND status <> 'rejected' AND created_at >= v_day_start;
    IF v_member_today + v_fiat_value > (v_controls->>'max_per_member_day')::numeric THEN
        RAISE EXCEPTION 'Payout requests are limited to % % per day; % % remain today.',
            (v_controls->>'max_per_member_day')::numeric, v_currency,
            floor(greatest((v_controls->>'max_per_member_day')::numeric - v_member_today, 0))::bigint, v_currency
            USING ERRCODE = 'invalid_parameter_value';
    END IF;

    v_rate := coalesce((v_tax->>'withholding_rate')::numeric, 0);
    v_tax_withheld := CASE WHEN v_fiat_value > coalesce((v_tax->>'threshold')::numeric, 0)
                           THEN ceil(v_fiat_value * v_rate) ELSE 0 END;
    v_hint := public.payout_destination_hint(v_dest.method, v_dest.phone, v_dest.bank_name, v_dest.account_number);

    INSERT INTO public.redemption_request
        (member_id, points_deducted, fiat_value, currency, status, metadata,
         destination_method, destination_hint, destination_version,
         gross_amount, tax_rate, tax_withheld, net_amount)
    VALUES
        (v_caller_member_id, request_amount, v_fiat_value, v_currency, 'pending', '{}'::jsonb,
         v_dest.method, v_hint, v_dest.version,
         v_fiat_value, v_rate, v_tax_withheld, v_fiat_value - v_tax_withheld)
    RETURNING id INTO v_request_id;

    RETURN jsonb_build_object(
        'success', true,
        'request_id', v_request_id,
        'request_amount', request_amount,
        'points_deducted', request_amount,
        'fiat_value', v_fiat_value,
        'currency', v_currency,
        'status', 'pending',
        'gross_amount', v_fiat_value,
        'tax_withheld', v_tax_withheld,
        'net_amount', v_fiat_value - v_tax_withheld,
        'destination_hint', v_hint
    );
END;
$function$;

CREATE OR REPLACE FUNCTION public.process_redemption_request(p_request_id uuid, p_status text, p_reason text DEFAULT NULL::text, p_payment_reference text DEFAULT NULL::text)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
DECLARE
    v_caller_member_id UUID;
    v_req              public.redemption_request%ROWTYPE;
    v_controls         JSONB;
    v_profile          public.member_payout_profile%ROWTYPE;
    v_dest             public.payout_destination%ROWTYPE;
    v_day_start        TIMESTAMPTZ;
    v_global_today     NUMERIC;
    v_ref              TEXT := upper(btrim(coalesce(p_payment_reference, '')));
BEGIN
    PERFORM public.require_gateway_request();  -- Phase 6 (20261113000000)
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

    IF p_status IS NULL OR p_status NOT IN ('processing', 'paid', 'rejected') THEN
        RAISE EXCEPTION 'Target status must be processing, paid, or rejected'
            USING ERRCODE = 'invalid_parameter_value';
    END IF;

    -- Locked: concurrent decisions on one request serialize; the second sees
    -- the first's status and gets 23001 below.
    SELECT * INTO v_req FROM public.redemption_request WHERE id = p_request_id FOR UPDATE;
    IF NOT FOUND THEN
        RAISE EXCEPTION 'Redemption request not found' USING ERRCODE = 'no_data_found';
    END IF;

    -- Maker-checker (§9.4): the requester never decides their own payout.
    IF v_req.member_id = v_caller_member_id THEN
        RAISE EXCEPTION 'Another administrator must decide your own redemption request'
            USING ERRCODE = 'insufficient_privilege';
    END IF;

    IF v_req.status IN ('paid', 'rejected')
       OR (v_req.status = 'processing' AND p_status = 'processing')
       OR (v_req.status = 'pending' AND p_status = 'paid') THEN
        RAISE EXCEPTION 'Request % cannot move from % to %', p_request_id, v_req.status, p_status
            USING ERRCODE = 'restrict_violation';
    END IF;

    IF p_status = 'rejected' THEN
        UPDATE public.redemption_request
           SET status = 'rejected', decided_at = now(), decided_by = v_caller_member_id, decided_reason = p_reason
         WHERE id = p_request_id;
        RETURN jsonb_build_object('success', true, 'request_id', p_request_id, 'status', 'rejected',
                                  'decided_by', v_caller_member_id);
    END IF;

    -- processing (the approval) and paid move money: every check again.
    IF v_req.gross_amount IS NULL THEN
        RAISE EXCEPTION 'This request predates payout profiles. Reject it and ask the member to request again.'
            USING ERRCODE = 'invalid_parameter_value';
    END IF;
    SELECT value INTO v_controls FROM public.rule_config WHERE key = 'payout_controls' AND is_active LIMIT 1;
    IF v_controls IS NULL OR (v_controls->>'paused')::boolean THEN
        RAISE EXCEPTION 'Payouts are paused. Unpause payout_controls before approving or paying.'
            USING ERRCODE = 'invalid_parameter_value';
    END IF;
    SELECT * INTO v_profile FROM public.member_payout_profile WHERE member_id = v_req.member_id;
    IF NOT FOUND OR v_profile.kyc_status <> 'verified' THEN
        RAISE EXCEPTION 'The member''s legal name and KRA PIN are not verified yet'
            USING ERRCODE = 'invalid_parameter_value';
    END IF;
    SELECT * INTO v_dest FROM public.payout_destination WHERE member_id = v_req.member_id;
    IF NOT FOUND OR v_dest.version <> v_req.destination_version THEN
        RAISE EXCEPTION 'The member changed their payout destination after this request. Reject it; they can request again.'
            USING ERRCODE = 'invalid_parameter_value';
    END IF;
    IF public.payout_freeze_ends_at(v_dest.changed_at, (v_controls->>'destination_freeze_hours')::int,
           v_profile.kyc_status, v_profile.kyc_decided_at) > now() THEN
        RAISE EXCEPTION 'The member''s payout destination is still in its waiting period'
            USING ERRCODE = 'invalid_parameter_value';
    END IF;

    IF p_status = 'processing' THEN
        -- Global daily cap over approvals (East Africa days), serialized.
        PERFORM pg_advisory_xact_lock(hashtextextended('payout-global-day', 0));
        v_day_start := date_trunc('day', now() AT TIME ZONE 'Africa/Nairobi') AT TIME ZONE 'Africa/Nairobi';
        SELECT COALESCE(SUM(gross_amount), 0) INTO v_global_today
          FROM public.redemption_request
         WHERE approved_at >= v_day_start AND status IN ('processing', 'paid');
        IF v_global_today + v_req.gross_amount > (v_controls->>'max_global_day')::numeric THEN
            RAISE EXCEPTION 'Today''s payout limit of % % is reached; % % remain. Approve it tomorrow or raise payout_controls.max_global_day.',
                (v_controls->>'max_global_day')::numeric, v_req.currency,
                floor(greatest((v_controls->>'max_global_day')::numeric - v_global_today, 0))::bigint, v_req.currency
                USING ERRCODE = 'invalid_parameter_value';
        END IF;

        UPDATE public.redemption_request
           SET status = 'processing', decided_at = now(), decided_by = v_caller_member_id,
               decided_reason = p_reason, approved_by = v_caller_member_id, approved_at = now()
         WHERE id = p_request_id;
        RETURN jsonb_build_object('success', true, 'request_id', p_request_id, 'status', 'processing',
                                  'decided_by', v_caller_member_id);
    END IF;

    -- paid
    IF v_ref !~ '^[A-Z0-9][A-Z0-9/-]{5,39}$' THEN
        RAISE EXCEPTION 'Enter the payment reference (the M-Pesa or bank transaction code, 6 to 40 letters or digits)'
            USING ERRCODE = 'invalid_parameter_value';
    END IF;

    UPDATE public.redemption_request
       SET status = 'paid', decided_at = now(), decided_by = v_caller_member_id,
           decided_reason = p_reason, payment_reference = v_ref
     WHERE id = p_request_id;

    INSERT INTO public.payout_tax_record
        (request_id, member_id, legal_name, kra_pin, currency, gross_amount, tax_rate, tax_withheld,
         net_amount, destination_method, destination_hint, payment_reference, approved_by, approved_at,
         paid_by, paid_at)
    VALUES
        (v_req.id, v_req.member_id, v_profile.legal_name, v_profile.kra_pin, v_req.currency,
         v_req.gross_amount, v_req.tax_rate, v_req.tax_withheld, v_req.net_amount,
         v_req.destination_method, v_req.destination_hint, v_ref, v_req.approved_by, v_req.approved_at,
         v_caller_member_id, now());

    RETURN jsonb_build_object('success', true, 'request_id', p_request_id, 'status', 'paid',
                              'decided_by', v_caller_member_id, 'payment_reference', v_ref);
END;
$function$;

CREATE OR REPLACE FUNCTION public.dispatch_payout(p_request_id uuid, p_bank_code text DEFAULT NULL::text)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
DECLARE
    v_caller   UUID;
    v_req      public.redemption_request%ROWTYPE;
    v_controls JSONB;
    v_profile  public.member_payout_profile%ROWTYPE;
    v_dest     public.payout_destination%ROWTYPE;
    v_live     public.payout_attempt%ROWTYPE;
    v_channel  TEXT;
    v_bank     TEXT := nullif(btrim(coalesce(p_bank_code, '')), '');
    v_no       INTEGER;
    v_id       UUID;
    v_key      TEXT;
BEGIN
    PERFORM public.require_gateway_request();
    IF auth.uid() IS NULL THEN
        RAISE EXCEPTION 'Authentication required' USING ERRCODE = 'insufficient_privilege';
    END IF;
    SELECT id INTO v_caller FROM public.member WHERE auth_id = auth.uid() AND status = 'active';
    IF v_caller IS NULL OR NOT public.is_admin() THEN
        RAISE EXCEPTION 'Not authorized: only administrators can send payouts' USING ERRCODE = 'insufficient_privilege';
    END IF;

    SELECT * INTO v_req FROM public.redemption_request WHERE id = p_request_id FOR UPDATE;
    IF NOT FOUND THEN
        RAISE EXCEPTION 'Redemption request not found' USING ERRCODE = 'no_data_found';
    END IF;
    IF v_req.member_id = v_caller THEN
        RAISE EXCEPTION 'Another administrator must send your own payout' USING ERRCODE = 'insufficient_privilege';
    END IF;
    IF v_req.status <> 'processing' THEN
        RAISE EXCEPTION 'Only an approved (processing) request can be sent; this one is %', v_req.status
            USING ERRCODE = 'restrict_violation';
    END IF;

    SELECT * INTO v_live FROM public.payout_attempt WHERE request_id = p_request_id AND status <> 'failed' LIMIT 1;
    IF FOUND THEN
        RAISE EXCEPTION 'This request already has an IntaSend attempt (%). Resolve it before sending again.', v_live.status
            USING ERRCODE = 'restrict_violation';
    END IF;

    -- The approval's checks again: the money leaves now.
    IF v_req.gross_amount IS NULL THEN
        RAISE EXCEPTION 'This request predates payout profiles. Reject it and ask the member to request again.'
            USING ERRCODE = 'invalid_parameter_value';
    END IF;
    SELECT value INTO v_controls FROM public.rule_config WHERE key = 'payout_controls' AND is_active LIMIT 1;
    IF v_controls IS NULL OR (v_controls->>'paused')::boolean THEN
        RAISE EXCEPTION 'Payouts are paused. Unpause payout_controls before sending.'
            USING ERRCODE = 'invalid_parameter_value';
    END IF;
    SELECT * INTO v_profile FROM public.member_payout_profile WHERE member_id = v_req.member_id;
    IF NOT FOUND OR v_profile.kyc_status <> 'verified' THEN
        RAISE EXCEPTION 'The member''s legal name and KRA PIN are not verified yet'
            USING ERRCODE = 'invalid_parameter_value';
    END IF;
    SELECT * INTO v_dest FROM public.payout_destination WHERE member_id = v_req.member_id;
    IF NOT FOUND OR v_dest.version <> v_req.destination_version THEN
        RAISE EXCEPTION 'The member changed their payout destination after this request. Reject it; they can request again.'
            USING ERRCODE = 'invalid_parameter_value';
    END IF;
    IF public.payout_freeze_ends_at(v_dest.changed_at, (v_controls->>'destination_freeze_hours')::int,
           v_profile.kyc_status, v_profile.kyc_decided_at) > now() THEN
        RAISE EXCEPTION 'The member''s payout destination is still in its waiting period'
            USING ERRCODE = 'invalid_parameter_value';
    END IF;
    IF v_req.currency <> 'KES' THEN
        RAISE EXCEPTION 'IntaSend payouts are set up for KES only; pay this request manually'
            USING ERRCODE = 'invalid_parameter_value';
    END IF;

    IF v_dest.method = 'mpesa' THEN
        v_channel := 'MPESA-B2C';
        IF v_bank IS NOT NULL THEN
            RAISE EXCEPTION 'An M-Pesa payout takes no bank code' USING ERRCODE = 'invalid_parameter_value';
        END IF;
        IF v_req.net_amount < 10 THEN
            RAISE EXCEPTION 'M-Pesa payouts through IntaSend start at 10 KES; pay this one manually'
                USING ERRCODE = 'invalid_parameter_value';
        END IF;
    ELSE
        v_channel := 'PESALINK';
        IF v_bank IS NULL OR v_bank !~ '^[0-9]{1,10}$' THEN
            RAISE EXCEPTION 'Choose the member''s bank for a bank payout' USING ERRCODE = 'invalid_parameter_value';
        END IF;
        IF v_dest.account_number !~ '^[0-9]{4,24}$' THEN
            RAISE EXCEPTION 'IntaSend bank payouts need a digits-only account number of up to 24 digits; pay this one manually'
                USING ERRCODE = 'invalid_parameter_value';
        END IF;
        IF v_req.net_amount < 100 OR v_req.net_amount > 999999 THEN
            RAISE EXCEPTION 'Bank payouts through IntaSend are 100 to 999,999 KES; pay this one manually'
                USING ERRCODE = 'invalid_parameter_value';
        END IF;
    END IF;

    SELECT coalesce(max(attempt_no), 0) + 1 INTO v_no FROM public.payout_attempt WHERE request_id = p_request_id;
    v_key := 'nt-' || p_request_id::text || '-' || v_no;

    INSERT INTO public.payout_attempt
        (request_id, attempt_no, channel, bank_code, amount, currency, idempotency_key,
         destination_version, destination_hint, legal_name, kra_pin, dispatched_by)
    VALUES
        (p_request_id, v_no, v_channel, CASE WHEN v_channel = 'PESALINK' THEN v_bank END, v_req.net_amount,
         v_req.currency, v_key, v_dest.version, v_req.destination_hint, v_profile.legal_name, v_profile.kra_pin, v_caller)
    RETURNING id INTO v_id;

    PERFORM public.outbox_enqueue('payout.dispatch', 'payout-dispatch:' || v_id::text,
                                  jsonb_build_object('attempt_id', v_id));

    RETURN jsonb_build_object('success', true, 'attempt_id', v_id, 'request_id', p_request_id,
                              'attempt_no', v_no, 'status', 'queued', 'channel', v_channel,
                              'amount', v_req.net_amount, 'currency', v_req.currency,
                              'destination_hint', v_req.destination_hint, 'dispatched_by', v_caller);
END;
$function$;

CREATE OR REPLACE FUNCTION public.payout_destination_email_context(p_member_id uuid)
 RETURNS jsonb
 LANGUAGE plpgsql
 STABLE SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
DECLARE
    v_r JSONB;
BEGIN
    SELECT jsonb_build_object(
               'member_id', m.id,
               'member_status', m.status,
               'email', coalesce(u.email, m.metadata->>'email'),
               'name', nullif(btrim(coalesce(m.metadata->>'full_name', '')), ''),
               'method', d.method,
               'destination_hint', public.payout_destination_hint(d.method, d.phone, d.bank_name, d.account_number),
               'version', d.version,
               'changed_at', d.changed_at,
               'payouts_available_at', public.payout_freeze_ends_at(d.changed_at, (
                   SELECT (value->>'destination_freeze_hours')::int FROM public.rule_config
                    WHERE key = 'payout_controls' AND is_active LIMIT 1), pp.kyc_status, pp.kyc_decided_at))
      INTO v_r
      FROM public.member m
      JOIN public.payout_destination d ON d.member_id = m.id
      LEFT JOIN auth.users u ON u.id = m.auth_id
      LEFT JOIN public.member_payout_profile pp ON pp.member_id = m.id
     WHERE m.id = p_member_id;
    IF v_r IS NULL THEN
        RAISE EXCEPTION 'payout destination not found' USING ERRCODE = 'no_data_found';
    END IF;
    RETURN v_r;
END;
$function$;


-- 4. Grants ----------------------------------------------------------------------
REVOKE ALL ON FUNCTION public.consent_policy_version() FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION public.consent_payload_error(JSONB, TEXT) FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION public.consent_profile_metadata(JSONB) FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION public.record_member_consent(UUID, JSONB, TEXT) FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION public.create_member_on_email_confirmation() FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION public.payout_freeze_ends_at(TIMESTAMPTZ, INT, TEXT, TIMESTAMPTZ) FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION public.redeem_invitation(TEXT, TEXT, JSONB) FROM PUBLIC, anon, authenticated, service_role;

-- Join helper: stays on the K4 allowlist (anon-executable, marker-gated).
GRANT EXECUTE ON FUNCTION public.redeem_invitation(TEXT, TEXT, JSONB) TO anon, authenticated, service_role;
-- Pure helper read by GET /v1/payout-profile under the authenticated role.
GRANT EXECUTE ON FUNCTION public.payout_freeze_ends_at(TIMESTAMPTZ, INT, TEXT, TIMESTAMPTZ) TO authenticated;

NOTIFY pgrst, 'reload schema';
