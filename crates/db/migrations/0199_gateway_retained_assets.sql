ALTER TABLE public.gateway_assets ADD COLUMN retained_at timestamptz;

INSERT INTO public.gateway_schema_compatibility (migration_version, oldest_gateway_schema)
VALUES (199, 199);
