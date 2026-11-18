-- =============================================================================
-- Phase 4b (gateway): the co-referrer reward split (deal-specific attribution
-- override, AGENTS.md §12), with the owner-approved defaults D1 (2026-11-11):
--
--   * the level-1 pool (70 % by default) is split evenly across the listed
--     members, each part rounded DOWN to 4 dp, the remainder going to the first
--     member listed;
--   * an inactive (or unknown) or self-listed member holds the whole event for
--     review: nothing is minted and the final signature is refused (22023);
--   * a listed member without a backer leaves their part of the level-2 pool
--     (30 % by default) unpaid;
--   * a backer shared by several listed members gets ONE combined level-2 share.
--
-- The level-2 pool is cut into one part per listed member exactly like the
-- level-1 pool (floor to 4 dp, remainder to the first listed); each part goes to
-- that member's backer (backing.backed_id = listed member).
--
-- Not covered by D1 and therefore failed closed (owner to decide): when the
-- event's actor is the backer of a listed member, the actor would be paid on
-- their own deal — the event is held (22023) like a self-listed one.
--
-- 1. reward_share uniqueness: UNIQUE (value_event_id, level) and
--    UNIQUE (value_event_id, recipient_id) could hold only the standard chain
--    (one share per level). Replaced by UNIQUE (value_event_id, level,
--    recipient_id): N level-1 shares, one combined level-2 share per backer, and a
--    listed member who also backs another listed member gets one of each.
-- 2. reward_override_ids(jsonb): parses metadata.l1_attribution_override into a
--    de-duplicated uuid[] (first occurrence wins), NULL when absent/empty; any
--    malformed element → 22023 (fail closed, never "skip the bad id").
-- 3. create_reward_shares_for_event (owner-only, as before): reads the event
--    FOR UPDATE, still refuses unconfirmed events (23001), returns 0 when the
--    event already has shares, standard chain unchanged except that the level-2
--    amount is capped at (event amount − level-1 amount) so rounding can never
--    mint more than the event; override events are split per D1 above, after
--    the listed members are read FOR SHARE (a concurrent suspension waits).
-- 4. validate_reward_share_rules (BEFORE INSERT trigger): override-aware.
--    Override events: a level-1 recipient must be listed; a level-2 recipient
--    must back a listed member; level 2 needs a level-1 share first. Standard
--    events: unchanged chain rules. All events: a share never goes to the event's
--    actor, never exceeds the event, and all shares of an event together never
--    exceed it (conservation).
--
-- Verification after a hosted push (must return no rows):
--   SELECT ve.id, ve.amount, sum(rs.amount) AS minted
--     FROM public.value_event ve JOIN public.reward_share rs ON rs.value_event_id = ve.id
--    GROUP BY ve.id, ve.amount HAVING sum(rs.amount) > ve.amount;
--
-- Idempotent: constraint guarded by a DO block, DROP CONSTRAINT IF EXISTS,
-- CREATE OR REPLACE FUNCTION.
-- =============================================================================

-- ------------------------------------------------------------------------------
-- 1. Uniqueness: one share per (event, level, recipient)
-- ------------------------------------------------------------------------------
DO $$
BEGIN
    IF NOT EXISTS (
        SELECT 1 FROM pg_constraint
         WHERE conrelid = 'public.reward_share'::regclass
           AND conname = 'reward_share_unique_event_level_recipient'
    ) THEN
        ALTER TABLE public.reward_share
            ADD CONSTRAINT reward_share_unique_event_level_recipient
            UNIQUE (value_event_id, level, recipient_id);
    END IF;
END $$;

ALTER TABLE public.reward_share DROP CONSTRAINT IF EXISTS reward_share_unique_event_level;
ALTER TABLE public.reward_share DROP CONSTRAINT IF EXISTS reward_share_unique_event_recipient;

-- ------------------------------------------------------------------------------
-- 2. Override list parser (shared by the mint function and the trigger)
-- ------------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.reward_override_ids(p_metadata JSONB)
RETURNS UUID[]
LANGUAGE plpgsql
IMMUTABLE
SET search_path = public, pg_temp
AS $$
DECLARE
    v_list JSONB := p_metadata->'l1_attribution_override';
    v_ids  UUID[];
