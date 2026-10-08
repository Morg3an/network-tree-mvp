-- ==============================================================================
-- REFERRAL NETWORK LEDGER - CORE SCHEMA & INTEGRITY SUITE
-- Target Platform: Supabase (PostgreSQL 15+)
-- Architecture: Cryptographic-Style Append-Only Distributed Ledger
-- ==============================================================================

-- ------------------------------------------------------------------------------
-- 1. EXTENSIONS
-- ------------------------------------------------------------------------------
CREATE EXTENSION IF NOT EXISTS "pgcrypto";

-- ------------------------------------------------------------------------------
-- 2. CORE TABLES DEFINITIONS
-- ------------------------------------------------------------------------------

-- Table: member
-- Tracks network participants, standing score, and status.
CREATE TABLE IF NOT EXISTS public.member (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    auth_id UUID NOT NULL UNIQUE REFERENCES auth.users(id) ON DELETE RESTRICT,
    standing_score NUMERIC(18, 4) NOT NULL DEFAULT 0.0000,
    status VARCHAR(32) NOT NULL DEFAULT 'active',
    metadata JSONB NOT NULL DEFAULT '{}'::jsonb,
    created_at TIMESTAMPTZ NOT NULL DEFAULT timezone('utc'::text, now()),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT timezone('utc'::text, now()),

    CONSTRAINT member_standing_score_non_negative CHECK (standing_score >= 0),
    CONSTRAINT member_status_valid CHECK (status IN ('active', 'suspended', 'revoked', 'pending'))
);

COMMENT ON TABLE public.member IS 'Network participants linked to Supabase auth accounts.';
COMMENT ON COLUMN public.member.standing_score IS 'Reputational or ledger standing score accrued over time.';
COMMENT ON COLUMN public.member.status IS 'Account state (active, suspended, revoked, pending).';

-- Table: joining_edge (Write-Once)
-- Tracks the immutable invitation tree structure (who invited who).
CREATE TABLE IF NOT EXISTS public.joining_edge (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    inviter_id UUID NOT NULL REFERENCES public.member(id) ON DELETE RESTRICT,
    invitee_id UUID NOT NULL UNIQUE REFERENCES public.member(id) ON DELETE RESTRICT,
    created_at TIMESTAMPTZ NOT NULL DEFAULT timezone('utc'::text, now()),

    -- Anti-self-invitation constraint
    CONSTRAINT joining_edge_no_self_invite CHECK (inviter_id <> invitee_id)
);

COMMENT ON TABLE public.joining_edge IS 'Append-only record of network invitations. An invitee can join only once.';

-- Table: backing (Write-Once)
-- Establishes cryptographic-style vouching / backing chains for members.
CREATE TABLE IF NOT EXISTS public.backing (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    backer_id UUID NOT NULL REFERENCES public.member(id) ON DELETE RESTRICT,
    backed_id UUID NOT NULL UNIQUE REFERENCES public.member(id) ON DELETE RESTRICT,
    created_at TIMESTAMPTZ NOT NULL DEFAULT timezone('utc'::text, now()),

    -- Anti-self-backing constraint
    CONSTRAINT backing_no_self_backing CHECK (backer_id <> backed_id)
);

COMMENT ON TABLE public.backing IS 'Append-only ledger of direct backing relations defining the hierarchy chain.';

