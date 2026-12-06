ALTER TABLE gateway_service_principals
    ADD COLUMN budget_revision integer NOT NULL DEFAULT 0 CHECK (budget_revision >= 0),
    ADD COLUMN monthly_budget_limit_usd_nanos bigint
        CHECK (monthly_budget_limit_usd_nanos BETWEEN 0 AND 1000000000000000);

CREATE INDEX gateway_requests_principal_month_idx
    ON gateway_requests (account_id, project_id, actor_id, created_at)
    WHERE left(actor_id, 4) = 'svc_';

-- Older admission binaries do not enforce principal budgets.
INSERT INTO public.gateway_schema_compatibility (migration_version, oldest_gateway_schema)
VALUES (155, 155);
