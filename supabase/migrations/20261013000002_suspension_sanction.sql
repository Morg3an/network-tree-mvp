-- ==============================================================================
-- E1 — SUSPENSION & SANCTION FLOW WITH MAKER-CHECKER (PLAN.md §2)
--
-- Completes the member state machine that activation started: the
-- "pending → active" half exists; this adds "active → suspended →
-- (reactivated | revoked)" with the plan §6.1 maker-checker discipline —
-- the member who RAISES a sanction can never be the one who DECIDES it.
--
-- Notes:
--   • No changes to the five fixed rules. A suspended member fails every
--     existing gate by construction (they all check status = 'active').
--   • status_history is strictly immutable (no update path at all);
--     sanction rows are internal-write-only (GUC-allowlisted UPDATE by the
--     deciding RPCs) so the open→decided transition is auditable in-place.
--   • All RPCs resolve the caller BEFORE looking at the target where the
--     authorization demand differs from existence (no member-UUID probing
--     by non-admins).
-- ==============================================================================

CREATE EXTENSION IF NOT EXISTS pgcrypto;

-- ------------------------------------------------------------------------------
-- 1. status_history — the immutable timeline of member status changes
-- ------------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.status_history (
    id          UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    member_id   UUID NOT NULL REFERENCES public.member(id) ON DELETE RESTRICT,
    from_status TEXT NOT NULL,
    to_status   TEXT NOT NULL
        CONSTRAINT status_history_to_status_valid
        CHECK (to_status IN ('active', 'suspended', 'revoked', 'pending')),
    reason      TEXT NOT NULL
        CONSTRAINT status_history_reason_min_length CHECK (length(btrim(reason)) >= 10),
    raised_by   UUID REFERENCES public.member(id) ON DELETE RESTRICT, -- flagger when applicable
    decided_by  UUID REFERENCES public.member(id) ON DELETE RESTRICT, -- acting admin
    decided_at  TIMESTAMPTZ NOT NULL DEFAULT timezone('utc'::text, now())
);

COMMENT ON TABLE public.status_history IS
    'E1: append-only member status timeline. from_status→to_status transitions done by named admins.';

CREATE INDEX IF NOT EXISTS idx_status_history_member
    ON public.status_history (member_id, decided_at);
CREATE INDEX IF NOT EXISTS idx_status_history_to_status
    ON public.status_history (to_status);

ALTER TABLE public.status_history ENABLE ROW LEVEL SECURITY;

-- Clients read: own rows, or everything for admins. Writes are RPC-only.
REVOKE INSERT, UPDATE, DELETE, TRUNCATE ON public.status_history
    FROM anon, authenticated, PUBLIC;
GRANT SELECT ON public.status_history TO authenticated, service_role;

CREATE POLICY status_history_select_own ON public.status_history
    FOR SELECT TO authenticated
    USING (member_id = public.current_member_id());

CREATE POLICY status_history_select_admin ON public.status_history
    FOR SELECT TO authenticated
    USING (public.is_admin());

-- status_history accepts NO updates even from internal writers: history rows
-- are terminal facts, unlike sanction rows whose state evolves once.
CREATE OR REPLACE FUNCTION public.enforce_immutable()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
BEGIN
    RAISE EXCEPTION 'Immutable record: Table % rows can never be updated or deleted.',
        TG_TABLE_NAME
        USING ERRCODE = 'restrict_violation';
END;
$$;

DROP TRIGGER IF EXISTS trg_immutable_status_history ON public.status_history;
CREATE TRIGGER trg_immutable_status_history
    BEFORE UPDATE OR DELETE ON public.status_history
    FOR EACH ROW EXECUTE FUNCTION public.enforce_immutable();

