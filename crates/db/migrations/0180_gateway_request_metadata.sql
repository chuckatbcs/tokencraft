CREATE TABLE public.gateway_request_metadata (
    request_id text PRIMARY KEY REFERENCES public.gateway_requests (id) ON DELETE CASCADE,
    payload bytea NOT NULL CHECK (octet_length(payload) BETWEEN 1 AND 16448),
    expires_at timestamptz NOT NULL DEFAULT (statement_timestamp() + interval '1 hour')
);

CREATE INDEX gateway_request_metadata_expiry_idx
    ON public.gateway_request_metadata (expires_at, request_id);

CREATE FUNCTION public.gateway_redact_request_metadata() RETURNS trigger
LANGUAGE plpgsql SET search_path TO pg_catalog AS $$
BEGIN
    DELETE FROM public.gateway_request_metadata WHERE request_id = NEW.id;
    RETURN NULL;
END;
$$;

CREATE TRIGGER gateway_request_metadata_redaction
    AFTER UPDATE OF content_removed_at ON public.gateway_requests
    FOR EACH ROW WHEN (OLD.content_removed_at IS NULL AND NEW.content_removed_at IS NOT NULL)
    EXECUTE FUNCTION public.gateway_redact_request_metadata();

-- Older gateways may continue admitting requests without metadata.
INSERT INTO public.gateway_schema_compatibility (migration_version, oldest_gateway_schema)
VALUES (180, 179);
