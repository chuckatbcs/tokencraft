CREATE TABLE public.storage_craft_asset_imports (
    session_id text PRIMARY KEY REFERENCES public.sessions(id) ON DELETE CASCADE,
    state_digest bytea NOT NULL CHECK (octet_length(state_digest) = 32),
    account_id text NOT NULL REFERENCES public.accounts(id) ON DELETE CASCADE,
    project_id text NOT NULL REFERENCES public.gateway_projects(id) ON DELETE CASCADE,
    client_ref text CHECK (char_length(client_ref) BETWEEN 1 AND 64),
    sealed_verifier bytea NOT NULL CHECK (octet_length(sealed_verifier) = 71),
    expires_at timestamptz NOT NULL
);

CREATE INDEX storage_craft_asset_imports_expiry ON public.storage_craft_asset_imports (expires_at);

INSERT INTO public.gateway_schema_compatibility (migration_version, oldest_gateway_schema)
VALUES (204, 203);
