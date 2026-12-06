CREATE TABLE public.gateway_management_keys (
    id text COLLATE "C" PRIMARY KEY CHECK (id ~ '^mkey_[0-9a-hjkmnp-tv-z]{26}$'),
    account_id text NOT NULL,
    project_id text NOT NULL,
    name text NOT NULL CHECK (length(name) BETWEEN 1 AND 80),
    access text NOT NULL CHECK (access IN ('read_only', 'read_write')),
    client_ref text CHECK (client_ref ~ '^[A-Za-z0-9][A-Za-z0-9_.:-]{0,63}$'),
    allowed_scopes text[] NOT NULL CHECK (
        array_position(allowed_scopes, NULL) IS NULL
        AND allowed_scopes <@ ARRAY['requests:submit', 'requests:read', 'requests:cancel', 'usage:read']::text[]
        AND ((access = 'read_only' AND cardinality(allowed_scopes) = 0)
             OR (access = 'read_write' AND cardinality(allowed_scopes) BETWEEN 1 AND 4))
    ),
    key_prefix text NOT NULL CHECK (key_prefix ~ '^tc_mgmt_[0-9a-f]{8}$'),
    key_hash text NOT NULL UNIQUE CHECK (key_hash ~ '^[0-9a-f]{64}$'),
    created_by_user_id text NOT NULL,
    idempotency_digest text NOT NULL CHECK (idempotency_digest ~ '^[0-9a-f]{64}$'),
    intent_digest text NOT NULL CHECK (intent_digest ~ '^[0-9a-f]{64}$'),
    created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    expires_at timestamptz NOT NULL,
    revoked_at timestamptz,
    FOREIGN KEY (account_id, project_id) REFERENCES public.gateway_projects (account_id, id),
    UNIQUE (account_id, project_id, id),
    UNIQUE (account_id, project_id, created_by_user_id, idempotency_digest),
    CHECK (expires_at > created_at AND expires_at <= created_at + interval '365 days')
);

CREATE INDEX gateway_management_keys_recent_idx
    ON public.gateway_management_keys (account_id, project_id, id DESC);

CREATE TABLE public.gateway_management_key_receipts (
    account_id text NOT NULL,
    project_id text NOT NULL,
    management_key_id text COLLATE "C" NOT NULL,
    idempotency_digest text NOT NULL CHECK (idempotency_digest ~ '^[0-9a-f]{64}$'),
    intent_digest text NOT NULL CHECK (intent_digest ~ '^[0-9a-f]{64}$'),
    issued_key_id text NOT NULL REFERENCES public.gateway_project_keys (id),
    created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    PRIMARY KEY (management_key_id, idempotency_digest),
    FOREIGN KEY (account_id, project_id, management_key_id)
        REFERENCES public.gateway_management_keys (account_id, project_id, id)
);

-- The dedicated bearer format is rejected by older gateways and never grants ordinary API access.
INSERT INTO public.gateway_schema_compatibility (migration_version, oldest_gateway_schema) VALUES (166, 165);