-- Table: value_event (Write-Once)
-- Economic or verifiable activity that injects value into the network.
-- Requires dual sign-off from two distinct approvers.
CREATE TABLE IF NOT EXISTS public.value_event (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    actor_id UUID NOT NULL REFERENCES public.member(id) ON DELETE RESTRICT,
    amount NUMERIC(18, 4) NOT NULL,
    currency VARCHAR(10) NOT NULL DEFAULT 'KES',
    approver_1_id UUID NOT NULL REFERENCES public.member(id) ON DELETE RESTRICT,
    approver_2_id UUID NOT NULL REFERENCES public.member(id) ON DELETE RESTRICT,
    metadata JSONB NOT NULL DEFAULT '{}'::jsonb,
    created_at TIMESTAMPTZ NOT NULL DEFAULT timezone('utc'::text, now()),

    -- Business constraints
    CONSTRAINT value_event_amount_positive CHECK (amount > 0),
    CONSTRAINT value_event_currency_valid CHECK (length(trim(currency)) >= 3),
    -- Dual sign-off: Approvers must be distinct
    CONSTRAINT value_event_approvers_distinct CHECK (approver_1_id <> approver_2_id),
    -- Neither approver can be the actor benefiting from the event
    CONSTRAINT value_event_actor_cannot_approve CHECK (
        actor_id <> approver_1_id AND actor_id <> approver_2_id
    )
);

COMMENT ON TABLE public.value_event IS 'Append-only record of verified economic transactions with dual sign-off.';
COMMENT ON COLUMN public.value_event.currency IS 'Configurable ISO currency code or asset token symbol (defaults to KES).';

-- Table: reward_share (Write-Once)
-- Financial/score distribution derived from a value_event stepped up the backing chain.
-- Rule 1: Must reference a valid value_event.
-- Rule 2: Limited to 2 levels; Level 2 must be mathematically smaller than Level 1.
CREATE TABLE IF NOT EXISTS public.reward_share (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    value_event_id UUID NOT NULL REFERENCES public.value_event(id) ON DELETE RESTRICT,
    recipient_id UUID NOT NULL REFERENCES public.member(id) ON DELETE RESTRICT,
    level INT NOT NULL,
    amount NUMERIC(18, 4) NOT NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT timezone('utc'::text, now()),

    -- Integrity constraints
    CONSTRAINT reward_share_level_range CHECK (level IN (1, 2)),
    CONSTRAINT reward_share_amount_positive CHECK (amount > 0),
    -- At most one reward share per level per event
    CONSTRAINT reward_share_unique_event_level UNIQUE (value_event_id, level),
    -- Recipient cannot receive duplicate shares for the same event
    CONSTRAINT reward_share_unique_event_recipient UNIQUE (value_event_id, recipient_id)
);

COMMENT ON TABLE public.reward_share IS 'Append-only ledger of rewards stepping up 1 or 2 levels in the backing chain.';

-- ------------------------------------------------------------------------------
-- 3. HIGH PERFORMANCE INDEXES
-- ------------------------------------------------------------------------------
CREATE INDEX IF NOT EXISTS idx_member_auth_id ON public.member(auth_id);
CREATE INDEX IF NOT EXISTS idx_joining_edge_inviter ON public.joining_edge(inviter_id);
CREATE INDEX IF NOT EXISTS idx_joining_edge_invitee ON public.joining_edge(invitee_id);
CREATE INDEX IF NOT EXISTS idx_backing_backer ON public.backing(backer_id);
CREATE INDEX IF NOT EXISTS idx_backing_backed ON public.backing(backed_id);
CREATE INDEX IF NOT EXISTS idx_value_event_actor ON public.value_event(actor_id);
CREATE INDEX IF NOT EXISTS idx_value_event_approver_1 ON public.value_event(approver_1_id);
CREATE INDEX IF NOT EXISTS idx_value_event_approver_2 ON public.value_event(approver_2_id);
CREATE INDEX IF NOT EXISTS idx_reward_share_event ON public.reward_share(value_event_id);
CREATE INDEX IF NOT EXISTS idx_reward_share_recipient ON public.reward_share(recipient_id);

-- ------------------------------------------------------------------------------
-- 4. BUSINESS LOGIC & LEDGER INTEGRITY ENFORCEMENT (TRIGGERS)
-- ------------------------------------------------------------------------------

-- Append-Only Enforcement Trigger Function
CREATE OR REPLACE FUNCTION public.enforce_append_only()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
BEGIN
    RAISE EXCEPTION 'Cryptographic ledger violation: Table % is strictly append-only. % operations are forbidden.',
        TG_TABLE_NAME, TG_OP
        USING ERRCODE = 'restrict_violation';
    RETURN NULL;
