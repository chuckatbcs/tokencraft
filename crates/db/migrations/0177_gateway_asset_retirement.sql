ALTER TABLE public.gateway_assets ADD COLUMN retired_at timestamptz;

CREATE INDEX gateway_assets_inventory_idx
    ON public.gateway_assets (account_id, project_id, client_ref, id COLLATE "C" DESC);

-- Older admission processes neither reject retired uploads nor take the final asset locks.
INSERT INTO public.gateway_schema_compatibility (migration_version, oldest_gateway_schema) VALUES (177, 177);