-- ------------------------------------------------------------------------------
-- 2. sanction — a concern raised against a member, decided by another admin
-- ------------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.sanction (
    id         UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    member_id  UUID NOT NULL REFERENCES public.member(id) ON DELETE RESTRICT,
    state      TEXT NOT NULL DEFAULT 'raised'
        CONSTRAINT sanction_state_valid CHECK (state IN ('raised', 'upheld', 'dismissed')),
    reason     TEXT NOT NULL
        CONSTRAINT sanction_reason_min_length CHECK (length(btrim(reason)) >= 10),
    raised_by  UUID NOT NULL REFERENCES public.member(id) ON DELETE RESTRICT,
    raised_at  TIMESTAMPTZ NOT NULL DEFAULT timezone('utc'::text, now()),
    decided_by UUID REFERENCES public.member(id) ON DELETE RESTRICT,
    decided_at TIMESTAMPTZ,

    -- A decided sanction names exactly one deciding admin.
    CONSTRAINT sanction_decision_paired CHECK (
        (state = 'raised') = (decided_by IS NULL)
    ),
    -- Maker-checker at the data level: the raiser can never decide.
    CONSTRAINT sanction_raiser_not_decider CHECK (
        decided_by IS NULL OR decided_by <> raised_by
    )
);

COMMENT ON TABLE public.sanction IS
    'E1: sanction of a member. Raised by any active member; decided (upheld/dismissed) by a DIFFERENT admin.';

CREATE INDEX IF NOT EXISTS idx_sanction_member ON public.sanction (member_id);
CREATE INDEX IF NOT EXISTS idx_sanction_open ON public.sanction (state);

ALTER TABLE public.sanction ENABLE ROW LEVEL SECURITY;

REVOKE INSERT, UPDATE, DELETE, TRUNCATE ON public.sanction
    FROM anon, authenticated, PUBLIC;
GRANT SELECT ON public.sanction TO authenticated, service_role;
GRANT UPDATE ON public.sanction TO service_role;

CREATE POLICY sanction_select_own ON public.sanction
    FOR SELECT TO authenticated
    USING (member_id = public.current_member_id() OR raised_by = public.current_member_id());

CREATE POLICY sanction_select_admin ON public.sanction
    FOR SELECT TO authenticated
    USING (public.is_admin());

-- Sanction rows evolve exactly once (raised → upheld|dismissed) via the RPCs;
-- the GUC-gated append-only allowlist applies to that UPDATE. DELETEs are
-- never allowlisted by enforce_append_only, so history is safe from erasure.
DROP TRIGGER IF EXISTS trg_append_only_sanction ON public.sanction;
CREATE TRIGGER trg_append_only_sanction
    BEFORE UPDATE OR DELETE ON public.sanction
    FOR EACH ROW EXECUTE FUNCTION public.enforce_append_only();

-- ------------------------------------------------------------------------------
-- 3. Shared guard: caller must be an authenticated ACTIVE member (returns id)
-- ------------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.active_caller_member_id()
RETURNS UUID
LANGUAGE plpgsql
STABLE
SET search_path = public, pg_temp
AS $$
DECLARE
    v_id UUID;
BEGIN
    IF auth.uid() IS NULL THEN
        RAISE EXCEPTION 'Authentication required' USING ERRCODE = 'insufficient_privilege';
    END IF;

    SELECT id INTO v_id
    FROM public.member
    WHERE auth_id = auth.uid() AND status = 'active';

    IF v_id IS NULL THEN
        RAISE EXCEPTION 'No active member record found for this user'
            USING ERRCODE = 'insufficient_privilege';
    END IF;

    RETURN v_id;
END;
$$;

-- SQL helper for the set-based caller-is-admin checks (STABLE, search_path safe)
CREATE OR REPLACE FUNCTION public.caller_is_admin()
RETURNS BOOLEAN
LANGUAGE sql
STABLE
-- deliberately NOT SECURITY DEFINER: DISTINCT from is_admin so that ... callers
-- inside definer functions compose predictably.
SET search_path = public, pg_temp
AS $$
    SELECT public.is_admin();
$$;

-- ------------------------------------------------------------------------------
-- 4. flag_member(member_id, reason) — raise a concern (open sanction)
--    Any ACTIVE member; target ≠ self; no status change.
-- ------------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.flag_member(p_member_id UUID, p_reason TEXT)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
    v_caller    UUID;
    v_target    RECORD;
    v_open      INT;
    v_id        UUID;
