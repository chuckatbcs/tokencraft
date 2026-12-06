CREATE TABLE public.gateway_dispatch_offer_holds (
    account_id text NOT NULL REFERENCES public.gateway_dispatch_controls (account_id) ON DELETE CASCADE,
    project_id text,
    offer_id text NOT NULL CHECK (offer_id ~ '^[A-Za-z0-9][A-Za-z0-9_.:-]{0,63}$'),
    resume_at timestamptz NOT NULL,
    UNIQUE NULLS NOT DISTINCT (account_id, offer_id, project_id),
    FOREIGN KEY (account_id, project_id) REFERENCES public.gateway_projects (account_id, id) ON DELETE CASCADE
);

-- Enable offer holds after upgrading every API and dispatch worker.
INSERT INTO public.gateway_schema_compatibility (migration_version, oldest_gateway_schema)
VALUES (185, 184);
