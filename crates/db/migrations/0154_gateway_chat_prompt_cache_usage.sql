ALTER TABLE gateway_usage_observations
    ADD COLUMN cached_input_tokens integer,
    ADD COLUMN cache_write_input_tokens integer,
    ADD CONSTRAINT gateway_usage_observations_prompt_cache_check CHECK (
        (cached_input_tokens IS NULL AND cache_write_input_tokens IS NULL)
        OR (
            input_tokens IS NOT NULL
            AND coalesce(cached_input_tokens, 0) >= 0
            AND coalesce(cache_write_input_tokens, 0) >= 0
            AND coalesce(cached_input_tokens, 0)::bigint + coalesce(cache_write_input_tokens, 0) <= input_tokens
        )
    ) NOT VALID;
