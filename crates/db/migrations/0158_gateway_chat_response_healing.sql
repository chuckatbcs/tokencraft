ALTER TABLE gateway_provider_runs
    ADD COLUMN response_healing text,
    ADD CONSTRAINT gateway_provider_runs_response_healing_check CHECK (
        response_healing IN ('unchanged', 'repaired', 'skipped', 'unrepairable')
    ) NOT VALID;

INSERT INTO public.gateway_schema_compatibility (migration_version, oldest_gateway_schema)
VALUES (158, 157);
