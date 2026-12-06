ALTER TABLE gateway_provider_runs
    ADD COLUMN chat_session_digest text;

CREATE TABLE gateway_chat_session_routes (
    account_id text NOT NULL,
    project_id text NOT NULL,
    client_ref text,
    credential_id text NOT NULL,
    session_digest text NOT NULL CHECK (session_digest ~ '^[0-9a-f]{64}$'),
    offer_id text NOT NULL,
    provider text NOT NULL,
    binding_digest text NOT NULL,
    upstream_model text NOT NULL,
    succeeded_at timestamptz NOT NULL,
    expires_at timestamptz NOT NULL,
    PRIMARY KEY (account_id, project_id, session_digest),
    FOREIGN KEY (account_id, project_id) REFERENCES gateway_projects (account_id, id)
);

CREATE INDEX gateway_chat_session_routes_expiry_idx ON gateway_chat_session_routes (expires_at);

INSERT INTO public.gateway_schema_compatibility (migration_version, oldest_gateway_schema)
VALUES (157, 156);
