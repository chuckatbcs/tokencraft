CREATE TABLE public.gateway_inference_apps (
    principal_id text COLLATE "C" PRIMARY KEY,
    account_id text NOT NULL,
    project_id text NOT NULL,
    redirect_uri text NOT NULL CHECK (length(redirect_uri) BETWEEN 12 AND 1024),
    key_ttl_hours smallint NOT NULL CHECK (key_ttl_hours BETWEEN 1 AND 720),
    created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    FOREIGN KEY (account_id, project_id, principal_id)
        REFERENCES public.gateway_service_principals (account_id, project_id, id),
    UNIQUE (account_id, project_id, principal_id)
);

CREATE INDEX gateway_inference_apps_project_idx
    ON public.gateway_inference_apps (account_id, project_id, principal_id);

CREATE TABLE public.gateway_inference_authorizations (
    ticket_hash text PRIMARY KEY CHECK (ticket_hash ~ '^[0-9a-f]{64}$'),
    account_id text NOT NULL,
    project_id text NOT NULL,
    principal_id text COLLATE "C" NOT NULL,
    user_id text NOT NULL,
    session_id text NOT NULL,
    session_version integer NOT NULL,
    challenge text NOT NULL CHECK (challenge ~ '^[A-Za-z0-9_-]{43}$'),
    code_hash text UNIQUE CHECK (code_hash ~ '^[0-9a-f]{64}$'),
    decided_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    expires_at timestamptz NOT NULL DEFAULT (clock_timestamp() + interval '5 minutes'),
    consumed_at timestamptz,
    FOREIGN KEY (account_id, project_id, principal_id)
        REFERENCES public.gateway_inference_apps (account_id, project_id, principal_id),
    CHECK (consumed_at IS NULL OR code_hash IS NOT NULL)
);

CREATE INDEX gateway_inference_authorizations_app_idx
    ON public.gateway_inference_authorizations (principal_id, decided_at);

-- Earlier gateways can continue to serve ordinary project keys during rollout.
INSERT INTO public.gateway_schema_compatibility (migration_version, oldest_gateway_schema) VALUES (171, 169);
