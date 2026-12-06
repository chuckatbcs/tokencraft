ALTER TABLE public.accounts
    ADD COLUMN gateway_key_lifetime_days integer CHECK (gateway_key_lifetime_days BETWEEN 1 AND 365),
    ADD COLUMN gateway_key_lifetime_revision integer NOT NULL DEFAULT 0 CHECK (gateway_key_lifetime_revision >= 0);

CREATE FUNCTION public.gateway_key_lifetime_permits(
    maximum_days integer, issued_at timestamptz, expires_at timestamptz
)
RETURNS boolean
LANGUAGE sql
IMMUTABLE
PARALLEL SAFE
SET search_path = pg_catalog
AS $$
    SELECT maximum_days IS NULL
        OR (expires_at IS NOT NULL AND expires_at - issued_at <= maximum_days * interval '24 hours')
$$;

-- All paths minting account, project, and management credentials share this boundary.
-- Lock the issuing account so a concurrent policy change precedes or follows the mint.
CREATE FUNCTION public.gateway_limit_new_key_lifetime()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog
AS $$
DECLARE
    maximum_days integer;
BEGIN
    SELECT gateway_key_lifetime_days INTO maximum_days
    FROM public.accounts WHERE id = NEW.account_id FOR SHARE;
    IF maximum_days IS NOT NULL THEN
        NEW.expires_at := least(NEW.expires_at, NEW.created_at + maximum_days * interval '24 hours');
    END IF;
    RETURN NEW;
END;
$$;

CREATE TRIGGER gateway_account_key_lifetime
BEFORE INSERT ON public.api_keys
FOR EACH ROW EXECUTE FUNCTION public.gateway_limit_new_key_lifetime();

CREATE TRIGGER gateway_project_key_lifetime
BEFORE INSERT ON public.gateway_project_keys
FOR EACH ROW EXECUTE FUNCTION public.gateway_limit_new_key_lifetime();

CREATE TRIGGER gateway_management_key_lifetime
BEFORE INSERT ON public.gateway_management_keys
FOR EACH ROW EXECUTE FUNCTION public.gateway_limit_new_key_lifetime();

-- Older gateway binaries do not enforce maximum lifetime when authenticating existing keys.
INSERT INTO public.gateway_schema_compatibility (migration_version, oldest_gateway_schema)
VALUES (198, 198);