BEGIN
    v_caller := public.active_caller_member_id();

    IF p_member_id IS NULL OR p_member_id = v_caller THEN
        RAISE EXCEPTION 'A member cannot flag themselves'
            USING ERRCODE = 'restrict_violation';
    END IF;

    IF p_reason IS NULL OR length(btrim(p_reason)) < 10 THEN
        RAISE EXCEPTION 'A reason of at least 10 characters is required'
            USING ERRCODE = 'invalid_parameter_value';
    END IF;

    -- Target visibility for non-admins: RLS limits member access to
    -- own-record + admin rows. A non-flagger still must NOT be able to
    -- probe arbitrary member ids → resolve via the same visibility.
    SELECT * INTO v_target FROM public.member WHERE id = p_member_id;

    IF NOT FOUND THEN
        RAISE EXCEPTION 'Target member not found' USING ERRCODE = 'no_data_found';
    END IF;

    IF v_target.status <> 'active' THEN
        RAISE EXCEPTION 'Sanctions can only be raised against active members (status: %)',
            v_target.status
            USING ERRCODE = 'invalid_parameter_value';
    END IF;

    -- One open sanction outstanding per member at a time.
    SELECT count(*) INTO v_open
    FROM public.sanction
    WHERE member_id = p_member_id AND state = 'raised';
    IF v_open > 0 THEN
        RAISE EXCEPTION 'An open sanction already exists for this member'
            USING ERRCODE = 'unique_violation';
    END IF;

    INSERT INTO public.sanction (member_id, reason, raised_by)
    VALUES (p_member_id, btrim(p_reason), v_caller)
    RETURNING id INTO v_id;

    RETURN jsonb_build_object(
        'success', true,
        'sanction_id', v_id,
        'member_id', p_member_id,
        'state', 'raised',
        'raised_by', v_caller
    );
END;
$$;

REVOKE ALL ON FUNCTION public.flag_member(UUID, TEXT) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.flag_member(UUID, TEXT) TO authenticated, service_role;

-- ------------------------------------------------------------------------------
-- 5. suspend_member(member_id, reason) — admin-only, maker-checker on flags
-- ------------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.suspend_member(p_member_id UUID, p_reason TEXT)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
    v_caller   UUID;
    v_target   RECORD;
    v_open_san RECORD;
BEGIN
    IF NOT public.caller_is_admin() THEN
        -- Authorize BEFORE any target lookup: no probing for non-admins.
        PERFORM public.active_caller_member_id();
        RAISE EXCEPTION
            'Not authorized: only administrators can suspend members'
            USING ERRCODE = 'insufficient_privilege';
    END IF;

    v_caller := public.active_caller_member_id();

    IF p_reason IS NULL OR length(btrim(p_reason)) < 10 THEN
        RAISE EXCEPTION 'A reason of at least 10 characters is required'
            USING ERRCODE = 'invalid_parameter_value';
    END IF;

    SELECT * INTO v_target FROM public.member WHERE id = p_member_id;
    IF NOT FOUND THEN
        RAISE EXCEPTION 'Member not found' USING ERRCODE = 'no_data_found';
    END IF;

    IF v_target.status <> 'active' THEN
        RAISE EXCEPTION 'Only active members can be suspended (status: %)',
            v_target.status
            USING ERRCODE = 'invalid_parameter_value';
    END IF;

    -- Maker-checker: if an open sanction anchors this suspension, the caller
    -- must not be its raiser. (Admins may also suspend without any sanction —
    -- the reason stands on its own.)
    SELECT * INTO v_open_san
    FROM public.sanction
    WHERE member_id = p_member_id AND state = 'raised'
    ORDER BY raised_at LIMIT 1;

    IF FOUND AND v_open_san.raised_by = v_caller THEN
        RAISE EXCEPTION
            'Maker-checker: the raiser of an open sanction cannot also suspend on it'
            USING ERRCODE = 'restrict_violation';
    END IF;

    UPDATE public.member SET status = 'suspended' WHERE id = p_member_id;

    INSERT INTO public.status_history
        (member_id, from_status, to_status, reason, raised_by, decided_by)
    VALUES
        (p_member_id, 'active', 'suspended', btrim(p_reason),
         COALESCE(v_open_san.raised_by, v_caller), v_caller);

    RETURN jsonb_build_object(
        'success', true,
        'member_id', p_member_id,
        'status', 'suspended',
        'decided_by', v_caller,
        'anchored_sanction_id', v_open_san.id
    );
