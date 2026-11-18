-- Value-event details already enforce their own visibility boundary in this
-- SECURITY DEFINER RPC. Return the actor's profile display fields from that
-- same authorized join, preferring a full name and falling back to email in
-- the frontend. No ledger rows are mutated by this migration.

CREATE OR REPLACE FUNCTION public.get_value_event_detail(p_event_id UUID)
RETURNS JSONB
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
    v_caller       UUID;
    v_event        public.value_event%ROWTYPE;
    v_authorized   BOOLEAN;
    v_actor_name   TEXT;
    v_actor_email  TEXT;
    v_a1_name      TEXT;
    v_a2_name      TEXT;
BEGIN
    IF auth.uid() IS NULL THEN
        RAISE EXCEPTION 'Authentication required' USING ERRCODE = 'insufficient_privilege';
    END IF;

    v_caller := public.current_member_id();
    IF v_caller IS NULL THEN
        RAISE EXCEPTION 'No member record found for this user'
            USING ERRCODE = 'insufficient_privilege';
    END IF;

    SELECT * INTO v_event FROM public.value_event WHERE id = p_event_id;
    IF NOT FOUND THEN
        RAISE EXCEPTION 'Value event not found: %', p_event_id USING ERRCODE = 'no_data_found';
    END IF;

    SELECT public.is_admin() INTO v_authorized;

    IF NOT v_authorized THEN
        v_authorized :=
            v_event.actor_id = v_caller
            OR v_event.approver_1_id = v_caller
            OR v_event.approver_2_id = v_caller
            OR EXISTS (
                SELECT 1 FROM public.reward_share rs
                WHERE rs.value_event_id = p_event_id
                  AND rs.recipient_id = v_caller
            );
    END IF;

    IF NOT v_authorized THEN
        RAISE EXCEPTION
            'Not authorized: this event is not visible to your network position'
            USING ERRCODE = 'insufficient_privilege';
    END IF;

    SELECT
        NULLIF(BTRIM(m.metadata->>'full_name'), ''),
        NULLIF(BTRIM(m.metadata->>'email'), '')
      INTO v_actor_name, v_actor_email
      FROM public.member m
     WHERE m.id = v_event.actor_id;

    SELECT m.metadata->>'full_name' INTO v_a1_name FROM public.member m WHERE m.id = v_event.approver_1_id;
    SELECT m.metadata->>'full_name' INTO v_a2_name FROM public.member m WHERE m.id = v_event.approver_2_id;

    IF v_a1_name IS NULL THEN
        SELECT m.metadata->>'full_name' INTO v_a1_name
        FROM public.value_event_approval vea
        JOIN public.member m ON m.id = vea.approver_id
        WHERE vea.value_event_id = p_event_id AND vea.approval_slot = 'approver_1_id'
        LIMIT 1;
    END IF;

    IF v_a2_name IS NULL THEN
        SELECT m.metadata->>'full_name' INTO v_a2_name
        FROM public.value_event_approval vea
        JOIN public.member m ON m.id = vea.approver_id
        WHERE vea.value_event_id = p_event_id AND vea.approval_slot = 'approver_2_id'
        LIMIT 1;
    END IF;

    RETURN jsonb_build_object(
        'event', to_jsonb(v_event),
        'actor_name', v_actor_name,
        'actor_email', v_actor_email,
        'approver_1_name', v_a1_name,
        'approver_2_name', v_a2_name,
        'approvals', (
            SELECT COALESCE(jsonb_agg(jsonb_build_object(
                'id', vea.id,
                'approver_id', vea.approver_id,
                'approver_name', m.metadata->>'full_name',
                'approval_slot', vea.approval_slot,
                'approval_type', vea.approval_type,
                'created_at', vea.created_at
            ) ORDER BY vea.created_at), '[]'::jsonb)
            FROM public.value_event_approval vea
            JOIN public.member m ON m.id = vea.approver_id
            WHERE vea.value_event_id = p_event_id
        ),
        'shares', (
            SELECT COALESCE(jsonb_agg(jsonb_build_object(
                'reward_id', rs.id,
                'recipient_id', rs.recipient_id,
                'recipient_name', m.metadata->>'full_name',
                'level', rs.level,
                'amount', rs.amount
            )), '[]'::jsonb)
            FROM public.reward_share rs
            JOIN public.member m ON m.id = rs.recipient_id
            WHERE rs.value_event_id = p_event_id
        )
    );
END;
$$;

REVOKE ALL ON FUNCTION public.get_value_event_detail(UUID) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.get_value_event_detail(UUID) TO authenticated, service_role;
