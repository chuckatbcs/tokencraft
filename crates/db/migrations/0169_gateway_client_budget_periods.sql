ALTER TABLE public.gateway_client_budgets
    ADD COLUMN daily_limit_usd_nanos bigint,
    ADD COLUMN weekly_limit_usd_nanos bigint,
    ADD COLUMN lifetime_limit_usd_nanos bigint,
    ADD CONSTRAINT gateway_client_daily_limit_range
        CHECK (daily_limit_usd_nanos BETWEEN 0 AND 1000000000000000) NOT VALID,
    ADD CONSTRAINT gateway_client_weekly_limit_range
        CHECK (weekly_limit_usd_nanos BETWEEN 0 AND 1000000000000000) NOT VALID,
    ADD CONSTRAINT gateway_client_lifetime_limit_range
        CHECK (lifetime_limit_usd_nanos BETWEEN 0 AND 1000000000000000) NOT VALID;

ALTER TABLE public.gateway_budget_alerts
    DROP CONSTRAINT gateway_budget_alerts_check,
    ADD CONSTRAINT gateway_budget_alerts_subject_check CHECK (
        (scope = 'organization' AND project_id IS NULL AND subject_ref IS NULL AND period = 'monthly')
        OR (scope = 'project' AND project_id IS NOT NULL AND subject_ref IS NULL AND period = 'monthly')
        OR (scope IN ('client', 'principal') AND project_id IS NOT NULL AND subject_ref IS NOT NULL)
    ) NOT VALID;

-- Older gateways ignore nonmonthly client caps.
INSERT INTO public.gateway_schema_compatibility (migration_version, oldest_gateway_schema) VALUES (169, 169);
