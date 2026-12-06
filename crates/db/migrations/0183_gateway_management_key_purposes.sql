ALTER TABLE public.gateway_management_keys
    ADD COLUMN purpose text NOT NULL DEFAULT 'inference_credentials',
    DROP CONSTRAINT gateway_management_keys_check,
    ADD CONSTRAINT gateway_management_keys_purpose_scope_check CHECK (
        (purpose = 'inference_credentials'
         AND array_position(allowed_scopes, NULL) IS NULL
         AND allowed_scopes <@ ARRAY['requests:submit', 'requests:read', 'requests:cancel', 'usage:read']::text[]
         AND ((access = 'read_only' AND cardinality(allowed_scopes) = 0)
              OR (access = 'read_write' AND cardinality(allowed_scopes) BETWEEN 1 AND 4)))
        OR (purpose = 'chat_presets' AND client_ref IS NULL AND cardinality(allowed_scopes) = 0)
    );

-- Older replicas can continue handling inference-management keys. Preset
-- credentials use a separate hash domain and are invisible to those replicas.
INSERT INTO public.gateway_schema_compatibility (migration_version, oldest_gateway_schema)
VALUES (183, 182);
