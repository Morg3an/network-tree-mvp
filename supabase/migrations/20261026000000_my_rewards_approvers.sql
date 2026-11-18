-- ==============================================================================
-- MY_REWARDS: EXPOSE APPROVER SLOTS (frontend-alignment, additive only)
--
-- Re-emits the my_rewards view with two passthrough columns from value_event
-- (approver_1_id, approver_2_id) so member-facing lists can show the two-stage
-- pending label used by the Lovable prototype UI:
--   approver_1_id IS NULL  -> "Awaiting first approver"
--   approver_1_id NOT NULL -> "Awaiting co-signer"
--
-- NOTHING ELSE CHANGES: the row filter, the liquid-standing aggregates, the
-- security_barrier/security_invoker options, and the grant posture are
-- byte-identical to migration 20261023000000. test_rewards_view.sql must pass
-- unchanged after this migration (it asserts the same grant posture and the
-- same per-role row filtering).
--
-- This is a display projection only: no RPC, no policy, no grant, and no
-- business-rule path is touched. The ledger's dual sign-off semantics live
-- entirely in confirm_value_event / value_event_approval, untouched here.
-- ==============================================================================

CREATE OR REPLACE VIEW public.my_rewards
WITH (security_barrier = true, security_invoker = false)
AS
SELECT
    rs.id                                   AS reward_id,
    rs.value_event_id,
    rs.recipient_id,
    rs.level,
    rs.amount,
    ve.amount                               AS event_amount,
    ve.currency,
    ve.status                               AS event_status,
    ve.actor_id,
    ve.created_at                           AS event_created_at,
    ve.metadata->>'event_reference'         AS event_reference,
    ve.metadata->>'description'             AS event_description,
    (rs.recipient_id = public.current_member_id()) AS incoming,
    (SELECT COALESCE(SUM(rs2.amount), 0)
       FROM public.reward_share rs2
      WHERE rs2.recipient_id = public.current_member_id()) AS total_accrued,
    (SELECT COALESCE(SUM(rr.points_deducted), 0)
       FROM public.redemption_request rr
      WHERE rr.member_id = public.current_member_id()
        AND rr.status <> 'rejected')                    AS points_deducted,
    (SELECT COALESCE(SUM(rs2.amount), 0)
       FROM public.reward_share rs2
      WHERE rs2.recipient_id = public.current_member_id())
    -
    (SELECT COALESCE(SUM(rr.points_deducted), 0)
       FROM public.redemption_request rr
      WHERE rr.member_id = public.current_member_id()
        AND rr.status <> 'rejected')                    AS liquid_standing,
    -- Appended AFTER the existing columns: CREATE OR REPLACE VIEW may only add
    -- columns at the end of the existing column list (else SQLSTATE 42P16).
    ve.approver_1_id                        AS approver_1_id,
    ve.approver_2_id                        AS approver_2_id
FROM public.reward_share rs
JOIN public.value_event ve ON ve.id = rs.value_event_id
WHERE rs.recipient_id = public.current_member_id()
   OR ve.actor_id = public.current_member_id();

COMMENT ON VIEW public.my_rewards IS
    'F1 + Phase 2: the caller''s reward shares and actor events, plus liquid standing (total_accrued - points_deducted; rejected redemptions excluded), with approver slots exposed for the two-stage pending label. Server-filtered; client roles get SELECT only.';

REVOKE ALL ON public.my_rewards FROM PUBLIC, anon, authenticated;
GRANT SELECT ON public.my_rewards TO authenticated;

NOTIFY pgrst, 'reload schema';
