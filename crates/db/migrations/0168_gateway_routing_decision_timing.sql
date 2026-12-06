-- Older rows receive a valid NULL pair without a backfill or table validation scan.
ALTER TABLE public.gateway_requests
    ADD COLUMN routing_decision_us bigint,
    ADD COLUMN routing_decision_source text,
    ADD CONSTRAINT gateway_requests_routing_decision_timing CHECK (
        (routing_decision_us IS NULL AND routing_decision_source IS NULL)
        OR (routing_decision_us IS NOT NULL AND routing_decision_source IS NOT NULL
            AND routing_decision_us BETWEEN 0 AND 120000000
            AND routing_decision_source = 'gateway_admission_monotonic')
    ) NOT VALID;

INSERT INTO public.gateway_schema_compatibility (migration_version, oldest_gateway_schema) VALUES (168, 167);
