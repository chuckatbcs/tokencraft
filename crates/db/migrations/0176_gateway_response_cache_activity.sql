CREATE TABLE public.gateway_response_cache_activity (
    account_id text COLLATE "C" NOT NULL,
    project_id text COLLATE "C" NOT NULL,
    day date NOT NULL,
    credential_id text COLLATE "C" NOT NULL CHECK (length(credential_id) <= 64),
    actor_id text COLLATE "C" NOT NULL CHECK (length(actor_id) <= 64),
    client_ref text COLLATE "C" NOT NULL CHECK (length(client_ref) <= 64),
    app_ref text COLLATE "C" NOT NULL CHECK (length(app_ref) <= 64),
    provider text COLLATE "C" NOT NULL CHECK (length(provider) <= 64),
    model text COLLATE "C" NOT NULL CHECK (length(model) <= 256),
    shard smallint NOT NULL CHECK (shard BETWEEN 0 AND 7),
    hits bigint NOT NULL CHECK (hits >= 0),
    coalesced bigint NOT NULL CHECK (coalesced >= 0),
    PRIMARY KEY (account_id, project_id, day, credential_id, client_ref, app_ref, provider, model, shard),
    FOREIGN KEY (account_id, project_id) REFERENCES public.gateway_projects (account_id, id)
);

CREATE INDEX gateway_response_cache_activity_expiry ON public.gateway_response_cache_activity (day);
CREATE INDEX gateway_response_cache_activity_credential ON public.gateway_response_cache_activity
    (account_id, project_id, credential_id, day);

-- Older gateways continue to serve cache responses. Only upgraded API replicas record them.
INSERT INTO public.gateway_schema_compatibility (migration_version, oldest_gateway_schema) VALUES (176, 175);
