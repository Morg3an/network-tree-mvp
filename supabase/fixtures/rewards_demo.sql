-- ==============================================================================
-- REWARDS DEMO FIXTURE (local dev only; never run on hosted)
-- Purpose:
--   Seeds value events that increase standing score and generate reward shares
--   for partner@networktree.io (3 shares/events) and member2@networktree.io
--   (2 shares/events), backed by admin1 and admin2, across:
--     1. Status: Confirmed (dual signed off) vs. Awaiting co-signer (pending approver 2)
--     2. Level: Level 1 (70% direct backer) vs. Level 2 (30% second-tier backer)
--     3. Root backer: Admin 1 vs. Admin 2
--   The mock engine (frontend/src/lib/mock-data-engine.ts) mirrors this data.
-- Prerequisite: a member whose metadata.email = 'member2@networktree.io' exists
--   (create it through an invitation or by hand). The script raises otherwise.
-- Usage (after `bunx supabase db reset`):
--   docker exec -i supabase_db_network-tree-mvp psql -U postgres -d postgres \
--     -v ON_ERROR_STOP=1 < supabase/fixtures/rewards_demo.sql
-- ==============================================================================

BEGIN;

-- Ensure value_event_approval exists if running seed before pending migrations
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
    -- Admins (seeded)
    v_admin1_auth   UUID := 'a1111111-1111-4111-a111-111111111111'::uuid;
    v_admin1_mem    UUID := 'b1111111-1111-4111-b111-111111111111'::uuid;
    v_admin2_auth   UUID := 'a2222222-2222-4222-a222-222222222222'::uuid;
    v_admin2_mem    UUID := 'b2222222-2222-4222-b222-222222222222'::uuid;

    -- Beneficiaries
    v_partner_auth  UUID := 'a3333333-3333-4333-a333-333333333333'::uuid;
    v_partner_mem   UUID := 'b3333333-3333-4333-b333-333333333333'::uuid;

    v_member2_auth   UUID;
    v_member2_mem    UUID;

    -- Downstream deal actors
    v_actor_m_auth  UUID := 'c1111111-1111-4111-c111-111111111111'::uuid;
    v_actor_m_mem   UUID := 'd1111111-1111-4111-d111-111111111111'::uuid;

    v_actor_p1_auth UUID := 'c2222222-2222-4222-c222-222222222222'::uuid;
    v_actor_p1_mem  UUID := 'd2222222-2222-4222-d222-222222222222'::uuid;

    v_actor_sub_auth UUID := 'c3333333-3333-4333-c333-333333333333'::uuid;
    v_actor_sub_mem  UUID := 'd3333333-3333-4333-d333-333333333333'::uuid;

    v_actor_ret_auth UUID := 'c4444444-4444-4444-c444-444444444444'::uuid;
    v_actor_ret_mem  UUID := 'd4444444-4444-4444-d444-444444444444'::uuid;

    -- Value Events
    v_event_m1      UUID := 'f1111111-1111-4111-f111-111111111111'::uuid;
    v_event_m2      UUID := 'f2222222-2222-4222-f222-222222222222'::uuid;
    v_event_p1      UUID := 'f3333333-3333-4333-f333-333333333333'::uuid;
    v_event_p2      UUID := 'f4444444-4444-4444-f444-444444444444'::uuid;
    v_event_p3      UUID := 'f5555555-5555-4555-f555-555555555555'::uuid;

    v_pwd_hash      TEXT;
