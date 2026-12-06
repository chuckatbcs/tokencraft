ALTER TABLE public.accounts
    ADD COLUMN gateway_key_network_revision integer NOT NULL DEFAULT 0 CHECK (gateway_key_network_revision >= 0),
    ADD COLUMN gateway_key_networks cidr[] NOT NULL DEFAULT '{}'
        CHECK (cardinality(gateway_key_networks) <= 32 AND array_position(gateway_key_networks, NULL) IS NULL);

-- Older gateway binaries do not enforce network policies on existing credentials.
INSERT INTO public.gateway_schema_compatibility (migration_version, oldest_gateway_schema)
VALUES (203, 203);
