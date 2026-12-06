ALTER TABLE gateway_service_principals
    ADD COLUMN budget_period text NOT NULL DEFAULT 'monthly',
    ADD CONSTRAINT gateway_service_principals_budget_period_check CHECK (
        budget_period IN ('daily', 'weekly', 'monthly', 'lifetime')
    ) NOT VALID;

-- Earlier gateways enforce this amount as a monthly cap regardless of the selected period.
INSERT INTO public.gateway_schema_compatibility (migration_version, oldest_gateway_schema)
VALUES (159, 159);
