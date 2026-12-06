CREATE TABLE public.gateway_evaluation_batch_bindings (
    batch_id text COLLATE "C" PRIMARY KEY REFERENCES public.gateway_inference_batches (id) ON DELETE CASCADE,
    account_id text NOT NULL,
    project_id text NOT NULL,
    client_key text NOT NULL,
    slug text NOT NULL,
    revision bigint NOT NULL,
    FOREIGN KEY (account_id, project_id, client_key, slug, revision)
        REFERENCES public.gateway_evaluation_suite_versions (account_id, project_id, client_key, slug, revision)
        ON DELETE CASCADE
);

INSERT INTO public.gateway_schema_compatibility (migration_version, oldest_gateway_schema)
VALUES (193, 192);
