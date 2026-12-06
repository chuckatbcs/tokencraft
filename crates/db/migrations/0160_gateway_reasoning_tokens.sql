ALTER TABLE gateway_usage_observations
    ADD COLUMN reasoning_tokens integer,
    ADD CONSTRAINT gateway_usage_observations_reasoning_tokens_check CHECK (
        reasoning_tokens IS NULL
        OR (output_tokens IS NOT NULL AND reasoning_tokens BETWEEN 0 AND output_tokens)
    ) NOT VALID;

-- Earlier chat workers do not read or forward purposefully selected reasoning effort.
INSERT INTO public.gateway_schema_compatibility (migration_version, oldest_gateway_schema)
VALUES (160, 160);
