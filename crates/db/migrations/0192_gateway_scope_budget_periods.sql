ALTER TABLE public.gateway_budget_alerts
    DROP CONSTRAINT gateway_budget_alerts_subject_check,
    ADD CONSTRAINT gateway_budget_alerts_subject_check CHECK (
        (scope = 'organization' AND project_id IS NULL AND subject_ref IS NULL)
        OR (scope = 'project' AND project_id IS NOT NULL AND subject_ref IS NULL)
        OR (scope IN ('client', 'principal') AND project_id IS NOT NULL AND subject_ref IS NOT NULL)
    ) NOT VALID;

-- Gateways before this revision do not enforce organization and project budgets outside the month.
INSERT INTO public.gateway_schema_compatibility (migration_version, oldest_gateway_schema) VALUES (192, 192);
