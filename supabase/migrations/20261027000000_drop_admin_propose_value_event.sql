-- ==============================================================================
-- DROP ADMIN PROPOSE VALUE EVENT RPC (ledger write path retirement)
--
-- The in-app admin proposal path (20261024000000_admin_propose_event_rpc.sql,
-- fixed in 20261025000000_frontend_integration_projections.sql) is retired:
-- value events are created ONLY by the erpnext-webhook function from deals
-- actually won in ERPNext, then dual-signed via confirm_value_event
-- (maker-checker, AGENTS.md §3). Keeping a second server-side creator that
-- bypasses the CRM split would be a standing hole in the guard the webhook
-- path was built to enforce.
--
-- The UI no longer calls this RPC (the "Propose Event" sheet stages
-- opportunities in opportunity_tracker and relays them to ERPNext via the
-- submit-opportunity Edge Function instead), and its TypeScript Database type
-- entry has been removed with this migration.
-- ==============================================================================

REVOKE EXECUTE ON FUNCTION public.admin_propose_value_event(UUID, NUMERIC, TEXT, TEXT, TEXT)
    FROM authenticated, service_role;

DROP FUNCTION IF EXISTS public.admin_propose_value_event(UUID, NUMERIC, TEXT, TEXT, TEXT);

NOTIFY pgrst, 'reload schema';
