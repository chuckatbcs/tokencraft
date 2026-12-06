ALTER TABLE public.gateway_management_keys ADD COLUMN last_used_at timestamptz;

INSERT INTO public.gateway_schema_compatibility (migration_version, oldest_gateway_schema)
VALUES (196, 195);
