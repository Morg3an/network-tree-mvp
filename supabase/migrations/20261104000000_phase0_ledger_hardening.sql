-- ==============================================================================
-- Phase 0 (Gateway migration prerequisite): ledger hardening baseline
--
--   1. my_rewards ACL      — the Phase 2 drop-and-recreate lost the narrow
--                            grant; anon/PUBLIC regained ALL. Re-narrow it.
--   2. request_redemption  — serialize per member before the balance read so
--                            two concurrent requests cannot both pass the gate.
--   3. confirm_value_event — signatures are rows in value_event_approval, not
--                            pre-filled approver slots. A slot set at insert
--                            time (designation) only says WHO may sign.
--   4. redeem_invitation   — never rewrite credentials of an existing auth
--                            account; an existing account must be signed in
--                            to bind the invitation. Invitation row is locked.
--
-- Idempotent: CREATE OR REPLACE with unchanged signatures (grants persist),
-- REVOKE/GRANT are repeatable.
-- ==============================================================================

-- ------------------------------------------------------------------------------
-- 1. my_rewards: SELECT for authenticated only (AGENTS.md §5.2 fail-closed).
--    Any future drop-then-create of this view MUST re-emit these two lines.
-- ------------------------------------------------------------------------------
REVOKE ALL ON public.my_rewards FROM PUBLIC, anon, authenticated;
GRANT SELECT ON public.my_rewards TO authenticated;

