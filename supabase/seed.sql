-- ==============================================================================
-- Network Tree - Seed Data for Local & Remote Development / Testing
-- ==============================================================================
-- Seeds two dedicated admin users with verified credentials to enable dual
-- sign-off testing for Value Events (acting as approver_1_id and approver_2_id).
-- Testing password for accounts: Password123!
-- ==============================================================================

CREATE TABLE IF NOT EXISTS public.value_event_approval (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    value_event_id UUID NOT NULL REFERENCES public.value_event(id) ON DELETE RESTRICT,
    approver_id UUID NOT NULL REFERENCES public.member(id) ON DELETE RESTRICT,
    approval_slot TEXT NOT NULL CHECK (approval_slot IN ('approver_1_id', 'approver_2_id')),
    approval_type TEXT NOT NULL DEFAULT 'admin' CHECK (approval_type IN ('admin', 'designated')),
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    CONSTRAINT uq_value_event_approver UNIQUE (value_event_id, approver_id),
    CONSTRAINT uq_value_event_slot UNIQUE (value_event_id, approval_slot)
);

DO $$
DECLARE
    v_instance_id UUID := '00000000-0000-0000-0000-000000000000'::uuid;
    
    -- Admin 1 identifiers (Approver 1)
    v_admin1_auth_id UUID := 'a1111111-1111-4111-a111-111111111111'::uuid;
    v_admin1_member_id UUID := 'b1111111-1111-4111-b111-111111111111'::uuid;
    v_admin1_email TEXT := 'admin1@networktree.io';

    -- Admin 2 identifiers (Approver 2)
    v_admin2_auth_id UUID := 'a2222222-2222-4222-a222-222222222222'::uuid;
    v_admin2_member_id UUID := 'b2222222-2222-4222-b222-222222222222'::uuid;
    v_admin2_email TEXT := 'admin2@networktree.io';

    -- Partner Merchant (Actor / Beneficiary)
    v_partner_auth_id UUID := 'a3333333-3333-4333-a333-333333333333'::uuid;
    v_partner_member_id UUID := 'b3333333-3333-4333-b333-333333333333'::uuid;
    v_partner_email TEXT := 'partner@networktree.io';

    -- Value Events for testing
    v_event1_id UUID := 'e1111111-1111-4111-e111-111111111111'::uuid;
    v_event2_id UUID := 'e2222222-2222-4222-e222-222222222222'::uuid;

    v_password_hash TEXT;
