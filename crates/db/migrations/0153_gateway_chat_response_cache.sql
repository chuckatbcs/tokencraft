CREATE TABLE gateway_chat_response_cache (
    account_id text NOT NULL,
    project_id text NOT NULL,
    credential_id text NOT NULL,
    bucket smallint NOT NULL CHECK (bucket BETWEEN 0 AND 255),
    actor_id text NOT NULL,
    client_ref text,
    app_ref text,
    fingerprint text NOT NULL CHECK (fingerprint ~ '^[0-9a-f]{64}$'),
    nonce text NOT NULL,
    admission_digest text NOT NULL CHECK (admission_digest ~ '^[0-9a-f]{64}$'),
    catalog_revision text NOT NULL,
    organization_revision integer NOT NULL,
    project_revision integer NOT NULL,
    expires_at timestamptz NOT NULL,
    PRIMARY KEY (account_id, project_id, credential_id, bucket),
    FOREIGN KEY (account_id, project_id) REFERENCES gateway_projects (account_id, id)
);

CREATE INDEX gateway_chat_response_cache_expiry_idx ON gateway_chat_response_cache (expires_at);

INSERT INTO public.gateway_schema_compatibility (migration_version, oldest_gateway_schema)
VALUES (153, 151);
