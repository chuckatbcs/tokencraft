-- Older provider runs stay unobserved. Apply the checks to future writes without a backfill.
ALTER TABLE public.gateway_provider_runs
    ADD COLUMN tool_quality_cohort text,
    ADD COLUMN tool_quality_outcome text,
    ADD CONSTRAINT gateway_provider_runs_tool_quality CHECK (
        (tool_quality_cohort IS NULL OR tool_quality_cohort ~ '^[0-9a-f]{64}$')
        AND (tool_quality_outcome IS NULL OR (
            tool_quality_cohort IS NOT NULL
            AND tool_quality_outcome IN ('valid', 'malformed_arguments', 'unknown_tool', 'contract_violation')
        ))
    ) NOT VALID;

INSERT INTO public.gateway_schema_compatibility (migration_version, oldest_gateway_schema) VALUES (170, 169);
