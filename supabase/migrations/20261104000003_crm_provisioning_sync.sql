-- ==============================================================================
-- Gateway amendment 1 (self-healing CRM provisioning): sync_member_crm_metadata
--
-- The gateway worker creates a Frappe Lead + Contact for a member that has no
-- CRM link, then records the returned names here. The actor mapping
-- member.metadata->>'erpnext_contact_id' is what the ERPNext webhook uses to
-- attribute deals (AGENTS.md §15), so this write is security-critical:
--
--   * write-once  — an existing link is never re-pointed (23001); repeating
--                   the same link is an idempotent no-op ('unchanged').
--   * unique      — one contact id belongs to at most one member (23505),
--                   enforced by a unique partial index as well as the check.
--   * serialized  — per-member advisory xact lock + member row lock, so two
--                   parallel provisioning jobs cannot both link.
--   * narrow      — EXECUTE for the crm_worker login role only. No client
--                   role, no service_role, and no UPDATE grant on member.
--   * evidenced   — appends identity_signal 'erpnext_contact_mapped'
--                   (source 'gateway').
--
-- Keys written match what submit-opportunity and the webhook read:
-- erpnext_party_id (Frappe Lead name), erpnext_contact_id (Contact name).
-- Idempotent.
-- ==============================================================================

-- ------------------------------------------------------------------------------
-- 1. crm_worker login role (outbox worker, Phase 3). Same posture as the
--    other gateway roles: NOINHERIT, no memberships, no table grants.
--    Password: seed.sql locally; out-of-band on hosted projects.
-- ------------------------------------------------------------------------------
DO $$
BEGIN
    IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'crm_worker') THEN
        CREATE ROLE crm_worker LOGIN NOINHERIT;
    END IF;
END
$$;
ALTER ROLE crm_worker NOCREATEDB NOCREATEROLE NOINHERIT;
ALTER ROLE crm_worker SET statement_timeout = '10s';
GRANT USAGE ON SCHEMA public TO crm_worker;

DO $$
BEGIN
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'crm_worker'
               AND (rolsuper OR rolbypassrls OR rolreplication OR rolcreaterole OR rolcreatedb OR rolinherit)) THEN
        RAISE EXCEPTION 'crm_worker must not be privileged';
    END IF;
END
$$;

-- ------------------------------------------------------------------------------
-- 2. identity_signal provenance: allow source 'gateway'.
-- ------------------------------------------------------------------------------
ALTER TABLE public.identity_signal DROP CONSTRAINT IF EXISTS identity_signal_source_valid;
ALTER TABLE public.identity_signal ADD CONSTRAINT identity_signal_source_valid
    CHECK (source IN ('auth', 'app', 'admin', 'webhook', 'gateway'));

-- ------------------------------------------------------------------------------
-- 3. One contact id per member, at the index level (also guards the webhook's
--    strict actor match against ambiguous mappings).
-- ------------------------------------------------------------------------------
CREATE UNIQUE INDEX IF NOT EXISTS member_erpnext_contact_id_key
    ON public.member ((metadata->>'erpnext_contact_id'))
    WHERE metadata ? 'erpnext_contact_id';

-- ------------------------------------------------------------------------------
-- 4. The RPC.
-- ------------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.sync_member_crm_metadata(
    p_member_id  UUID,
    p_party_id   TEXT,
    p_contact_id TEXT
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
    v_member       public.member%ROWTYPE;
    v_cur_contact  TEXT;
    v_cur_party    TEXT;
BEGIN
    -- Frappe document names: 1–140 printable chars, no surrounding whitespace.
    IF p_member_id IS NULL
       OR p_party_id IS NULL OR p_contact_id IS NULL
       OR p_party_id !~ '^[[:print:]]{1,140}$' OR p_contact_id !~ '^[[:print:]]{1,140}$'
       OR p_party_id <> btrim(p_party_id) OR p_contact_id <> btrim(p_contact_id) THEN
        RAISE EXCEPTION 'CRM ids must be non-empty Frappe names (1–140 printable characters)'
            USING ERRCODE = 'invalid_parameter_value';
    END IF;

    PERFORM pg_advisory_xact_lock(hashtextextended('crm-provision:' || p_member_id::text, 0));

    SELECT * INTO v_member FROM public.member WHERE id = p_member_id FOR UPDATE;
    IF NOT FOUND THEN
        RAISE EXCEPTION 'Member not found' USING ERRCODE = 'no_data_found';
    END IF;
    IF v_member.status <> 'active' THEN
        RAISE EXCEPTION 'CRM provisioning requires an active member'
            USING ERRCODE = 'invalid_parameter_value';
    END IF;

    v_cur_contact := NULLIF(btrim(v_member.metadata->>'erpnext_contact_id'), '');
    v_cur_party   := NULLIF(btrim(v_member.metadata->>'erpnext_party_id'), '');

    -- Write-once: same link → no-op; different link → refuse.
    IF v_cur_contact IS NOT NULL OR v_cur_party IS NOT NULL THEN
        IF v_cur_contact IS NOT DISTINCT FROM p_contact_id
           AND v_cur_party IS NOT DISTINCT FROM p_party_id THEN
            RETURN jsonb_build_object('status', 'unchanged', 'member_id', p_member_id,
                                      'party_id', p_party_id, 'contact_id', p_contact_id);
        END IF;
        RAISE EXCEPTION 'This member is already linked to a different CRM record'
            USING ERRCODE = 'restrict_violation';
    END IF;

    IF EXISTS (SELECT 1 FROM public.member
               WHERE metadata->>'erpnext_contact_id' = p_contact_id AND id <> p_member_id) THEN
        RAISE EXCEPTION 'This CRM contact is already linked to another member'
            USING ERRCODE = 'unique_violation';
    END IF;

    UPDATE public.member
    SET metadata = metadata || jsonb_build_object(
            'erpnext_party_id',   p_party_id,
            'erpnext_party_type', 'Lead',
            'erpnext_contact_id', p_contact_id,
            'crm_provisioned_at', to_char(timezone('utc'::text, now()), 'YYYY-MM-DD"T"HH24:MI:SS"Z"'))
    WHERE id = p_member_id;

    INSERT INTO public.identity_signal (member_id, signal, source, signal_metadata)
    VALUES (p_member_id, 'erpnext_contact_mapped', 'gateway',
            jsonb_build_object('contact_id', p_contact_id, 'party_id', p_party_id))
    ON CONFLICT (member_id, signal) DO NOTHING;

    RETURN jsonb_build_object('status', 'linked', 'member_id', p_member_id,
                              'party_id', p_party_id, 'contact_id', p_contact_id);
END;
$$;

REVOKE ALL ON FUNCTION public.sync_member_crm_metadata(UUID, TEXT, TEXT)
    FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.sync_member_crm_metadata(UUID, TEXT, TEXT) TO crm_worker;
