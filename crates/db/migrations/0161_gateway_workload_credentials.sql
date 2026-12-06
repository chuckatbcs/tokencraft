ALTER TABLE gateway_project_keys ADD COLUMN workload_binding text;

CREATE INDEX gateway_project_keys_workload_expiry_idx
    ON gateway_project_keys (account_id, project_id, principal_id, expires_at)
    WHERE workload_binding IS NOT NULL;

-- Existing gateways can authenticate the short-lived project keys through their ordinary key path.
INSERT INTO public.gateway_schema_compatibility (migration_version, oldest_gateway_schema)
VALUES (161, 159);
