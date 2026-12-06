CREATE TABLE public.workflow_run_review_requests (
    run_id text NOT NULL REFERENCES public.workflow_runs(id) ON DELETE CASCADE,
    node_id text NOT NULL CHECK (node_id ~ '^[a-z][a-z0-9_]{0,47}$'),
    run_revision bigint NOT NULL CHECK (run_revision > 0),
    requested_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    PRIMARY KEY (run_id, node_id)
);

CREATE TABLE public.workflow_run_review_decisions (
    run_id text NOT NULL,
    node_id text NOT NULL,
    run_revision bigint NOT NULL CHECK (run_revision > 0),
    approved boolean NOT NULL,
    decided_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    reviewed_by text NOT NULL,
    PRIMARY KEY (run_id, node_id),
    FOREIGN KEY (run_id, node_id) REFERENCES public.workflow_run_review_requests(run_id, node_id) ON DELETE CASCADE
);

INSERT INTO public.gateway_schema_compatibility (migration_version, oldest_gateway_schema)
VALUES (202, 202);
