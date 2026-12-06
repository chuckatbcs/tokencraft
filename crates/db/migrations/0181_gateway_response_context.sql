CREATE TABLE public.gateway_response_context (
    request_id text PRIMARY KEY REFERENCES public.gateway_requests(id) ON DELETE CASCADE,
    parent_request_id text REFERENCES public.gateway_requests(id) ON DELETE CASCADE,
    input_payload bytea NOT NULL CHECK (octet_length(input_payload) BETWEEN 1 AND 6048),
    expires_at timestamptz NOT NULL DEFAULT (statement_timestamp() + interval '1 hour'),
    CHECK (parent_request_id IS DISTINCT FROM request_id)
);

CREATE INDEX gateway_response_context_expiry_idx
    ON public.gateway_response_context (expires_at, request_id);
CREATE INDEX gateway_response_context_parent_idx
    ON public.gateway_response_context (parent_request_id) WHERE parent_request_id IS NOT NULL;

CREATE FUNCTION public.gateway_redact_response_context() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, public AS $$
BEGIN
    DELETE FROM public.gateway_response_context WHERE request_id = NEW.id;
    RETURN NULL;
END
$$;

CREATE TRIGGER gateway_response_context_redaction
    AFTER UPDATE OF content_removed_at ON public.gateway_requests FOR EACH ROW
    WHEN (OLD.content_removed_at IS NULL AND NEW.content_removed_at IS NOT NULL)
    EXECUTE FUNCTION public.gateway_redact_response_context();

-- Existing workers continue to handle their original, stateless payloads.
-- Enable continuations only after every dispatch worker knows the new format.
INSERT INTO public.gateway_schema_compatibility (migration_version, oldest_gateway_schema)
VALUES (181, 180);
