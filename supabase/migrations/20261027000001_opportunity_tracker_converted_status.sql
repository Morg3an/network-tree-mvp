-- ERPNext uses "Converted" as the terminal successful Opportunity status.
-- Preserve that CRM value in the mutable tracker; the frontend maps it to
-- partner-friendly language at render time.

ALTER TABLE public.opportunity_tracker
    DROP CONSTRAINT IF EXISTS opportunity_tracker_status_valid;

ALTER TABLE public.opportunity_tracker
    ADD CONSTRAINT opportunity_tracker_status_valid
    CHECK (status IN ('Submitted', 'In Review', 'Negotiating', 'Converted', 'Lost'));
