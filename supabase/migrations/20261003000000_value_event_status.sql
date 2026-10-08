-- ==============================================================================
-- REFERRAL NETWORK LEDGER - VALUE EVENT PENDING STATUS SUPPORT
-- Allows unconfirmed/pending value events from ERPNext webhooks prior to dual sign-off.
-- ==============================================================================

-- 1. Add status column to value_event table
ALTER TABLE public.value_event 
    ADD COLUMN IF NOT EXISTS status VARCHAR(32) NOT NULL DEFAULT 'pending_confirmation';

-- 2. Allow approvers to be initially null while pending confirmation
ALTER TABLE public.value_event 
    ALTER COLUMN approver_1_id DROP NOT NULL;

ALTER TABLE public.value_event 
    ALTER COLUMN approver_2_id DROP NOT NULL;

-- 3. Add index for querying pending events by status
CREATE INDEX IF NOT EXISTS idx_value_event_status ON public.value_event(status);

-- 4. Notify PostgREST to reload schema
NOTIFY pgrst, 'reload schema';
