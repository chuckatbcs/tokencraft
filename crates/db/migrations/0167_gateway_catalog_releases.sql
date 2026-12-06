CREATE TABLE public.gateway_catalog_releases (
    channel text NOT NULL CHECK (channel ~ '^[A-Za-z0-9][A-Za-z0-9_.:-]{0,63}$'),
    sequence integer NOT NULL CHECK (sequence > 0),
    previous_sequence integer CHECK (previous_sequence < sequence),
    observed_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    snapshot jsonb NOT NULL CHECK (jsonb_typeof(snapshot) = 'object'),
    changes jsonb CHECK (changes IS NULL OR (jsonb_typeof(changes) = 'object' AND previous_sequence IS NOT NULL)),
    PRIMARY KEY (channel, sequence),
    FOREIGN KEY (channel, previous_sequence) REFERENCES public.gateway_catalog_releases (channel, sequence)
);

CREATE INDEX gateway_catalog_releases_changes_idx
    ON public.gateway_catalog_releases (channel, sequence DESC) WHERE changes IS NOT NULL;

-- The catalog release observer is independent of routing and publication remains optional.
INSERT INTO public.gateway_schema_compatibility (migration_version, oldest_gateway_schema) VALUES (167, 166);