BEGIN
    -- Ensure pgcrypto extension is active
    CREATE EXTENSION IF NOT EXISTS pgcrypto;

    -- Standard bcrypt hash for Password123!
    v_password_hash := crypt('Password123!', gen_salt('bf', 10));

    -- --------------------------------------------------------------------------
    -- 1. Insert or Update Admin 1 (auth.users & identities)
    -- --------------------------------------------------------------------------
    IF NOT EXISTS (SELECT 1 FROM auth.users WHERE email = v_admin1_email OR id = v_admin1_auth_id) THEN
        INSERT INTO auth.users (
            instance_id, id, aud, role, email, encrypted_password,
            email_confirmed_at, confirmation_token, recovery_token,
            email_change_token_new, email_change_token_current,
            email_change, phone_change, phone_change_token, reauthentication_token,
            raw_app_meta_data, raw_user_meta_data, created_at, updated_at,
            is_sso_user, is_anonymous
        ) VALUES (
            v_instance_id, v_admin1_auth_id, 'authenticated', 'authenticated',
            v_admin1_email, v_password_hash, now(), '', '', '', '', '', '', '', '',
            '{"provider": "email", "providers": ["email"]}'::jsonb,
            '{"role": "admin", "full_name": "Admin Approver One"}'::jsonb,
            now(), now(), false, false
        );
    ELSE
        UPDATE auth.users
        SET encrypted_password = v_password_hash,
            email_confirmed_at = coalesce(email_confirmed_at, now()),
            raw_app_meta_data = '{"provider": "email", "providers": ["email"]}'::jsonb,
            raw_user_meta_data = '{"role": "admin", "full_name": "Admin Approver One"}'::jsonb,
            updated_at = now()
        WHERE email = v_admin1_email OR id = v_admin1_auth_id;
    END IF;

    IF NOT EXISTS (SELECT 1 FROM auth.identities WHERE id = v_admin1_auth_id) THEN
        INSERT INTO auth.identities (
            id, user_id, identity_data, provider, provider_id,
            last_sign_in_at, created_at, updated_at
        ) VALUES (
            v_admin1_auth_id, v_admin1_auth_id,
            jsonb_build_object('sub', v_admin1_auth_id::text, 'email', v_admin1_email),
            'email', v_admin1_email, now(), now(), now()
        );
    END IF;

    -- Admin 1 (public.member)
    IF NOT EXISTS (SELECT 1 FROM public.member WHERE auth_id = v_admin1_auth_id) THEN
        INSERT INTO public.member (
            id, auth_id, standing_score, status, metadata, created_at, updated_at
        ) VALUES (
            v_admin1_member_id, v_admin1_auth_id, 5000.0000, 'active',
            '{"full_name": "Admin Approver One", "email": "admin1@networktree.io"}'::jsonb,
            now(), now()
        );
    ELSE
        UPDATE public.member
        SET standing_score = 5000.0000,
            status = 'active',
            metadata = '{"full_name": "Admin Approver One", "email": "admin1@networktree.io"}'::jsonb,
            updated_at = now()
        WHERE auth_id = v_admin1_auth_id;
    END IF;

    -- Admin role is enforced data (S1): seeded admins get explicit member_role rows.
    INSERT INTO public.member_role (member_id, role, granted_by)
    VALUES (v_admin1_member_id, 'admin', v_admin1_member_id)
    ON CONFLICT (member_id) DO UPDATE
        SET granted_at = public.member_role.granted_at -- keep first-grant time on re-seed
        WHERE public.member_role.revoked_at IS NOT NULL;

    -- --------------------------------------------------------------------------
    -- 2. Insert or Update Admin 2 (auth.users & identities)
    -- --------------------------------------------------------------------------
    IF NOT EXISTS (SELECT 1 FROM auth.users WHERE email = v_admin2_email OR id = v_admin2_auth_id) THEN
        INSERT INTO auth.users (
            instance_id, id, aud, role, email, encrypted_password,
            email_confirmed_at, confirmation_token, recovery_token,
            email_change_token_new, email_change_token_current,
            email_change, phone_change, phone_change_token, reauthentication_token,
            raw_app_meta_data, raw_user_meta_data, created_at, updated_at,
            is_sso_user, is_anonymous
        ) VALUES (
            v_instance_id, v_admin2_auth_id, 'authenticated', 'authenticated',
            v_admin2_email, v_password_hash, now(), '', '', '', '', '', '', '', '',
            '{"provider": "email", "providers": ["email"]}'::jsonb,
            '{"role": "admin", "full_name": "Admin Approver Two"}'::jsonb,
            now(), now(), false, false
        );
    ELSE
        UPDATE auth.users
        SET encrypted_password = v_password_hash,
            email_confirmed_at = coalesce(email_confirmed_at, now()),
            raw_app_meta_data = '{"provider": "email", "providers": ["email"]}'::jsonb,
            raw_user_meta_data = '{"role": "admin", "full_name": "Admin Approver Two"}'::jsonb,
            updated_at = now()
        WHERE email = v_admin2_email OR id = v_admin2_auth_id;
    END IF;

    IF NOT EXISTS (SELECT 1 FROM auth.identities WHERE id = v_admin2_auth_id) THEN
        INSERT INTO auth.identities (
            id, user_id, identity_data, provider, provider_id,
            last_sign_in_at, created_at, updated_at
        ) VALUES (
            v_admin2_auth_id, v_admin2_auth_id,
            jsonb_build_object('sub', v_admin2_auth_id::text, 'email', v_admin2_email),
            'email', v_admin2_email, now(), now(), now()
        );
    END IF;

    -- Admin 2 (public.member)
    IF NOT EXISTS (SELECT 1 FROM public.member WHERE auth_id = v_admin2_auth_id) THEN
        INSERT INTO public.member (
            id, auth_id, standing_score, status, metadata, created_at, updated_at
        ) VALUES (
            v_admin2_member_id, v_admin2_auth_id, 5000.0000, 'active',
            '{"full_name": "Admin Approver Two", "email": "admin2@networktree.io"}'::jsonb,
            now(), now()
        );
    ELSE
        UPDATE public.member
        SET standing_score = 5000.0000,
            status = 'active',
            metadata = '{"full_name": "Admin Approver Two", "email": "admin2@networktree.io"}'::jsonb,
            updated_at = now()
        WHERE auth_id = v_admin2_auth_id;
    END IF;

    INSERT INTO public.member_role (member_id, role, granted_by)
    VALUES (v_admin2_member_id, 'admin', v_admin2_member_id)
    ON CONFLICT (member_id) DO UPDATE
        SET granted_at = public.member_role.granted_at -- keep first-grant time on re-seed
        WHERE public.member_role.revoked_at IS NOT NULL;

    -- --------------------------------------------------------------------------
    -- 3. Insert or Update Partner Member (Actor)
    -- --------------------------------------------------------------------------
    IF NOT EXISTS (SELECT 1 FROM auth.users WHERE email = v_partner_email OR id = v_partner_auth_id) THEN
        INSERT INTO auth.users (
            instance_id, id, aud, role, email, encrypted_password,
            email_confirmed_at, confirmation_token, recovery_token,
            email_change_token_new, email_change_token_current,
            email_change, phone_change, phone_change_token, reauthentication_token,
            raw_app_meta_data, raw_user_meta_data, created_at, updated_at,
            is_sso_user, is_anonymous
        ) VALUES (
            v_instance_id, v_partner_auth_id, 'authenticated', 'authenticated',
            v_partner_email, v_password_hash, now(), '', '', '', '', '', '', '', '',
            '{"provider": "email", "providers": ["email"]}'::jsonb,
            '{"role": "member", "full_name": "Partner Merchant"}'::jsonb,
            now(), now(), false, false
        );
    END IF;

    IF NOT EXISTS (SELECT 1 FROM auth.identities WHERE id = v_partner_auth_id) THEN
        INSERT INTO auth.identities (
            id, user_id, identity_data, provider, provider_id,
            last_sign_in_at, created_at, updated_at
        ) VALUES (
            v_partner_auth_id, v_partner_auth_id,
            jsonb_build_object('sub', v_partner_auth_id::text, 'email', v_partner_email),
            'email', v_partner_email, now(), now(), now()
        );
    END IF;

    IF NOT EXISTS (SELECT 1 FROM public.member WHERE auth_id = v_partner_auth_id) THEN
        INSERT INTO public.member (
            id, auth_id, standing_score, status, metadata, created_at, updated_at
        ) VALUES (
            v_partner_member_id, v_partner_auth_id, 350.0000, 'active',
            '{"full_name": "Partner Merchant", "email": "partner@networktree.io", "erpnext_contact_id": "CONT-SEED-01"}'::jsonb,
            now(), now()
        );
    END IF;

    -- --------------------------------------------------------------------------
    -- 4. Seed Pending Value Events for Dual Sign-Off Testing
    -- --------------------------------------------------------------------------
    -- Event 1: Fully unconfirmed (approver_1_id IS NULL, approver_2_id IS NULL)
    IF NOT EXISTS (SELECT 1 FROM public.value_event WHERE id = v_event1_id) THEN
        INSERT INTO public.value_event (
            id,
            actor_id,
            amount,
            currency,
            approver_1_id,
            approver_2_id,
            status,
            metadata,
            created_at
        ) VALUES (
            v_event1_id,
            v_partner_member_id,
            75000.0000,
            'KES',
            NULL,
            NULL,
            'pending_confirmation',
            '{
                "description": "Enterprise Platform License Milestone",
                "doctype": "Opportunity",
                "event_reference": "ERP-DEAL-9042",
                "erpnext_deal_id": "ERP-DEAL-9042",
                "actor_name": "Partner Merchant",
                "erpnext_contact_id": "CONT-SEED-01"
            }'::jsonb,
            now()
        );
    END IF;

    -- Event 2: Partially confirmed (approver_1_id = Admin 1, approver_2_id IS NULL)
    IF NOT EXISTS (SELECT 1 FROM public.value_event WHERE id = v_event2_id) THEN
        INSERT INTO public.value_event (
            id,
            actor_id,
            amount,
            currency,
            approver_1_id,
            approver_2_id,
            status,
            metadata,
            created_at
        ) VALUES (
            v_event2_id,
            v_partner_member_id,
            25000.0000,
            'KES',
            v_admin1_member_id,
            NULL,
            'pending_confirmation',
            '{
                "description": "Hardware Integration Milestone",
                "doctype": "Sales Order",
                "event_reference": "ERP-SO-1088",
                "erpnext_deal_id": "ERP-SO-1088",
                "actor_name": "Partner Merchant",
                "erpnext_contact_id": "CONT-SEED-01"
            }'::jsonb,
            now() - interval '1 hour'
        );
    END IF;

    -- Seed approval record for Event 2 (Admin 1 signed)
    IF NOT EXISTS (SELECT 1 FROM public.value_event_approval WHERE value_event_id = v_event2_id AND approver_id = v_admin1_member_id) THEN
        INSERT INTO public.value_event_approval (
            value_event_id, approver_id, approval_slot, approval_type, created_at
        ) VALUES (
            v_event2_id, v_admin1_member_id, 'approver_1_id', 'admin', now() - interval '1 hour'
        );
    END IF;

    -- ------------------------------------------------------------------------------
    -- 4b. Backing chain for the dev network (Admin 1 backs Admin 2, Admin 2 backs
    --     Partner) so that webhook-emitted and proposed events produce real L1/L2
    --     reward shares once dual sign-off completes.
    --     Append-only: a member can only be backed once — conflicts are skipped.
    -- ------------------------------------------------------------------------------
    INSERT INTO public.backing (backer_id, backed_id)
    VALUES (v_admin1_member_id, v_admin2_member_id)
    ON CONFLICT (backed_id) DO NOTHING;

    INSERT INTO public.backing (backer_id, backed_id)
    VALUES (v_admin2_member_id, v_partner_member_id)
    ON CONFLICT (backed_id) DO NOTHING;

    RAISE NOTICE 'Dual sign-off admin test accounts and test value events seeded successfully.';

    -- --------------------------------------------------------------------------
    -- 5. Identity signals for the seeded dev accounts (basis for the dashboard's
    --    "Verified" badge; see migration 20261008000000).
    -- --------------------------------------------------------------------------
    INSERT INTO public.identity_signal (member_id, signal, source, signal_metadata)
    SELECT m.id, 'email_verified', 'auth', '{"note":"seeded dev account"}'::jsonb
    FROM public.member m
    WHERE m.metadata->>'email' IN ('admin1@networktree.io', 'admin2@networktree.io', 'partner@networktree.io')
    ON CONFLICT (member_id, signal) DO NOTHING;

    INSERT INTO public.identity_signal (member_id, signal, source, signal_metadata)
    SELECT m.id, 'erpnext_contact_mapped', 'webhook', '{"contact_id":"CONT-SEED-01"}'::jsonb
    FROM public.member m
    WHERE m.metadata->>'email' = 'partner@networktree.io'
      AND m.metadata->>'erpnext_contact_id' IS NOT NULL
    ON CONFLICT (member_id, signal) DO NOTHING;
END;
$$;

-- ------------------------------------------------------------------------------
-- 6. Gateway login roles (migration 20261104000001): DEV-ONLY passwords.
--    seed.sql never runs against hosted projects; there the passwords are set
--    out-of-band (see server/README.md). Values match server/.env.example.
-- ------------------------------------------------------------------------------
DO $$
BEGIN
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'api_authenticator') THEN
        ALTER ROLE api_authenticator PASSWORD 'local-dev-api-authenticator';
    END IF;
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'webhook_ingest') THEN
        ALTER ROLE webhook_ingest PASSWORD 'local-dev-webhook-ingest';
    END IF;
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'crm_worker') THEN
        ALTER ROLE crm_worker PASSWORD 'local-dev-crm-worker';
    END IF;
END;
$$;

-- ------------------------------------------------------------------------------
-- 7. Payouts (migration 20261118000000) are seeded PAUSED so a migrations-only
--    (hosted) database moves no money until an admin unpauses them. The local
--    stack unpauses them so redemption flows can be exercised.
-- ------------------------------------------------------------------------------
UPDATE public.rule_config
   SET value = jsonb_set(value, '{paused}', 'false'::jsonb)
 WHERE key = 'payout_controls' AND is_active AND (value->>'paused')::boolean;