END;
$$;

-- Attach Append-Only triggers to the 4 ledger tables
DROP TRIGGER IF EXISTS trg_append_only_joining_edge ON public.joining_edge;
CREATE TRIGGER trg_append_only_joining_edge
    BEFORE UPDATE OR DELETE ON public.joining_edge
    FOR EACH ROW EXECUTE FUNCTION public.enforce_append_only();

DROP TRIGGER IF EXISTS trg_append_only_backing ON public.backing;
CREATE TRIGGER trg_append_only_backing
    BEFORE UPDATE OR DELETE ON public.backing
    FOR EACH ROW EXECUTE FUNCTION public.enforce_append_only();

DROP TRIGGER IF EXISTS trg_append_only_value_event ON public.value_event;
CREATE TRIGGER trg_append_only_value_event
    BEFORE UPDATE OR DELETE ON public.value_event
    FOR EACH ROW EXECUTE FUNCTION public.enforce_append_only();

DROP TRIGGER IF EXISTS trg_append_only_reward_share ON public.reward_share;
CREATE TRIGGER trg_append_only_reward_share
    BEFORE UPDATE OR DELETE ON public.reward_share
    FOR EACH ROW EXECUTE FUNCTION public.enforce_append_only();

-- Member Identity Protection Trigger
CREATE OR REPLACE FUNCTION public.prevent_tampering_member_standing()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
BEGIN
    -- Prevent changing auth_id once linked
    IF NEW.auth_id <> OLD.auth_id THEN
        RAISE EXCEPTION 'Identity violation: auth_id cannot be modified once registered.'
            USING ERRCODE = 'restrict_violation';
    END IF;

    NEW.updated_at = timezone('utc'::text, now());
    RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_member_prevent_tampering ON public.member;
CREATE TRIGGER trg_member_prevent_tampering
    BEFORE UPDATE ON public.member
    FOR EACH ROW EXECUTE FUNCTION public.prevent_tampering_member_standing();

-- Backing Chain Hierarchy Cycle Prevention
CREATE OR REPLACE FUNCTION public.validate_backing_hierarchy()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
    v_current_cursor UUID;
    v_depth INT := 0;
    v_max_depth CONSTANT INT := 50;
BEGIN
    v_current_cursor := NEW.backer_id;

    WHILE v_current_cursor IS NOT NULL LOOP
        IF v_current_cursor = NEW.backed_id THEN
            RAISE EXCEPTION 'Backing cycle detected: Member % cannot be backed by an indirect descendant.', NEW.backed_id
                USING ERRCODE = 'check_violation';
        END IF;

        v_depth := v_depth + 1;
        IF v_depth > v_max_depth THEN
            RAISE EXCEPTION 'Backing graph depth limit reached or circular loop detected.'
                USING ERRCODE = 'check_violation';
        END IF;

        SELECT backer_id INTO v_current_cursor
        FROM public.backing
        WHERE backed_id = v_current_cursor;
    END LOOP;

    RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_validate_backing_hierarchy ON public.backing;
CREATE TRIGGER trg_validate_backing_hierarchy
    BEFORE INSERT ON public.backing
    FOR EACH ROW EXECUTE FUNCTION public.validate_backing_hierarchy();

-- Rule 1 & Rule 2 Enforcement Trigger:
-- Ensures rewards must tie to a valid value event, follow the backing chain, and mathematically reduce.
CREATE OR REPLACE FUNCTION public.validate_reward_share_rules()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
    v_actor_id UUID;
    v_event_amount NUMERIC(18, 4);
    v_backer_level_1 UUID;
    v_backer_level_2 UUID;
    v_existing_l1_amount NUMERIC(18, 4);
    v_existing_l2_amount NUMERIC(18, 4);
