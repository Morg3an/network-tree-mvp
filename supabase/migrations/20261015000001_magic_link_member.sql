-- ==============================================================================
-- Migration: magic-link members (plan gap: OTP-created users had no member row)
--
-- Problem: the /auth Magic Link tab uses signInWithOtp with create_user=true,
-- so GoTrue creates auth.users rows on demand. But rows created that way never
-- went through redeem_invitation, so they had NO public.member row at all —
-- they couldn't sign in usefully, and admins had nothing to activate.
-- Password-path joiners are covered by the redeem RPC; this closes the other
-- path: a trigger that, on FIRST email confirmation of a GoTrue user without
-- a member row, creates a 'pending' member so admins can activate it.
--
-- Security notes:
--   * Fires on auth.users (Supabase-owned schema) as the postgres role; kept
--     minimal: one INSERT per passwordless first confirmation.
--   * Discriminator: GoTrue-managed signups (OTP/magic-link/password signUp)
--     carry `email_verified` in raw_user_meta_data; seed fixtures and
--     redeem_invitation never set that key, so this trigger no-ops for them
--     and never races the explicit member-row inserts downstream
--     (member_role FK etc.).
--   * Only fires when a member row is ABSENT — invitation redemption inserts
--     its own member row in the same transaction as email_confirmed_at, and
--     then the existing-row check makes this trigger a no-op for that path.
--   * status_history append is skipped: membership.activation_pending has no
--     enum value in status_history and member metadata notes provenance
--     instead (no schema churn to existing CHECKs).
-- ==============================================================================

CREATE OR REPLACE FUNCTION public.create_member_on_email_confirmation()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
    v_email TEXT;
BEGIN
    -- Only on the transition to "email confirmed" (first confirmation only),
    -- and only for GoTrue-managed signups: GoTrue writes `email_verified`
    -- into raw_user_meta_data on confirmation. Seed fixtures and
    -- redeem_invitation rows never set that key, so their explicit member
    -- inserts stay authoritative and the trigger never races them.
    IF NEW.email IS NULL OR NEW.email_confirmed_at IS NULL THEN
        RETURN NEW;
    END IF;
    IF TG_OP = 'UPDATE' AND OLD.email_confirmed_at IS NOT NULL THEN
        RETURN NEW; -- already confirmed before; not a first confirmation
    END IF;
    IF NOT COALESCE(NEW.raw_user_meta_data ? 'email_verified', false) THEN
        RETURN NEW; -- not a GoTrue-confirmed signup (seed / redeem path)
    END IF;

    v_email := lower(btrim(NEW.email));

    -- GoTrue tokens/test fixtures may carry emails that are not real members;
    -- require a plausible address at minimum.
    IF v_email !~* '^[^@\s]+@[^@\s]+\.[^@\s]+$' THEN
        RETURN NEW;
    END IF;

    -- Idempotent: any existing member row for this auth id wins (the
    -- invitation-redeem path inserts its own row with richer metadata).
    INSERT INTO public.member (auth_id, standing_score, status, metadata)
    VALUES (
        NEW.id,
        0,
        'pending',
        jsonb_build_object(
            'email', v_email,
            'full_name', COALESCE(NEW.raw_user_meta_data->>'full_name', split_part(v_email, '@', 1)),
            'joined_via', 'magic_link'
        )
    )
    ON CONFLICT (auth_id) DO NOTHING;

    RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_member_on_email_confirmation ON auth.users;
CREATE TRIGGER trg_member_on_email_confirmation
    AFTER INSERT OR UPDATE OF email_confirmed_at ON auth.users
    FOR EACH ROW
    EXECUTE FUNCTION public.create_member_on_email_confirmation();