BEGIN
    v_pwd_hash := crypt('Password123!', gen_salt('bf', 10));

    -- 1. Resolve member2
    SELECT id, auth_id INTO v_member2_mem, v_member2_auth
    FROM public.member
    WHERE metadata->>'email' = 'member2@networktree.io'
    LIMIT 1;

    IF v_member2_mem IS NULL THEN
        RAISE EXCEPTION 'Member member2@networktree.io not found in public.member.';
    END IF;

    -- 2. Create downstream deal actors (auth.users + member)
    -- Actor for Member Two's deals ("New member")
    IF NOT EXISTS (SELECT 1 FROM auth.users WHERE id = v_actor_m_auth) THEN
        INSERT INTO auth.users (id, email, encrypted_password, email_confirmed_at, raw_app_meta_data, raw_user_meta_data, created_at, updated_at)
        VALUES (v_actor_m_auth, 'newmember@networktree.io', v_pwd_hash, now(), '{"provider":"email"}'::jsonb, '{"full_name":"New member"}'::jsonb, now(), now());
    END IF;
    IF NOT EXISTS (SELECT 1 FROM public.member WHERE id = v_actor_m_mem) THEN
        INSERT INTO public.member (id, auth_id, standing_score, status, metadata)
        VALUES (v_actor_m_mem, v_actor_m_auth, 0.0000, 'active', '{"full_name":"New member", "email":"newmember@networktree.io"}'::jsonb);
    END IF;

    -- Actor 1 for Partner ("Partner Client Alpha")
    IF NOT EXISTS (SELECT 1 FROM auth.users WHERE id = v_actor_p1_auth) THEN
        INSERT INTO auth.users (id, email, encrypted_password, email_confirmed_at, raw_app_meta_data, raw_user_meta_data, created_at, updated_at)
        VALUES (v_actor_p1_auth, 'client@partner.io', v_pwd_hash, now(), '{"provider":"email"}'::jsonb, '{"full_name":"Acme Partner Client"}'::jsonb, now(), now());
    END IF;
    IF NOT EXISTS (SELECT 1 FROM public.member WHERE id = v_actor_p1_mem) THEN
        INSERT INTO public.member (id, auth_id, standing_score, status, metadata)
        VALUES (v_actor_p1_mem, v_actor_p1_auth, 0.0000, 'active', '{"full_name":"Acme Partner Client", "email":"client@partner.io"}'::jsonb);
    END IF;

    -- Sub-Partner ("Beta Sub-Partner", backed by Partner)
    IF NOT EXISTS (SELECT 1 FROM auth.users WHERE id = v_actor_sub_auth) THEN
        INSERT INTO auth.users (id, email, encrypted_password, email_confirmed_at, raw_app_meta_data, raw_user_meta_data, created_at, updated_at)
        VALUES (v_actor_sub_auth, 'sub@partner.io', v_pwd_hash, now(), '{"provider":"email"}'::jsonb, '{"full_name":"Beta Sub-Partner"}'::jsonb, now(), now());
    END IF;
    IF NOT EXISTS (SELECT 1 FROM public.member WHERE id = v_actor_sub_mem) THEN
        INSERT INTO public.member (id, auth_id, standing_score, status, metadata)
        VALUES (v_actor_sub_mem, v_actor_sub_auth, 0.0000, 'active', '{"full_name":"Beta Sub-Partner", "email":"sub@partner.io"}'::jsonb);
    END IF;

    -- Actor 2 for Sub-Partner ("Retail Merchant", backed by Sub-Partner -> Partner is L2!)
    IF NOT EXISTS (SELECT 1 FROM auth.users WHERE id = v_actor_ret_auth) THEN
        INSERT INTO auth.users (id, email, encrypted_password, email_confirmed_at, raw_app_meta_data, raw_user_meta_data, created_at, updated_at)
        VALUES (v_actor_ret_auth, 'retail@partner.io', v_pwd_hash, now(), '{"provider":"email"}'::jsonb, '{"full_name":"Retail Merchant"}'::jsonb, now(), now());
    END IF;
    IF NOT EXISTS (SELECT 1 FROM public.member WHERE id = v_actor_ret_mem) THEN
        INSERT INTO public.member (id, auth_id, standing_score, status, metadata)
        VALUES (v_actor_ret_mem, v_actor_ret_auth, 0.0000, 'active', '{"full_name":"Retail Merchant", "email":"retail@partner.io"}'::jsonb);
    END IF;

    -- 3. Build Backing Chains
    -- Member Two chain: Admin 1 -> Member Two -> New Member
    INSERT INTO public.backing (backer_id, backed_id)
    VALUES (v_admin1_mem, v_member2_mem)
    ON CONFLICT (backed_id) DO NOTHING;

    INSERT INTO public.backing (backer_id, backed_id)
    VALUES (v_member2_mem, v_actor_m_mem)
    ON CONFLICT (backed_id) DO NOTHING;

    -- Partner chain: Admin 2 -> Partner -> Client Alpha
    INSERT INTO public.backing (backer_id, backed_id)
    VALUES (v_admin2_mem, v_partner_mem)
    ON CONFLICT (backed_id) DO NOTHING;

    INSERT INTO public.backing (backer_id, backed_id)
    VALUES (v_partner_mem, v_actor_p1_mem)
    ON CONFLICT (backed_id) DO NOTHING;

    -- Multi-tier L2 chain for Partner: Partner -> Sub-Partner -> Retail Merchant
    INSERT INTO public.backing (backer_id, backed_id)
    VALUES (v_partner_mem, v_actor_sub_mem)
    ON CONFLICT (backed_id) DO NOTHING;

    INSERT INTO public.backing (backer_id, backed_id)
    VALUES (v_actor_sub_mem, v_actor_ret_mem)
    ON CONFLICT (backed_id) DO NOTHING;

    -- Allow internal writes to ledger tables
    PERFORM set_config('app.ledger_internal_write', 'on', true);

    -- --------------------------------------------------------------------------
    -- 4. Seed Value Events for member2 (2 events)
    --    Both backed by Admin 1 (L2) -> Member Two (L1) -> New Member (Actor)
    -- --------------------------------------------------------------------------
    -- Event M1: 5,000 KES -> Member Two receives L1 3,500 (Confirmed)
    IF NOT EXISTS (SELECT 1 FROM public.value_event WHERE id = v_event_m1) THEN
        INSERT INTO public.value_event (
            id, actor_id, amount, currency, approver_1_id, approver_2_id, status, metadata, created_at
        ) VALUES (
            v_event_m1, v_actor_m_mem, 5000.0000, 'KES', v_admin1_mem, v_admin2_mem, 'confirmed',
            '{"event_reference":"DEAL-M1-5K", "description":"New member seeded deal 1"}'::jsonb,
            now() - interval '2 days'
        );
    END IF;
    PERFORM public.create_reward_shares_for_event(v_event_m1);

    -- Event M2: 10,000 KES -> Member Two receives L1 7,000 (Confirmed)
    IF NOT EXISTS (SELECT 1 FROM public.value_event WHERE id = v_event_m2) THEN
        INSERT INTO public.value_event (
            id, actor_id, amount, currency, approver_1_id, approver_2_id, status, metadata, created_at
        ) VALUES (
            v_event_m2, v_actor_m_mem, 10000.0000, 'KES', v_admin1_mem, v_admin2_mem, 'confirmed',
            '{"event_reference":"DEAL-M2-10K", "description":"New member seeded deal 2"}'::jsonb,
            now() - interval '1 day'
        );
    END IF;
    PERFORM public.create_reward_shares_for_event(v_event_m2);

    -- --------------------------------------------------------------------------
    -- 5. Seed Value Events for partner (3 events)
    --    Divided by criteria:
    --      P1: Level 1 Confirmed (Admin 2 L2 -> Partner L1 -> Client P1)
    --      P2: Level 2 Confirmed (Partner L2 -> Sub-Partner L1 -> Retail P2)
    --      P3: Level 1 Awaiting co-signer (Admin 1 signed, awaiting Admin 2)
    -- --------------------------------------------------------------------------
    -- Event P1: 20,000 KES -> Partner receives L1 14,000 (Confirmed)
    IF NOT EXISTS (SELECT 1 FROM public.value_event WHERE id = v_event_p1) THEN
        INSERT INTO public.value_event (
            id, actor_id, amount, currency, approver_1_id, approver_2_id, status, metadata, created_at
        ) VALUES (
            v_event_p1, v_actor_p1_mem, 20000.0000, 'KES', v_admin1_mem, v_admin2_mem, 'confirmed',
            '{"event_reference":"DEAL-P1-20K", "description":"Acme Enterprise Platform License"}'::jsonb,
            now() - interval '3 days'
        );
    END IF;
    PERFORM public.create_reward_shares_for_event(v_event_p1);

    -- Event P2: 10,000 KES -> Sub-Partner receives L1 7,000, Partner receives L2 3,000 (Confirmed)
    IF NOT EXISTS (SELECT 1 FROM public.value_event WHERE id = v_event_p2) THEN
        INSERT INTO public.value_event (
            id, actor_id, amount, currency, approver_1_id, approver_2_id, status, metadata, created_at
        ) VALUES (
            v_event_p2, v_actor_ret_mem, 10000.0000, 'KES', v_admin1_mem, v_admin2_mem, 'confirmed',
            '{"event_reference":"DEAL-P2-10K", "description":"Retail Expansion Milestone"}'::jsonb,
            now() - interval '2 days'
        );
    END IF;
    PERFORM public.create_reward_shares_for_event(v_event_p2);

    -- Event P3: 15,000 KES -> Partner receives L1 10,500 (Awaiting co-signer)
    -- approver_1_id is Admin 1, approver_2_id is NULL, status is pending_confirmation.
    IF NOT EXISTS (SELECT 1 FROM public.value_event WHERE id = v_event_p3) THEN
        INSERT INTO public.value_event (
            id, actor_id, amount, currency, approver_1_id, approver_2_id, status, metadata, created_at
        ) VALUES (
            v_event_p3, v_actor_p1_mem, 15000.0000, 'KES', v_admin1_mem, NULL, 'pending_confirmation',
            '{"event_reference":"DEAL-P3-15K", "description":"Hardware Pilot Integration"}'::jsonb,
            now() - interval '4 hours'
        );
    END IF;
    -- --------------------------------------------------------------------------
    -- 6. Seed Approval Ledger (value_event_approval) for Seeded Events
    -- --------------------------------------------------------------------------
    INSERT INTO public.value_event_approval (value_event_id, approver_id, approval_slot, approval_type, created_at)
    VALUES
        (v_event_m1, v_admin1_mem, 'approver_1_id', 'admin', now() - interval '2 days'),
        (v_event_m1, v_admin2_mem, 'approver_2_id', 'admin', now() - interval '2 days'),
        (v_event_m2, v_admin1_mem, 'approver_1_id', 'admin', now() - interval '1 day'),
        (v_event_m2, v_admin2_mem, 'approver_2_id', 'admin', now() - interval '1 day'),
        (v_event_p1, v_admin1_mem, 'approver_1_id', 'admin', now() - interval '3 days'),
        (v_event_p1, v_admin2_mem, 'approver_2_id', 'admin', now() - interval '3 days'),
        (v_event_p2, v_admin1_mem, 'approver_1_id', 'admin', now() - interval '2 days'),
        (v_event_p2, v_admin2_mem, 'approver_2_id', 'admin', now() - interval '2 days'),
        (v_event_p3, v_admin1_mem, 'approver_1_id', 'admin', now() - interval '4 hours')
    ON CONFLICT (value_event_id, approver_id) DO NOTHING;

    RAISE NOTICE '✓ Value events, reward shares, approvals, and standing scores successfully seeded!';
END $$;

COMMIT;
