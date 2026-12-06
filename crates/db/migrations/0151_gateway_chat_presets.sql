CREATE TABLE gateway_chat_preset_versions (
    account_id text NOT NULL,
    project_id text NOT NULL,
    slug text NOT NULL CHECK (length(slug) <= 48 AND slug ~ '^[a-z0-9]+(-[a-z0-9]+)*$'),
    revision bigint NOT NULL CHECK (revision > 0),
    model text NOT NULL CHECK (model ~ '^[A-Za-z0-9][A-Za-z0-9_.:-]{0,63}$'),
    system_message text CHECK (octet_length(system_message) BETWEEN 1 AND 4096),
    temperature double precision CHECK (temperature BETWEEN 0 AND 2),
    top_p double precision CHECK (top_p BETWEEN 0 AND 1),
    created_at timestamptz NOT NULL DEFAULT now(),
    created_by text NOT NULL,
    PRIMARY KEY (account_id, project_id, slug, revision),
    FOREIGN KEY (account_id, project_id) REFERENCES gateway_projects (account_id, id)
);

CREATE INDEX gateway_chat_preset_slugs_idx
    ON gateway_chat_preset_versions (account_id, project_id, slug) WHERE revision = 1;

INSERT INTO public.gateway_schema_compatibility (migration_version, oldest_gateway_schema)
VALUES (151, 150);
