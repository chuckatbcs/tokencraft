ALTER TABLE public.gateway_webhook_subscriptions
    ADD COLUMN format text NOT NULL DEFAULT 'event' CHECK (format IN ('event', 'otlp')),
    ADD CHECK (format = 'event' OR workflow_app_id IS NULL);

CREATE UNIQUE INDEX gateway_webhook_active_trace_destination
    ON public.gateway_webhook_subscriptions (account_id, project_id, destination_id, client_ref) NULLS NOT DISTINCT
    WHERE format = 'otlp' AND revoked_at IS NULL;

ALTER TABLE public.gateway_webhook_deliveries
    ADD COLUMN format text NOT NULL DEFAULT 'event' CHECK (format IN ('event', 'otlp')),
    ADD CHECK (format = 'event' OR (request_id IS NOT NULL AND subscription_id IS NOT NULL)),
    DROP CONSTRAINT gateway_webhook_deliveries_request_id_key;

CREATE UNIQUE INDEX gateway_webhook_one_event_per_request
    ON public.gateway_webhook_deliveries (request_id) WHERE format = 'event';
CREATE UNIQUE INDEX gateway_webhook_one_delivery_per_sink
    ON public.gateway_webhook_deliveries (request_id, subscription_id);

ALTER TABLE public.gateway_webhook_attempts
    DROP CONSTRAINT gateway_webhook_attempts_outcome_check,
    ADD CHECK (outcome IN ('delivered', 'http_error', 'network_error', 'lease_expired',
                          'destination_unavailable', 'trace_preparation_error')) NOT VALID;

CREATE OR REPLACE FUNCTION public.set_gateway_webhook_delivery_project() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog AS $$
BEGIN
    IF NEW.format = 'otlp' THEN
        SELECT r.project_id INTO STRICT NEW.project_id
        FROM public.gateway_requests r
        JOIN public.gateway_webhook_subscriptions s
          ON s.id = NEW.subscription_id AND s.account_id = r.account_id AND s.project_id = r.project_id
         AND s.format = 'otlp' AND (s.client_ref IS NULL OR s.client_ref = r.client_ref)
        WHERE r.id = NEW.request_id;
    ELSIF NEW.request_id IS NOT NULL THEN
        SELECT project_id, webhook_subscription_id INTO STRICT NEW.project_id, NEW.subscription_id
        FROM public.gateway_requests WHERE id = NEW.request_id;
    ELSE
        SELECT project_id, webhook_subscription_id INTO STRICT NEW.project_id, NEW.subscription_id
        FROM public.workflow_runs WHERE id = NEW.workflow_run_id;
    END IF;
    RETURN NEW;
END;
$$;

CREATE FUNCTION public.enqueue_gateway_trace_broadcast() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog AS $$
DECLARE
    terminal_time timestamptz := coalesce(NEW.succeeded_at, NEW.canceled_at, NEW.failed_at);
    terminal_type text := CASE
        WHEN NEW.succeeded_at IS NOT NULL THEN 'request.succeeded'
        WHEN NEW.canceled_at IS NOT NULL THEN 'request.canceled'
        ELSE 'request.failed'
    END;
BEGIN
    -- Preserve the request's sort prefix and derive the remaining Crockford digits from its sink.
    -- The worker stores a redacted, immutable payload before the first network attempt.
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
    ON CONFLICT (request_id, subscription_id) DO NOTHING;
    RETURN NULL;
END;
$$;

CREATE TRIGGER gateway_request_terminal_trace_broadcast
    AFTER UPDATE OF succeeded_at, canceled_at, failed_at ON public.gateway_requests
    FOR EACH ROW WHEN (
        OLD.succeeded_at IS NULL AND OLD.canceled_at IS NULL AND OLD.failed_at IS NULL
        AND (NEW.succeeded_at IS NOT NULL OR NEW.canceled_at IS NOT NULL OR NEW.failed_at IS NOT NULL)
    ) EXECUTE FUNCTION public.enqueue_gateway_trace_broadcast();

-- Apply the migration and update all API/worker processes with event-only configuration
-- before adding trace destinations or activating trace subscriptions for the first time.
INSERT INTO public.gateway_schema_compatibility (migration_version, oldest_gateway_schema) VALUES (152, 151);
