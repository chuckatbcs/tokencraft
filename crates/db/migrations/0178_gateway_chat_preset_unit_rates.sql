ALTER TABLE public.gateway_chat_preset_versions
    DROP CONSTRAINT gateway_chat_preset_versions_provider_routing_check,
    ADD CONSTRAINT gateway_chat_preset_versions_provider_routing_check CHECK (
        jsonb_typeof(provider_routing) = 'object'
        AND provider_routing - ARRAY['only', 'ignore', 'order', 'sort', 'quantizations', 'max_price'] = '{}'::jsonb
    );

-- Existing workers reject the strict rate-constrained dispatch envelope.
-- Older gateways still see the empty model sentinel for every routed revision.
INSERT INTO public.gateway_schema_compatibility (migration_version, oldest_gateway_schema) VALUES (178, 177);
