CREATE TABLE public.gateway_catalog_watches (
    account_id text NOT NULL,
    project_id text NOT NULL,
    user_id text NOT NULL REFERENCES public.users (id) ON DELETE CASCADE,
    channel text NOT NULL CHECK (channel ~ '^[A-Za-z0-9][A-Za-z0-9_.:-]{0,63}$'),
    revision integer NOT NULL DEFAULT 1 CHECK (revision > 0),
    added_models boolean NOT NULL,
    alias_promotions boolean NOT NULL,
    read_through integer,
    updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    PRIMARY KEY (account_id, project_id, user_id, channel),
    FOREIGN KEY (account_id, project_id) REFERENCES public.gateway_projects (account_id, id) ON DELETE CASCADE,
    FOREIGN KEY (channel, read_through) REFERENCES public.gateway_catalog_releases (channel, sequence)
);

INSERT INTO public.gateway_schema_compatibility (migration_version, oldest_gateway_schema)
VALUES (197, 196);
