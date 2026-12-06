ALTER TABLE public.gateway_usage_observations
    ADD COLUMN input_image_tokens integer,
    ADD COLUMN input_text_tokens integer,
    ADD CONSTRAINT gateway_usage_observations_image_input_tokens_check CHECK (
        (input_image_tokens IS NULL AND input_text_tokens IS NULL)
        OR (source = 'connector_result'
            AND input_tokens IS NOT NULL AND output_tokens IS NOT NULL
            AND input_tokens >= 0 AND output_tokens >= 0
            AND (input_image_tokens IS NULL OR input_image_tokens BETWEEN 0 AND input_tokens)
            AND (input_text_tokens IS NULL OR input_text_tokens BETWEEN 0 AND input_tokens)
            AND (input_image_tokens IS NULL OR input_text_tokens IS NULL
                OR input_image_tokens::bigint + input_text_tokens::bigint = input_tokens))
    ) NOT VALID;

INSERT INTO public.gateway_schema_compatibility (migration_version, oldest_gateway_schema)
VALUES (182, 181);