BEGIN
    -- Rule 1: Fetch value_event context
    SELECT actor_id, amount
    INTO v_actor_id, v_event_amount
    FROM public.value_event
    WHERE id = NEW.value_event_id;

    IF NOT FOUND THEN
        RAISE EXCEPTION 'Rule 1 Violation: reward_share must reference a valid value_event.'
            USING ERRCODE = 'foreign_key_violation';
    END IF;

    -- Resolve Level 1 Backer (Direct backer of the event actor)
    SELECT backer_id INTO v_backer_level_1
    FROM public.backing
    WHERE backed_id = v_actor_id;

    -- Resolve Level 2 Backer (Backer of the Level 1 backer)
    IF v_backer_level_1 IS NOT NULL THEN
        SELECT backer_id INTO v_backer_level_2
        FROM public.backing
        WHERE backed_id = v_backer_level_1;
    END IF;

    -- Rule 2 (Backing chain alignment):
    IF NEW.level = 1 THEN
        IF v_backer_level_1 IS NULL THEN
            RAISE EXCEPTION 'Rule 2 Violation: Actor % has no Level 1 backer in backing chain.', v_actor_id
                USING ERRCODE = 'check_violation';
        END IF;

        IF NEW.recipient_id <> v_backer_level_1 THEN
            RAISE EXCEPTION 'Rule 2 Violation: Level 1 reward recipient (%) must be the direct backer (%) of actor (%).',
                NEW.recipient_id, v_backer_level_1, v_actor_id
                USING ERRCODE = 'check_violation';
        END IF;

        -- If Level 2 share was already registered, verify Level 1 is strictly greater
        SELECT amount INTO v_existing_l2_amount
        FROM public.reward_share
        WHERE value_event_id = NEW.value_event_id AND level = 2;

        IF v_existing_l2_amount IS NOT NULL AND NEW.amount <= v_existing_l2_amount THEN
            RAISE EXCEPTION 'Rule 2 Violation: Level 1 share (%) must be strictly greater than Level 2 share (%).',
                NEW.amount, v_existing_l2_amount
                USING ERRCODE = 'check_violation';
        END IF;

    ELSIF NEW.level = 2 THEN
        IF v_backer_level_2 IS NULL THEN
            RAISE EXCEPTION 'Rule 2 Violation: Actor % has no Level 2 backer in backing chain.', v_actor_id
                USING ERRCODE = 'check_violation';
        END IF;

        IF NEW.recipient_id <> v_backer_level_2 THEN
            RAISE EXCEPTION 'Rule 2 Violation: Level 2 reward recipient (%) must be the second-level backer (%) of actor (%).',
                NEW.recipient_id, v_backer_level_2, v_actor_id
                USING ERRCODE = 'check_violation';
        END IF;

        -- Level 1 share must exist and be strictly greater
        SELECT amount INTO v_existing_l1_amount
        FROM public.reward_share
        WHERE value_event_id = NEW.value_event_id AND level = 1;

        IF v_existing_l1_amount IS NULL THEN
            RAISE EXCEPTION 'Rule 2 Violation: Level 1 share must be recorded before or alongside Level 2 share.'
                USING ERRCODE = 'check_violation';
        END IF;

        IF NEW.amount >= v_existing_l1_amount THEN
            RAISE EXCEPTION 'Rule 2 Violation: Second-level share (%) must be mathematically smaller than first-level share (%).',
                NEW.amount, v_existing_l1_amount
                USING ERRCODE = 'check_violation';
        END IF;
    END IF;

    -- Individual share cannot exceed the value event amount
    IF NEW.amount > v_event_amount THEN
        RAISE EXCEPTION 'Financial Integrity Violation: Reward share amount (%) cannot exceed value_event amount (%).',
            NEW.amount, v_event_amount
            USING ERRCODE = 'check_violation';
    END IF;

    RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_validate_reward_share_rules ON public.reward_share;
CREATE TRIGGER trg_validate_reward_share_rules
    BEFORE INSERT ON public.reward_share
    FOR EACH ROW EXECUTE FUNCTION public.validate_reward_share_rules();

