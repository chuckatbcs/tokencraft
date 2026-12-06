-- Earlier workers only enforce project content rules.
INSERT INTO public.gateway_schema_compatibility (migration_version, oldest_gateway_schema)
VALUES (195, 195);
