-- A running older gateway must reject a routed revision instead of ignoring its rules.
ALTER TABLE gateway_chat_preset_versions
    DROP CONSTRAINT gateway_chat_preset_versions_model_check,
    ADD COLUMN routed_model text,
    ADD COLUMN fallback_models text[] NOT NULL DEFAULT '{}' CHECK (
        cardinality(fallback_models) <= 3
        AND array_position(fallback_models, NULL) IS NULL
        AND NOT (COALESCE(routed_model, model) = ANY(fallback_models))
    ),
    ADD COLUMN provider_routing jsonb CHECK (
        jsonb_typeof(provider_routing) = 'object'
        AND provider_routing - ARRAY['only', 'ignore', 'order', 'sort'] = '{}'::jsonb
    ),
    ADD CONSTRAINT gateway_chat_preset_version_model_check CHECK (
        (routed_model IS NULL AND model ~ '^[A-Za-z0-9][A-Za-z0-9_.:-]{0,63}$'
            AND cardinality(fallback_models) = 0 AND provider_routing IS NULL)
        OR (routed_model IS NOT NULL AND model = '' AND routed_model ~ '^[A-Za-z0-9][A-Za-z0-9_.:-]{0,63}$'
            AND (cardinality(fallback_models) > 0 OR provider_routing IS NOT NULL))
    );

INSERT INTO public.gateway_schema_compatibility (migration_version, oldest_gateway_schema)
VALUES (173, 172);