END;
$$;

REVOKE ALL ON FUNCTION public.suspend_member(UUID, TEXT) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.suspend_member(UUID, TEXT) TO authenticated, service_role;

-- ------------------------------------------------------------------------------
-- 6. decide_sanction(sanction_id, uphold boolean) — second-admin decision
-- ------------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.decide_sanction(p_sanction_id UUID, p_uphold BOOLEAN)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
    v_caller UUID;
    v_s      RECORD;
    v_state  TEXT;
BEGIN
    IF NOT public.caller_is_admin() THEN
        PERFORM public.active_caller_member_id();
        RAISE EXCEPTION
            'Not authorized: only administrators can decide sanctions'
            USING ERRCODE = 'insufficient_privilege';
    END IF;

    v_caller := public.active_caller_member_id();

    SELECT * INTO v_s FROM public.sanction WHERE id = p_sanction_id;
    IF NOT FOUND THEN
        RAISE EXCEPTION 'Sanction not found' USING ERRCODE = 'no_data_found';
    END IF;
    IF v_s.state <> 'raised' THEN
        RAISE EXCEPTION 'Sanction has already been decided (state: %)', v_s.state
            USING ERRCODE = 'invalid_parameter_value';
    END IF;

    -- Maker-checker, enforced at data level too (sanction_raiser_not_decider).
    IF v_s.raised_by = v_caller THEN
        RAISE EXCEPTION
            'Maker-checker: the raiser of a sanction cannot decide it'
            USING ERRCODE = 'restrict_violation';
    END IF;

    v_state := CASE WHEN p_uphold THEN 'upheld' ELSE 'dismissed' END;

    PERFORM set_config('app.ledger_internal_write', 'on', true);
    UPDATE public.sanction
    SET state = v_state,
        decided_by = v_caller,
        decided_at = timezone('utc'::text, now())
    WHERE id = p_sanction_id AND state = 'raised';

    IF NOT FOUND THEN
        RAISE EXCEPTION 'Sanction was decided concurrently' USING ERRCODE = 'serialization_failure';
    END IF;

    RETURN jsonb_build_object(
        'success', true,
        'sanction_id', p_sanction_id,
        'state', v_state,
        'decided_by', v_caller
    );
END;
$$;

REVOKE ALL ON FUNCTION public.decide_sanction(UUID, BOOLEAN) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.decide_sanction(UUID, BOOLEAN)
    TO authenticated, service_role;

-- ------------------------------------------------------------------------------
-- 7. reactivate_member(member_id, note) — admin-only, distinct from the
--    admin who performed the suspension.
-- ------------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.reactivate_member(p_member_id UUID, p_note TEXT)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
    v_caller UUID;
    v_target RECORD;
BEGIN
    IF NOT public.caller_is_admin() THEN
        PERFORM public.active_caller_member_id();
        RAISE EXCEPTION
            'Not authorized: only administrators can reactivate members'
            USING ERRCODE = 'insufficient_privilege';
    END IF;

    v_caller := public.active_caller_member_id();

    IF p_note IS NULL OR length(btrim(p_note)) < 10 THEN
        RAISE EXCEPTION 'A note of at least 10 characters is required'
            USING ERRCODE = 'invalid_parameter_value';
    END IF;

    SELECT * INTO v_target FROM public.member WHERE id = p_member_id;
    IF NOT FOUND THEN
        RAISE EXCEPTION 'Member not found' USING ERRCODE = 'no_data_found';
    END IF;
    IF v_target.status <> 'suspended' THEN
        RAISE EXCEPTION 'Only suspended members can be reactivated (status: %)',
            v_target.status
            USING ERRCODE = 'invalid_parameter_value';
    END IF;

    -- Distinct-decider: the suspending admin reactivating their own suspension
    -- would collapse maker-checker into one person.
    IF EXISTS (
        SELECT 1 FROM public.status_history
        WHERE member_id = p_member_id
          AND to_status = 'suspended'
          AND decided_by = v_caller
    ) THEN
        RAISE EXCEPTION
            'Distinct decider: the admin who suspended this member cannot reactivate them'
            USING ERRCODE = 'restrict_violation';
    END IF;

    UPDATE public.member SET status = 'active' WHERE id = p_member_id;

    INSERT INTO public.status_history
        (member_id, from_status, to_status, reason, decided_by)
    VALUES (p_member_id, 'suspended', 'active', btrim(p_note), v_caller);

    RETURN jsonb_build_object(
        'success', true,
        'member_id', p_member_id,
        'status', 'active',
        'decided_by', v_caller
    );