-- Update Standing Score Automatically Upon Reward
CREATE OR REPLACE FUNCTION public.update_standing_on_reward()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
BEGIN
    UPDATE public.member
    SET standing_score = standing_score + NEW.amount,
        updated_at = timezone('utc'::text, now())
    WHERE id = NEW.recipient_id;

    RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_reward_updates_standing ON public.reward_share;
CREATE TRIGGER trg_reward_updates_standing
    AFTER INSERT ON public.reward_share
    FOR EACH ROW EXECUTE FUNCTION public.update_standing_on_reward();

-- ------------------------------------------------------------------------------
-- 5. SUPABASE ROW LEVEL SECURITY (RLS) POLICIES
-- Rule 4: Access from own record only.
-- Users can only query their own standing_score and personal data.
-- They CANNOT read data belonging to their invitees or inviters.
-- ------------------------------------------------------------------------------

-- Helper Function: Returns current authenticated user's member ID
CREATE OR REPLACE FUNCTION public.current_member_id()
RETURNS UUID
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
    SELECT id FROM public.member WHERE auth_id = auth.uid() LIMIT 1;
$$;

-- Enable RLS across all tables
ALTER TABLE public.member ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.joining_edge ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.backing ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.value_event ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.reward_share ENABLE ROW LEVEL SECURITY;

-- Policy: member
-- Members can only read their own profile, standing_score, and status.
DROP POLICY IF EXISTS member_select_own ON public.member;
CREATE POLICY member_select_own ON public.member
    FOR SELECT
    TO authenticated
    USING (auth_id = auth.uid());

-- Policy: reward_share
-- Members can only query their own reward shares.
DROP POLICY IF EXISTS reward_share_select_own ON public.reward_share;
CREATE POLICY reward_share_select_own ON public.reward_share
    FOR SELECT
    TO authenticated
    USING (recipient_id = public.current_member_id());

-- Policy: value_event
-- Members can only query value events where they are the actor or an assigned approver.
DROP POLICY IF EXISTS value_event_select_own ON public.value_event;
CREATE POLICY value_event_select_own ON public.value_event
    FOR SELECT
    TO authenticated
    USING (
        actor_id = public.current_member_id()
        OR approver_1_id = public.current_member_id()
        OR approver_2_id = public.current_member_id()
    );

-- Policy: joining_edge
-- Rule 4 isolation: Members cannot view their invitees or inviters.
-- A member can only verify their own registration edge (where invitee_id = current member).
DROP POLICY IF EXISTS joining_edge_select_own_invitee ON public.joining_edge;
CREATE POLICY joining_edge_select_own_invitee ON public.joining_edge
    FOR SELECT
    TO authenticated
    USING (invitee_id = public.current_member_id());

-- Policy: backing
-- A member can only verify their own backing relationship.
DROP POLICY IF EXISTS backing_select_own_backed ON public.backing;
CREATE POLICY backing_select_own_backed ON public.backing
    FOR SELECT
    TO authenticated
    USING (backed_id = public.current_member_id());

-- ------------------------------------------------------------------------------
-- 6. PERMISSIONS HARDENING
-- ------------------------------------------------------------------------------
REVOKE UPDATE, DELETE, TRUNCATE ON public.joining_edge FROM authenticated, anon, public;
REVOKE UPDATE, DELETE, TRUNCATE ON public.backing FROM authenticated, anon, public;
REVOKE UPDATE, DELETE, TRUNCATE ON public.value_event FROM authenticated, anon, public;
REVOKE UPDATE, DELETE, TRUNCATE ON public.reward_share FROM authenticated, anon, public;
REVOKE UPDATE, DELETE, TRUNCATE ON public.member FROM authenticated, anon, public;

GRANT SELECT ON public.member TO authenticated;
GRANT SELECT ON public.joining_edge TO authenticated;
GRANT SELECT ON public.backing TO authenticated;
GRANT SELECT ON public.value_event TO authenticated;
GRANT SELECT ON public.reward_share TO authenticated;