BEGIN
    IF v_list IS NULL OR jsonb_typeof(v_list) = 'null' THEN
        RETURN NULL;
    END IF;

    IF jsonb_typeof(v_list) <> 'array' THEN
        RAISE EXCEPTION 'This event''s co-referrer list is malformed. It is held for review.'
            USING ERRCODE = 'invalid_parameter_value';
    END IF;

    IF EXISTS (
        SELECT 1 FROM jsonb_array_elements(v_list) e(v)
         WHERE jsonb_typeof(e.v) <> 'string'
            OR NOT (e.v #>> '{}') ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
    ) THEN
        RAISE EXCEPTION 'This event''s co-referrer list is malformed. It is held for review.'
            USING ERRCODE = 'invalid_parameter_value';
    END IF;

    SELECT array_agg(s.id ORDER BY s.first_pos)
      INTO v_ids
      FROM (
        SELECT (e.v #>> '{}')::uuid AS id, min(e.ord) AS first_pos
          FROM jsonb_array_elements(v_list) WITH ORDINALITY e(v, ord)
         GROUP BY 1
      ) s;

    RETURN v_ids;  -- NULL for an empty array
END;
$$;

REVOKE ALL ON FUNCTION public.reward_override_ids(JSONB) FROM PUBLIC, anon, authenticated, service_role;

-- ------------------------------------------------------------------------------
-- 3. Share minting with the override split
-- ------------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.create_reward_shares_for_event(p_event_id UUID)
RETURNS INTEGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
    v_actor_id     UUID;
    v_event_amount NUMERIC(18,4);
    v_status       TEXT;
    v_metadata     JSONB;
    v_override     UUID[];
    v_n            INTEGER;
    v_backer_l1    UUID;
    v_backer_l2    UUID;
    v_pct_l1       NUMERIC(6,4);
    v_pct_l2       NUMERIC(6,4);
    v_pool_l1      NUMERIC(18,4);
    v_pool_l2      NUMERIC(18,4);
    v_part_l1      NUMERIC(18,4);
    v_part_l2      NUMERIC(18,4);
    v_first_l1     NUMERIC(18,4);
    v_first_l2     NUMERIC(18,4);
    v_amount       NUMERIC(18,4);
    v_found        INTEGER;
    v_inserted     INTEGER := 0;
    v_rows         INTEGER;
    v_backer       RECORD;
BEGIN
    SELECT actor_id, amount, status, metadata
      INTO v_actor_id, v_event_amount, v_status, v_metadata
      FROM public.value_event
     WHERE id = p_event_id
       FOR UPDATE;

    IF NOT FOUND THEN
        RAISE EXCEPTION 'create_reward_shares_for_event: value event % not found', p_event_id
            USING ERRCODE = 'no_data_found';
    END IF;

    -- Shares exist only for fully signed-off events (§9.4).
    IF v_status IS DISTINCT FROM 'confirmed' THEN
        RAISE EXCEPTION 'create_reward_shares_for_event: value event % is not confirmed', p_event_id
            USING ERRCODE = 'restrict_violation';
    END IF;

    -- Minted once per event, whatever the mode.
    IF EXISTS (SELECT 1 FROM public.reward_share WHERE value_event_id = p_event_id) THEN
        RETURN 0;
    END IF;

    -- Active configured percentages (fall back to the plan's 70/30)
    SELECT (value->>'level_1')::numeric, (value->>'level_2')::numeric
      INTO v_pct_l1, v_pct_l2
      FROM public.rule_config
     WHERE key = 'reward_percentages' AND is_active
     LIMIT 1;

    IF v_pct_l1 IS NULL OR v_pct_l2 IS NULL THEN
        v_pct_l1 := 0.70;
        v_pct_l2 := 0.30;
    END IF;

    v_pool_l1 := round(v_event_amount * v_pct_l1, 4);
    -- Never mint more than the event: two half-up roundings could exceed it by 0.0001.
    v_pool_l2 := least(round(v_event_amount * v_pct_l2, 4), v_event_amount - v_pool_l1);

    v_override := public.reward_override_ids(v_metadata);   -- 22023 when malformed

    -- --------------------------------------------------------------------------
    -- Standard chain: L1 = actor's backer, L2 = that backer's backer.
    -- --------------------------------------------------------------------------
    IF v_override IS NULL THEN
        SELECT backer_id INTO v_backer_l1 FROM public.backing
         WHERE backed_id = v_actor_id LIMIT 1;

        IF v_backer_l1 IS NOT NULL THEN
            SELECT backer_id INTO v_backer_l2 FROM public.backing
             WHERE backed_id = v_backer_l1 LIMIT 1;
        END IF;

        IF v_backer_l1 IS NOT NULL AND v_pool_l1 > 0 THEN
            INSERT INTO public.reward_share (value_event_id, recipient_id, level, amount, status)
            VALUES (p_event_id, v_backer_l1, 1, v_pool_l1, 'payable')
            ON CONFLICT (value_event_id, level, recipient_id) DO NOTHING;
            GET DIAGNOSTICS v_rows = ROW_COUNT;
            v_inserted := v_inserted + v_rows;
        END IF;

        IF v_backer_l2 IS NOT NULL AND v_pool_l2 > 0 THEN
            INSERT INTO public.reward_share (value_event_id, recipient_id, level, amount, status)
            VALUES (p_event_id, v_backer_l2, 2, v_pool_l2, 'payable')
            ON CONFLICT (value_event_id, level, recipient_id) DO NOTHING;
            GET DIAGNOSTICS v_rows = ROW_COUNT;
            v_inserted := v_inserted + v_rows;
        END IF;

        RETURN v_inserted;
    END IF;

    -- --------------------------------------------------------------------------
    -- Override split (D1). Holds first: nothing is minted for a held event and
    -- the caller's transaction (the final signature) rolls back.
    -- --------------------------------------------------------------------------
    v_n := cardinality(v_override);

    IF v_actor_id = ANY (v_override) THEN
        RAISE EXCEPTION 'This event lists its own submitter as a co-referrer. It is held for review.'
            USING ERRCODE = 'invalid_parameter_value';
    END IF;

    -- Lock the listed members so a concurrent suspension waits for this decision.
    SELECT count(*) INTO v_found
      FROM (SELECT 1 FROM public.member m
             WHERE m.id = ANY (v_override) AND m.status = 'active'
               FOR SHARE) s;

    IF v_found <> v_n THEN
        RAISE EXCEPTION 'This event names a co-referrer who is not an active member. It is held for review.'
            USING ERRCODE = 'invalid_parameter_value';
    END IF;

    IF EXISTS (SELECT 1 FROM public.backing b
                WHERE b.backed_id = ANY (v_override) AND b.backer_id = v_actor_id) THEN
        RAISE EXCEPTION 'This event''s submitter backs a listed co-referrer and would share in their own deal. It is held for review.'
            USING ERRCODE = 'invalid_parameter_value';
    END IF;

    v_part_l1  := trunc(v_pool_l1 / v_n, 4);
    v_first_l1 := v_pool_l1 - v_part_l1 * (v_n - 1);
    v_part_l2  := trunc(v_pool_l2 / v_n, 4);
    v_first_l2 := v_pool_l2 - v_part_l2 * (v_n - 1);

    -- Level 1: one share per listed member, in list order.
    FOR i IN 1 .. v_n LOOP
        v_amount := CASE WHEN i = 1 THEN v_first_l1 ELSE v_part_l1 END;
        IF v_amount > 0 THEN
            INSERT INTO public.reward_share (value_event_id, recipient_id, level, amount, status)
            VALUES (p_event_id, v_override[i], 1, v_amount, 'payable')
            ON CONFLICT (value_event_id, level, recipient_id) DO NOTHING;
            GET DIAGNOSTICS v_rows = ROW_COUNT;
            v_inserted := v_inserted + v_rows;
        END IF;
    END LOOP;

    -- Level 2: each listed member's part to their backer; one combined share per
    -- backer; a member without a backer leaves their part unpaid.
    FOR v_backer IN
        SELECT b.backer_id,
               sum(CASE WHEN o.ord = 1 THEN v_first_l2 ELSE v_part_l2 END)::numeric(18,4) AS amount
          FROM unnest(v_override) WITH ORDINALITY o(id, ord)
          JOIN public.backing b ON b.backed_id = o.id
         GROUP BY b.backer_id
         ORDER BY min(o.ord)
    LOOP
        IF v_backer.amount > 0 THEN
            INSERT INTO public.reward_share (value_event_id, recipient_id, level, amount, status)
            VALUES (p_event_id, v_backer.backer_id, 2, v_backer.amount, 'payable')
            ON CONFLICT (value_event_id, level, recipient_id) DO NOTHING;
            GET DIAGNOSTICS v_rows = ROW_COUNT;
            v_inserted := v_inserted + v_rows;
        END IF;
    END LOOP;

    RETURN v_inserted;
END;
$$;

REVOKE ALL ON FUNCTION public.create_reward_shares_for_event(UUID) FROM PUBLIC, anon, authenticated, service_role;

-- ------------------------------------------------------------------------------
-- 4. Override-aware share validation
-- ------------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.validate_reward_share_rules()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
    v_actor_id           UUID;
    v_event_amount       NUMERIC(18, 4);
    v_metadata           JSONB;
    v_override           UUID[];
    v_backer_level_1     UUID;
    v_backer_level_2     UUID;
    v_existing_l1_amount NUMERIC(18, 4);
    v_existing_l2_amount NUMERIC(18, 4);
    v_minted             NUMERIC(18, 4);
BEGIN
    SELECT actor_id, amount, metadata
      INTO v_actor_id, v_event_amount, v_metadata
      FROM public.value_event
     WHERE id = NEW.value_event_id;

    IF NOT FOUND THEN
        RAISE EXCEPTION 'Rule 1 Violation: reward_share must reference a valid value_event.'
            USING ERRCODE = 'foreign_key_violation';
    END IF;

    IF NEW.recipient_id = v_actor_id THEN
        RAISE EXCEPTION 'Rule 2 Violation: the actor (%) of a value event can never receive a share of it.', v_actor_id
            USING ERRCODE = 'check_violation';
    END IF;

    v_override := public.reward_override_ids(v_metadata);

    IF v_override IS NOT NULL THEN
        -- Deal-specific attribution (§12): recipients come from the frozen list.
        IF NEW.level = 1 THEN
            IF NOT (NEW.recipient_id = ANY (v_override)) THEN
                RAISE EXCEPTION 'Rule 2 Violation: Level 1 recipient (%) is not a listed co-referrer of value event %.',
                    NEW.recipient_id, NEW.value_event_id
                    USING ERRCODE = 'check_violation';
            END IF;
        ELSIF NEW.level = 2 THEN
            IF NOT EXISTS (SELECT 1 FROM public.backing b
                            WHERE b.backer_id = NEW.recipient_id
                              AND b.backed_id = ANY (v_override)) THEN
                RAISE EXCEPTION 'Rule 2 Violation: Level 2 recipient (%) does not back a listed co-referrer of value event %.',
                    NEW.recipient_id, NEW.value_event_id
                    USING ERRCODE = 'check_violation';
            END IF;

            IF NOT EXISTS (SELECT 1 FROM public.reward_share
                            WHERE value_event_id = NEW.value_event_id AND level = 1) THEN
                RAISE EXCEPTION 'Rule 2 Violation: Level 1 share must be recorded before or alongside Level 2 share.'
                    USING ERRCODE = 'check_violation';
            END IF;
        END IF;
    ELSE
        -- Standard chain (unchanged rules).
        SELECT backer_id INTO v_backer_level_1
          FROM public.backing
         WHERE backed_id = v_actor_id;

        IF v_backer_level_1 IS NOT NULL THEN
            SELECT backer_id INTO v_backer_level_2
              FROM public.backing
             WHERE backed_id = v_backer_level_1;
        END IF;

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
    END IF;

    -- Ledger conservation: no single share, and no set of shares, exceeds the event.
    IF NEW.amount > v_event_amount THEN
        RAISE EXCEPTION 'Financial Integrity Violation: Reward share amount (%) cannot exceed value_event amount (%).',
            NEW.amount, v_event_amount
            USING ERRCODE = 'check_violation';
    END IF;

    SELECT coalesce(sum(amount), 0) INTO v_minted
      FROM public.reward_share
     WHERE value_event_id = NEW.value_event_id;

    IF v_minted + NEW.amount > v_event_amount THEN
        RAISE EXCEPTION 'Financial Integrity Violation: shares of value event % would total % and exceed its amount (%).',
            NEW.value_event_id, v_minted + NEW.amount, v_event_amount
            USING ERRCODE = 'check_violation';
    END IF;

    RETURN NEW;
END;
$$;

REVOKE ALL ON FUNCTION public.validate_reward_share_rules() FROM PUBLIC, anon, authenticated, service_role;

NOTIFY pgrst, 'reload schema';
