CREATE TABLE public.gateway_classifier_versions (
    account_id text NOT NULL,
    project_id text NOT NULL,
    slug text COLLATE "C" NOT NULL CHECK (slug ~ '^[a-z][a-z0-9_-]{0,39}$'),
    revision integer NOT NULL CHECK (revision > 0),
    enabled boolean NOT NULL,
    model text NOT NULL CHECK (length(model) BETWEEN 1 AND 64),
    max_cost_usd_nanos bigint NOT NULL CHECK (max_cost_usd_nanos BETWEEN 0 AND 1000000000000),
    taxonomy jsonb NOT NULL CHECK (jsonb_typeof(taxonomy) = 'object'),
    created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    PRIMARY KEY (account_id, project_id, slug, revision),
    FOREIGN KEY (account_id, project_id) REFERENCES public.gateway_projects (account_id, id)
);

CREATE TABLE public.gateway_classifications (
    account_id text NOT NULL,
    project_id text NOT NULL,
    parent_id text NOT NULL REFERENCES public.gateway_requests (id),
    request_id text COLLATE "C" PRIMARY KEY REFERENCES public.gateway_requests (id),
    slug text COLLATE "C" NOT NULL,
    revision integer NOT NULL,
    approving_user_id text NOT NULL,
    approving_session_id text NOT NULL,
    approving_session_version integer NOT NULL,
    created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    UNIQUE (account_id, project_id, parent_id, slug, revision),
    FOREIGN KEY (account_id, project_id, slug, revision)
        REFERENCES public.gateway_classifier_versions (account_id, project_id, slug, revision),
    CHECK (parent_id <> request_id)
);

CREATE INDEX gateway_classifications_recent_idx
    ON public.gateway_classifications (account_id, project_id, request_id DESC);

CREATE INDEX gateway_classifications_taxonomy_idx
    ON public.gateway_classifications (account_id, project_id, slug, revision, request_id DESC);

CREATE TABLE public.gateway_classification_labels (
    request_id text COLLATE "C" PRIMARY KEY REFERENCES public.gateway_classifications (request_id),
    labels jsonb NOT NULL CHECK (jsonb_typeof(labels) = 'object'),
    expires_at timestamptz NOT NULL
);

CREATE INDEX gateway_classification_labels_expiry ON public.gateway_classification_labels (expires_at, request_id);

-- Older workers fail closed when they cannot decode the reference-only payload.
INSERT INTO public.gateway_schema_compatibility (migration_version, oldest_gateway_schema) VALUES (164, 163);
