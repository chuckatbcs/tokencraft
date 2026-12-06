ALTER TABLE gateway_provider_credentials
    ADD COLUMN allowed_models text[],
    ADD CONSTRAINT gateway_provider_credentials_allowed_models_check CHECK (
        allowed_models IS NULL OR (
            NOT inherits_organization AND cardinality(allowed_models) BETWEEN 1 AND 64
            AND array_ndims(allowed_models) = 1
            AND array_position(allowed_models, NULL::text) IS NULL
        )
    );
