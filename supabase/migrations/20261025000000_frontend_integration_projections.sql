-- =============================================================================
-- FRONTEND INTEGRATION PROJECTIONS
--
-- Read models and append-only peer-vouch records used by the Phase 2 UI.
-- No reward_share is created for an unconfirmed value event: pending amounts
-- below are forecasts only and are deliberately kept outside the ledger.
-- =============================================================================

-- The original admin-proposal migration referred to a non-existent
-- member.full_name column. Member names live in metadata.
CREATE OR REPLACE FUNCTION public.admin_propose_value_event(
    p_actor_id UUID,
    p_amount NUMERIC,
    p_reference TEXT DEFAULT NULL,
    p_description TEXT DEFAULT NULL,
    p_currency TEXT DEFAULT NULL
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
    v_caller_member_id UUID;
    v_actor RECORD;
    v_currency TEXT;
    v_event_id UUID;
BEGIN
    IF auth.uid() IS NULL OR NOT public.is_admin() THEN
        RAISE EXCEPTION 'Not authorized: only administrators can propose value events'
            USING ERRCODE = 'insufficient_privilege';
    END IF;

    SELECT id INTO v_caller_member_id
    FROM public.member
    WHERE auth_id = auth.uid() AND status = 'active';

    IF v_caller_member_id IS NULL THEN
        RAISE EXCEPTION 'No active member record found for this admin'
            USING ERRCODE = 'insufficient_privilege';
    END IF;

    SELECT id, status, metadata->>'full_name' AS full_name
      INTO v_actor
      FROM public.member
     WHERE id = p_actor_id;

    IF NOT FOUND THEN
        RAISE EXCEPTION 'Actor member not found' USING ERRCODE = 'no_data_found';
    END IF;
    IF v_actor.status <> 'active' THEN
        RAISE EXCEPTION 'Actor member is not active' USING ERRCODE = 'restrict_violation';
    END IF;
    IF p_actor_id = v_caller_member_id THEN
        RAISE EXCEPTION 'You cannot propose a value event where you are the actor'
            USING ERRCODE = 'restrict_violation';
    END IF;
    IF p_amount IS NULL OR p_amount <= 0 THEN
        RAISE EXCEPTION 'Amount must be greater than zero' USING ERRCODE = 'check_violation';
    END IF;

    v_currency := COALESCE(NULLIF(UPPER(TRIM(p_currency)), ''), public.active_currency(), 'KES');
    IF v_currency !~ '^[A-Z0-9]{3,10}$' THEN
        RAISE EXCEPTION 'Invalid currency code' USING ERRCODE = 'invalid_parameter_value';
    END IF;

    INSERT INTO public.value_event (
        actor_id, amount, currency, approver_1_id, approver_2_id, status, metadata
    ) VALUES (
        p_actor_id, p_amount, v_currency, v_caller_member_id, NULL,
        'pending_confirmation',
        jsonb_build_object(
            'event_reference', COALESCE(NULLIF(TRIM(p_reference), ''), 'ADMIN-DIRECT'),
            'description', COALESCE(NULLIF(TRIM(p_description), ''), 'Value event recorded by admin'),
            'proposed_by_admin', v_caller_member_id,
            'actor_name', v_actor.full_name
        )
    ) RETURNING id INTO v_event_id;

    INSERT INTO public.value_event_approval (
        value_event_id, approver_id, approval_slot, approval_type
    ) VALUES (v_event_id, v_caller_member_id, 'approver_1_id', 'admin');

    RETURN jsonb_build_object(
        'success', true,
        'event_id', v_event_id,
        'status', 'pending_confirmation',
        'approver_1_id', v_caller_member_id
    );
END;
$$;

-- Dashboard projection. A pending amount is an estimate using the presently
-- active rule. It never appears in reward_share or liquid standing.
CREATE OR REPLACE FUNCTION public.get_dashboard_summary()
RETURNS JSONB
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
    v_caller UUID;
    v_is_admin BOOLEAN;
    v_l1 NUMERIC := 0.70;
    v_l2 NUMERIC := 0.30;
    v_personal_pending NUMERIC := 0;
    v_global_confirmed NUMERIC := 0;
    v_global_pending NUMERIC := 0;
BEGIN
    IF auth.uid() IS NULL THEN
        RAISE EXCEPTION 'Authentication required' USING ERRCODE = 'insufficient_privilege';
    END IF;
    v_caller := public.current_member_id();
    IF v_caller IS NULL THEN
        RAISE EXCEPTION 'No member record found for this user' USING ERRCODE = 'insufficient_privilege';
    END IF;
    v_is_admin := public.is_admin();

    SELECT
        COALESCE((
            SELECT (value->>'level_1')::numeric
              FROM public.rule_config
             WHERE key = 'reward_percentages' AND is_active
             LIMIT 1
        ), v_l1),
        COALESCE((
            SELECT (value->>'level_2')::numeric
              FROM public.rule_config
             WHERE key = 'reward_percentages' AND is_active
             LIMIT 1
        ), v_l2)
      INTO v_l1, v_l2;

    SELECT COALESCE(SUM(
        CASE
          WHEN b1.backer_id = v_caller THEN ve.amount * v_l1
          WHEN b2.backer_id = v_caller THEN ve.amount * v_l2
          ELSE 0
        END
    ), 0)
      INTO v_personal_pending
      FROM public.value_event ve
      JOIN public.backing b1 ON b1.backed_id = ve.actor_id
 LEFT JOIN public.backing b2 ON b2.backed_id = b1.backer_id
     WHERE ve.status = 'pending_confirmation'
       AND (b1.backer_id = v_caller OR b2.backer_id = v_caller);

    IF v_is_admin THEN
        SELECT COALESCE(SUM(rs.amount), 0)
          INTO v_global_confirmed
          FROM public.reward_share rs
          JOIN public.value_event ve ON ve.id = rs.value_event_id
         WHERE ve.status = 'confirmed';

        SELECT COALESCE(SUM(ve.amount * v_l1) + SUM(CASE WHEN b2.backer_id IS NOT NULL THEN ve.amount * v_l2 ELSE 0 END), 0)
          INTO v_global_pending
          FROM public.value_event ve
          JOIN public.backing b1 ON b1.backed_id = ve.actor_id
     LEFT JOIN public.backing b2 ON b2.backed_id = b1.backer_id
         WHERE ve.status = 'pending_confirmation';
    END IF;

    RETURN jsonb_build_object(
        'is_admin', v_is_admin,
        'personal_pending_forecast', v_personal_pending,
        'global_confirmed_standing', CASE WHEN v_is_admin THEN v_global_confirmed ELSE NULL END,
        'global_pending_forecast', CASE WHEN v_is_admin THEN v_global_pending ELSE NULL END
    );
END;
$$;

REVOKE ALL ON FUNCTION public.get_dashboard_summary() FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.get_dashboard_summary() TO authenticated, service_role;

-- A vouch is an append-only activity record. identity_signal retains its
-- coarse "has ever been vouched" role while this table preserves history.
CREATE TABLE IF NOT EXISTS public.skill_vouch (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    member_id UUID NOT NULL REFERENCES public.member(id) ON DELETE RESTRICT,
    vouched_by_member_id UUID NOT NULL REFERENCES public.member(id) ON DELETE RESTRICT,
    skill TEXT NOT NULL CHECK (skill IN ('Sales', 'Partnerships', 'Integration', 'Support', 'Leadership')),
    created_at TIMESTAMPTZ NOT NULL DEFAULT timezone('utc'::text, now()),
    CONSTRAINT skill_vouch_not_self CHECK (member_id <> vouched_by_member_id)
);

ALTER TABLE public.skill_vouch ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.skill_vouch FROM PUBLIC, anon, authenticated;
GRANT SELECT ON public.skill_vouch TO authenticated, service_role;

CREATE TRIGGER trg_append_only_skill_vouch
    BEFORE UPDATE OR DELETE ON public.skill_vouch
    FOR EACH ROW EXECUTE FUNCTION public.enforce_append_only();

CREATE OR REPLACE FUNCTION public.record_skill_vouch(p_member_id UUID, p_skill TEXT)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
    v_caller UUID;
    v_target_exists BOOLEAN;
BEGIN
    IF auth.uid() IS NULL THEN
        RAISE EXCEPTION 'Authentication required' USING ERRCODE = 'insufficient_privilege';
    END IF;
    v_caller := public.current_member_id();
    IF v_caller IS NULL OR p_member_id = v_caller THEN
        RAISE EXCEPTION 'You cannot vouch for yourself' USING ERRCODE = 'restrict_violation';
    END IF;
    IF p_skill NOT IN ('Sales', 'Partnerships', 'Integration', 'Support', 'Leadership') THEN
        RAISE EXCEPTION 'Unsupported skill' USING ERRCODE = 'invalid_parameter_value';
    END IF;

    SELECT EXISTS (
        SELECT 1 FROM public.member m
         WHERE m.id = p_member_id AND m.status = 'active'
           AND (
               public.is_admin()
               OR EXISTS (SELECT 1 FROM public.backing b WHERE b.backer_id = v_caller AND b.backed_id = p_member_id)
               OR EXISTS (SELECT 1 FROM public.backing b WHERE b.backed_id = v_caller AND b.backer_id = p_member_id)
               OR EXISTS (
                    SELECT 1 FROM public.backing first_hop
                    JOIN public.backing second_hop ON second_hop.backer_id = first_hop.backed_id
                     WHERE first_hop.backer_id = v_caller AND second_hop.backed_id = p_member_id
               )
           )
    ) INTO v_target_exists;
    IF NOT v_target_exists THEN
        RAISE EXCEPTION 'Not authorized: member is invisible to your network position'
            USING ERRCODE = 'insufficient_privilege';
    END IF;

    INSERT INTO public.skill_vouch (member_id, vouched_by_member_id, skill)
    VALUES (p_member_id, v_caller, p_skill);

    INSERT INTO public.identity_signal (member_id, signal, source, signal_metadata)
    VALUES (p_member_id, 'skill_vouched', 'app', jsonb_build_object('vouched_by', v_caller))
    ON CONFLICT (member_id, signal) DO NOTHING;

    RETURN jsonb_build_object('success', true, 'member_id', p_member_id, 'skill', p_skill);
END;
$$;

CREATE OR REPLACE FUNCTION public.get_skill_vouches(p_member_id UUID)
RETURNS JSONB
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
    v_caller UUID;
BEGIN
    IF auth.uid() IS NULL THEN
        RAISE EXCEPTION 'Authentication required' USING ERRCODE = 'insufficient_privilege';
    END IF;
    v_caller := public.current_member_id();
    IF v_caller IS NULL THEN
        RAISE EXCEPTION 'No member record found for this user' USING ERRCODE = 'insufficient_privilege';
    END IF;
    IF NOT public.is_admin()
       AND p_member_id <> v_caller
       AND NOT EXISTS (SELECT 1 FROM public.backing b WHERE b.backer_id = v_caller AND b.backed_id = p_member_id)
       AND NOT EXISTS (
           SELECT 1 FROM public.backing first_hop
           JOIN public.backing second_hop ON second_hop.backer_id = first_hop.backed_id
            WHERE first_hop.backer_id = v_caller AND second_hop.backed_id = p_member_id
       ) THEN
        RAISE EXCEPTION 'Not authorized: member is invisible to your network position'
            USING ERRCODE = 'insufficient_privilege';
    END IF;

    RETURN COALESCE((
        SELECT jsonb_agg(jsonb_build_object(
            'id', sv.id,
            'skill', sv.skill,
            'vouched_by_member_id', sv.vouched_by_member_id,
            'vouched_by_name', m.metadata->>'full_name',
            'created_at', sv.created_at
        ) ORDER BY sv.created_at DESC)
        FROM public.skill_vouch sv
        JOIN public.member m ON m.id = sv.vouched_by_member_id
        WHERE sv.member_id = p_member_id
    ), '[]'::jsonb);
END;
$$;

REVOKE ALL ON FUNCTION public.record_skill_vouch(UUID, TEXT) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.record_skill_vouch(UUID, TEXT) TO authenticated, service_role;
REVOKE ALL ON FUNCTION public.get_skill_vouches(UUID) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.get_skill_vouches(UUID) TO authenticated, service_role;

NOTIFY pgrst, 'reload schema';
