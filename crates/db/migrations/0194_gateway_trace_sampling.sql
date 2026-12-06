ALTER TABLE public.gateway_webhook_subscriptions
    ADD COLUMN sampling_basis_points integer NOT NULL DEFAULT 10000
    CHECK (sampling_basis_points BETWEEN 0 AND 10000 AND (format = 'otlp' OR sampling_basis_points = 10000));

CREATE OR REPLACE FUNCTION public.enqueue_gateway_trace_broadcast() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog AS $$
DECLARE
    terminal_time timestamptz := coalesce(NEW.succeeded_at, NEW.canceled_at, NEW.failed_at);
    terminal_type text := CASE
        WHEN NEW.succeeded_at IS NOT NULL THEN 'request.succeeded'
        WHEN NEW.canceled_at IS NOT NULL THEN 'request.canceled'
        ELSE 'request.failed'
    END;
BEGIN
    -- Select before writing the outbox so every terminal writer applies the same decision.
    INSERT INTO public.gateway_webhook_deliveries (id, request_id, subscription_id, format, event_type, occurred_at, payload)
    SELECT 'whd_' || substr(NEW.id, 5, 10) || suffix.value, NEW.id, s.id, 'otlp', terminal_type, terminal_time, ''
    FROM public.gateway_webhook_subscriptions s
    CROSS JOIN LATERAL (
        SELECT ('x' || substr(encode(sha256(convert_to(NEW.id || ':' || s.id, 'UTF8')), 'hex'), 1, 20))::bit(80) AS bits
    ) digest
    CROSS JOIN LATERAL (
        SELECT string_agg(substr('0123456789abcdefghjkmnpqrstvwxyz',
                   1 + substring(digest.bits from offset_bit for 5)::integer, 1), '' ORDER BY offset_bit) AS value
        FROM generate_series(1, 76, 5) AS indexes(offset_bit)
    ) suffix
    WHERE s.account_id = NEW.account_id AND s.project_id = NEW.project_id
      AND s.format = 'otlp' AND s.revoked_at IS NULL
      AND (s.client_ref IS NULL OR s.client_ref = NEW.client_ref)
      AND CASE s.sampling_basis_points
          WHEN 0 THEN false
          WHEN 10000 THEN true
          ELSE ('x' || substr(encode(sha256(convert_to(jsonb_build_array(
              'tokencraft-otlp-sampling-v1', s.id, NEW.account_id, NEW.project_id, NEW.client_ref,
              CASE WHEN NEW.chat_session_group_id IS NOT NULL THEN 'chat'
                   WHEN NEW.caller_trace_id IS NOT NULL THEN 'trace'
                   ELSE 'receipt' END,
              coalesce(NEW.chat_session_group_id, NEW.caller_trace_id, NEW.id)
          )::text, 'UTF8')), 'hex'), 1, 15))::bit(60)::bigint % 10000 < s.sampling_basis_points
      END
    ON CONFLICT (request_id, subscription_id) DO NOTHING;
    RETURN NULL;
END;
$$;

-- Older creation APIs cannot compare sampling when replaying a creation receipt.
-- The terminal trigger applies sampling even to an older in-flight terminal write.
INSERT INTO public.gateway_schema_compatibility (migration_version, oldest_gateway_schema)
VALUES (194, 194);
