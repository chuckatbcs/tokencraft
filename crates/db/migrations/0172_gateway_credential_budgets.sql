ALTER TABLE public.gateway_project_keys
    ADD COLUMN budget_revision integer NOT NULL DEFAULT 0,
    ADD COLUMN budget_limit_usd_nanos bigint,
    ADD COLUMN budget_period text NOT NULL DEFAULT 'monthly',
    ADD CONSTRAINT gateway_project_keys_budget_range CHECK (
        budget_revision >= 0
        AND budget_limit_usd_nanos BETWEEN 0 AND 1000000000000000
        AND budget_period IN ('daily', 'weekly', 'monthly', 'lifetime')
    ) NOT VALID;

ALTER TABLE public.api_keys
    ADD COLUMN budget_revision integer NOT NULL DEFAULT 0,
    ADD COLUMN budget_limit_usd_nanos bigint,
    ADD COLUMN budget_period text NOT NULL DEFAULT 'monthly',
    ADD CONSTRAINT api_keys_budget_range CHECK (
        budget_revision >= 0
        AND budget_limit_usd_nanos BETWEEN 0 AND 1000000000000000
        AND budget_period IN ('daily', 'weekly', 'monthly', 'lifetime')
    ) NOT VALID;

-- Earlier gateways would admit without applying a configured exact-credential cap.
INSERT INTO public.gateway_schema_compatibility (migration_version, oldest_gateway_schema) VALUES (172, 172);
