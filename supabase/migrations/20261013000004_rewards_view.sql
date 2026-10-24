-- ==============================================================================
-- F1 — MY REWARDS VIEW (PLAN.md §3)
--
-- Members finally SEE the value the ledger creates: their received reward
-- shares (pending shares included, labelled by the event's sign-off status)
-- and the events they acted on. Read-only SECURITY DEFINER view — the WHERE
-- clause implements the row filter explicitly, mirroring the RLS posture
-- (recipient rows, plus actor rows for their own triggered events).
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
    (rs.recipient_id = public.current_member_id()) AS incoming
FROM public.reward_share rs
JOIN public.value_event ve ON ve.id = rs.value_event_id
WHERE rs.recipient_id = public.current_member_id()
   OR ve.actor_id = public.current_member_id();

COMMENT ON VIEW public.my_rewards IS
    'F1: the caller''s received reward shares (incl. pending sign-off ones) plus the events they acted on. Server-filtered; client roles get SELECT only.';

-- Default-privilege grants (Supabase grants ALL on new tables/views to client
-- roles) must be explicitly stripped: the view is SELECT-only for clients.
REVOKE ALL ON public.my_rewards FROM PUBLIC, anon, authenticated;
GRANT SELECT ON public.my_rewards TO authenticated;

NOTIFY pgrst, 'reload schema';
