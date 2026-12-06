CREATE TABLE gateway_evaluation_suite_versions (
    account_id text NOT NULL,
    project_id text NOT NULL,
    client_key text NOT NULL CHECK (client_key = '' OR client_key ~ '^[A-Za-z0-9][A-Za-z0-9_.:-]{0,63}$'),
    slug text NOT NULL CHECK (length(slug) <= 48 AND slug ~ '^[a-z0-9]+(-[a-z0-9]+)*$'),
    revision bigint NOT NULL CHECK (revision BETWEEN 1 AND 9007199254740991),
    case_count smallint NOT NULL CHECK (case_count BETWEEN 1 AND 8),
    sealed_cases bytea NOT NULL CHECK (octet_length(sealed_cases) BETWEEN 29 AND 65664),
    created_at timestamptz NOT NULL DEFAULT now(),
    created_by text NOT NULL,
    PRIMARY KEY (account_id, project_id, client_key, slug, revision),
    FOREIGN KEY (account_id, project_id) REFERENCES gateway_projects (account_id, id)
);

CREATE INDEX gateway_evaluation_suite_slugs_idx
    ON gateway_evaluation_suite_versions (account_id, project_id, client_key, slug) WHERE revision = 1;

INSERT INTO public.gateway_schema_compatibility (migration_version, oldest_gateway_schema)
VALUES (191, 190);