-- ------------------------------------------------------------------------------
-- 2. request_redemption: per-member transaction-scoped advisory lock.
--    The lock is taken BEFORE the balance read. Under READ COMMITTED each
--    following statement sees rows committed by a request that held the lock
--    first, so the §5.4 balance gate is evaluated against the true balance.
--    Body otherwise identical to 20261102000000 (formula unchanged, so the
--    my_rewards display and this gate still agree).
-- ------------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.request_redemption(
    request_amount NUMERIC,
    currency_code TEXT DEFAULT NULL,
    payout_details JSONB DEFAULT NULL
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
    v_caller_member_id UUID;
    v_payable          NUMERIC;
    v_points_used      NUMERIC;
    v_liquid           NUMERIC;
    v_min_points       NUMERIC;
    v_conversion_rate  NUMERIC;
    v_currency         TEXT;
    v_fiat_value       NUMERIC;
    v_request_id       UUID;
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

    IF request_amount IS NULL OR NOT request_amount > 0 THEN
        RAISE EXCEPTION 'The requested amount must be greater than zero'
            USING ERRCODE = 'invalid_parameter_value';
    END IF;

    -- Serialize redemption requests per member (released at commit/rollback).
    PERFORM pg_advisory_xact_lock(
        hashtextextended('redemption:' || v_caller_member_id::text, 0));

    -- Authoritative liquid balance (AGENTS.md §5.4):
    --   payable reward shares minus pending/processing/paid redemptions.
    SELECT COALESCE(SUM(rs.amount), 0) INTO v_payable
    FROM public.reward_share rs
    WHERE rs.recipient_id = v_caller_member_id
      AND rs.status = 'payable';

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

    IF payout_details IS NOT NULL AND jsonb_typeof(payout_details) <> 'object' THEN
        RAISE EXCEPTION 'Payout details must be a JSON object'
            USING ERRCODE = 'invalid_parameter_value';
    END IF;

    v_fiat_value := round(request_amount * v_conversion_rate, 4);

    INSERT INTO public.redemption_request
        (member_id, points_deducted, fiat_value, currency, status, metadata)
    VALUES
        (v_caller_member_id, request_amount, v_fiat_value, v_currency, 'pending',
         COALESCE(payout_details, '{}'::jsonb))
    RETURNING id INTO v_request_id;

    RETURN jsonb_build_object(
        'success', true,
        'request_id', v_request_id,
        'request_amount', request_amount,
        'points_deducted', request_amount,
        'fiat_value', v_fiat_value,
        'currency', v_currency,
        'status', 'pending'
    );
END;
$$;

-- ------------------------------------------------------------------------------
-- 3. confirm_value_event: value_event_approval is the signature record.
--
--    * An approver slot that is already set (designation at insert time, e.g.
--      a webhook payload) authorizes that member to sign; it is NOT a
--      signature. Confirmation needs two approval rows by the two slot
--      holders (maker-checker, AGENTS.md §9.4).
--    * The event row is locked FOR UPDATE after the authorization read, so
--      concurrent sign-offs on one event are serialized.
--    * The old "both slots filled → admin flips status" repair path is gone.
--    * Rejected events cannot be signed.
--    Response shape is unchanged for existing callers.
-- ------------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.confirm_value_event(event_id UUID)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
    v_caller_auth_id   UUID;
    v_caller_member_id UUID;
    v_caller_is_admin  BOOLEAN;
    v_event            public.value_event%ROWTYPE;
    v_slot             TEXT;
    v_rows             INT;
    v_signatures       INT;
    v_reward_shares    INT := 0;
    v_already_signed   BOOLEAN;
BEGIN
    v_caller_auth_id := auth.uid();
    IF v_caller_auth_id IS NULL THEN
        RAISE EXCEPTION 'Authentication required' USING ERRCODE = 'insufficient_privilege';
    END IF;

    SELECT id INTO v_caller_member_id
    FROM public.member
    WHERE auth_id = v_caller_auth_id AND status = 'active';

    IF v_caller_member_id IS NULL THEN
        RAISE EXCEPTION 'No active member record found for this user'
            USING ERRCODE = 'insufficient_privilege';
    END IF;

    v_caller_is_admin := public.is_admin();

    -- Authorization read. Not-found and not-authorized are indistinguishable
    -- (SECURITY DEFINER must not become an existence oracle).
    SELECT * INTO v_event FROM public.value_event WHERE id = event_id;

    IF NOT FOUND
       OR (
            NOT v_caller_is_admin
            AND v_event.approver_1_id IS DISTINCT FROM v_caller_member_id
            AND v_event.approver_2_id IS DISTINCT FROM v_caller_member_id
       ) THEN
        RAISE EXCEPTION
            'Not authorized: only administrators or designated approvers can sign off value events'
            USING ERRCODE = 'insufficient_privilege';
    END IF;

    -- Re-read under a row lock (FOR UPDATE does not fire the append-only
    -- UPDATE trigger). Slots only ever go NULL → member, so a designated
    -- caller stays authorized after the re-read.
    SELECT * INTO v_event FROM public.value_event WHERE id = event_id FOR UPDATE;

    IF v_event.actor_id = v_caller_member_id THEN
        RAISE EXCEPTION 'You cannot approve your own value event'
            USING ERRCODE = 'restrict_violation';
    END IF;

    IF v_event.status = 'rejected' THEN
        RAISE EXCEPTION 'This value event was rejected and cannot be signed off'
            USING ERRCODE = 'restrict_violation';
    END IF;

    IF v_event.status = 'confirmed' THEN
        RETURN jsonb_build_object(
            'success', true,
            'message', 'This event is already fully confirmed',
            'event_id', event_id,
            'fully_confirmed', true,
            'reward_shares_created', 0
        );
    END IF;

    v_already_signed := EXISTS (
        SELECT 1 FROM public.value_event_approval
        WHERE value_event_id = event_id AND approver_id = v_caller_member_id);

    IF NOT v_already_signed THEN
        IF v_event.approver_1_id = v_caller_member_id THEN
            v_slot := 'approver_1_id';
        ELSIF v_event.approver_2_id = v_caller_member_id THEN
            v_slot := 'approver_2_id';
        ELSIF NOT v_caller_is_admin THEN
            -- Unreachable after the authorization check; kept fail-closed.
            RAISE EXCEPTION
                'Not authorized: only administrators or designated approvers can sign off value events'
                USING ERRCODE = 'insufficient_privilege';
        ELSIF v_event.approver_1_id IS NULL THEN
            v_slot := 'approver_1_id';
        ELSIF v_event.approver_2_id IS NULL THEN
            v_slot := 'approver_2_id';
        ELSE
            RAISE EXCEPTION
                'Both approver slots are reserved for other designated approvers'
                USING ERRCODE = 'insufficient_privilege';
        END IF;

        -- Fill the slot when it is still open (admin path). Designated slots
        -- already hold the caller and need no UPDATE.
        IF (v_slot = 'approver_1_id' AND v_event.approver_1_id IS NULL)
           OR (v_slot = 'approver_2_id' AND v_event.approver_2_id IS NULL) THEN
            PERFORM set_config('app.ledger_internal_write', 'on', true);
            IF v_slot = 'approver_1_id' THEN
                UPDATE public.value_event SET approver_1_id = v_caller_member_id
                WHERE id = event_id AND approver_1_id IS NULL;
            ELSE
                UPDATE public.value_event SET approver_2_id = v_caller_member_id
                WHERE id = event_id AND approver_2_id IS NULL;
            END IF;
            GET DIAGNOSTICS v_rows = ROW_COUNT;
            IF v_rows = 0 THEN
                RAISE EXCEPTION 'Concurrent update detected: the approver slot was filled during approval. No change made.'
                    USING ERRCODE = 'serialization_failure';
            END IF;
        END IF;

        INSERT INTO public.value_event_approval (
            value_event_id, approver_id, approval_slot, approval_type
        ) VALUES (
            event_id, v_caller_member_id, v_slot,
            CASE WHEN v_caller_is_admin THEN 'admin' ELSE 'designated' END
        );
    END IF;

    -- Signatures = approval rows whose signer holds the matching slot.
    SELECT count(DISTINCT a.approver_id) INTO v_signatures
    FROM public.value_event_approval a
    JOIN public.value_event ve ON ve.id = a.value_event_id
    WHERE a.value_event_id = event_id
      AND (   (a.approval_slot = 'approver_1_id' AND a.approver_id = ve.approver_1_id)
           OR (a.approval_slot = 'approver_2_id' AND a.approver_id = ve.approver_2_id));

    IF v_signatures >= 2 THEN
        PERFORM set_config('app.ledger_internal_write', 'on', true);
        UPDATE public.value_event SET status = 'confirmed'
        WHERE id = event_id AND status = 'pending_confirmation';
        GET DIAGNOSTICS v_rows = ROW_COUNT;
        IF v_rows > 0 THEN
            -- Shares minted in the same transaction as the final sign-off.
            v_reward_shares := public.create_reward_shares_for_event(event_id);
        END IF;
    END IF;

    IF v_already_signed THEN
        RETURN jsonb_build_object(
            'success', true,
            'message', 'You have already approved this event',
            'event_id', event_id,
            'already_approved', true,
            'fully_confirmed', v_signatures >= 2,
            'reward_shares_created', v_reward_shares
        );
    END IF;

    RETURN jsonb_build_object(
        'success', true,
        'message', 'Value event approved successfully',
        'event_id', event_id,
        'approved_as', v_slot,
        'approved_by', v_caller_member_id,
        'fully_confirmed', v_signatures >= 2,
        'reward_shares_created', v_reward_shares
    );
END;
$$;

-- ------------------------------------------------------------------------------
-- 4. redeem_invitation: existing accounts keep their credentials.
--    New email     → create auth user + identity (password required, ≥ 8).
--    Existing email→ caller must already be signed in as that account; the
--                    invitation is bound to it with NO credential change.
--    The invitation row is locked FOR UPDATE, so concurrent redemptions of
--    one token serialize instead of racing to the final status guard.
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
        IF p_password IS NULL OR length(p_password) < 8 THEN
            RAISE EXCEPTION 'Password must be at least 8 characters' USING ERRCODE = 'invalid_parameter_value';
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
    END IF;

    INSERT INTO public.member (auth_id, standing_score, status, metadata)
    VALUES (v_new_user_id, 0, 'pending',
            jsonb_build_object('email', v_email))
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
