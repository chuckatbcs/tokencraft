CREATE TABLE gateway_saved_usage_reports (
    account_id text NOT NULL,
    project_id text NOT NULL,
    id text COLLATE "C" NOT NULL CHECK (id ~ '^report_[0-9a-f]{32}$'),
    owner_user_id text NOT NULL REFERENCES users (id) ON DELETE CASCADE,
    client_ref text COLLATE "C",
    visibility text NOT NULL CHECK (visibility IN ('private', 'project')),
    label text NOT NULL,
    spec jsonb,
    revision integer NOT NULL CHECK (revision > 0),
    updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    retired_at timestamptz,
    PRIMARY KEY (account_id, project_id, id),
    FOREIGN KEY (account_id, project_id) REFERENCES gateway_projects (account_id, id) ON DELETE CASCADE,
    CHECK (visibility <> 'project' OR client_ref IS NULL),
    CHECK (
        (retired_at IS NULL AND octet_length(label) BETWEEN 1 AND 80
         AND spec IS NOT NULL AND jsonb_typeof(spec) = 'object' AND octet_length(spec::text) <= 4096)
        OR (retired_at IS NOT NULL AND label = '' AND spec IS NULL)
    )
);

CREATE INDEX gateway_saved_usage_reports_scope_idx
    ON gateway_saved_usage_reports (account_id, project_id, client_ref, id)
    WHERE retired_at IS NULL;

INSERT INTO public.gateway_schema_compatibility (migration_version, oldest_gateway_schema) VALUES (165, 163);