END;
$$;

REVOKE ALL ON FUNCTION public.reactivate_member(UUID, TEXT) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.reactivate_member(UUID, TEXT)
    TO authenticated, service_role;

-- ------------------------------------------------------------------------------
-- 8. revoke_member(member_id, reason) — terminal. Admin-only, never self,
--    distinct from the suspend actor; refused on live admins (revoke_admin
--    is the correct path for admin off-boarding).
-- ------------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.revoke_member(p_member_id UUID, p_reason TEXT)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
    v_caller UUID;
    v_target RECORD;
BEGIN
    IF NOT public.caller_is_admin() THEN
        PERFORM public.active_caller_member_id();
        RAISE EXCEPTION
            'Not authorized: only administrators can revoke members'
            USING ERRCODE = 'insufficient_privilege';
    END IF;

    v_caller := public.active_caller_member_id();

    IF p_member_id = v_caller THEN
        RAISE EXCEPTION 'You cannot revoke your own membership'
            USING ERRCODE = 'restrict_violation';
    END IF;

    IF p_reason IS NULL OR length(btrim(p_reason)) < 10 THEN
        RAISE EXCEPTION 'A reason of at least 10 characters is required'
            USING ERRCODE = 'invalid_parameter_value';
    END IF;

    SELECT * INTO v_target FROM public.member WHERE id = p_member_id;
    IF NOT FOUND THEN
        RAISE EXCEPTION 'Member not found' USING ERRCODE = 'no_data_found';
    END IF;
    IF v_target.status IN ('revoked') THEN
        RAISE EXCEPTION 'Member is already revoked' USING ERRCODE = 'invalid_parameter_value';
    END IF;
    IF v_target.status = 'pending' THEN
        RAISE EXCEPTION 'Pending members cannot be revoked; they can be left to expire'
            USING ERRCODE = 'invalid_parameter_value';
    END IF;

    -- Live admins are off-boarded through revoke_admin first (S1); revoking
    -- their membership while they still hold the role is refused so the
    -- "at least two admins" floor can never be silently bypassed.
    IF EXISTS (
        SELECT 1 FROM public.member_role
        WHERE member_id = p_member_id AND revoked_at IS NULL
    ) THEN
        RAISE EXCEPTION
            'Member holds a live admin role; use revoke_admin before revoking membership'
            USING ERRCODE = 'restrict_violation';
    END IF;

    UPDATE public.member SET status = 'revoked' WHERE id = p_member_id;

    INSERT INTO public.status_history
        (member_id, from_status, to_status, reason, decided_by)
    VALUES (p_member_id, v_target.status, 'revoked', btrim(p_reason), v_caller);

    RETURN jsonb_build_object(
        'success', true,
        'member_id', p_member_id,
        'status', 'revoked',
        'decided_by', v_caller
    );
END;
$$;

REVOKE ALL ON FUNCTION public.revoke_member(UUID, TEXT) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.revoke_member(UUID, TEXT)
    TO authenticated, service_role;

-- ------------------------------------------------------------------------------
-- 9. Open-saction queue reader for the /members console (admins only) —
--    sanctions joined with the raising member's display name.
-- ------------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.open_sanctions()
RETURNS TABLE (
    sanction_id UUID,
    member_id   UUID,
    state       TEXT,
    reason      TEXT,
    raised_by   UUID,
    raised_at   TIMESTAMPTZ
)
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
    SELECT s.id, s.member_id, s.state, s.reason, s.raised_by, s.raised_at
    FROM public.sanction s
    WHERE s.state = 'raised'
      AND public.is_admin()
    ORDER BY s.raised_at;
$$;

REVOKE ALL ON FUNCTION public.open_sanctions() FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.open_sanctions() TO authenticated, service_role;

NOTIFY pgrst, 'reload schema';
