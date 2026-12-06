ALTER TABLE public.gateway_webhook_deliveries
    ADD COLUMN is_test boolean NOT NULL DEFAULT false,
    ADD COLUMN test_receipt_digest bytea,
    ADD COLUMN test_signing_version integer,
    DROP CONSTRAINT gateway_webhook_deliveries_subject_check,
    DROP CONSTRAINT gateway_webhook_deliveries_format_check,
    DROP CONSTRAINT gateway_webhook_deliveries_event_type_check,
    ADD CONSTRAINT gateway_webhook_deliveries_subject_check CHECK (
        CASE WHEN is_test THEN num_nonnulls(request_id, workflow_run_id, budget_alert_id) = 0
            ELSE num_nonnulls(request_id, workflow_run_id, budget_alert_id) = 1 END
    ) NOT VALID,
    ADD CONSTRAINT gateway_webhook_deliveries_format_check CHECK (
        CASE WHEN is_test THEN subscription_id IS NOT NULL AND format IN ('event', 'otlp', 'budget')
            ELSE (format = 'event' AND budget_alert_id IS NULL)
                OR (format = 'otlp' AND request_id IS NOT NULL AND subscription_id IS NOT NULL)
                OR (format = 'budget' AND budget_alert_id IS NOT NULL AND subscription_id IS NOT NULL)
        END
    ) NOT VALID,
    ADD CONSTRAINT gateway_webhook_deliveries_event_type_check CHECK (
        CASE WHEN is_test THEN event_type = 'webhook.test'
            ELSE (request_id IS NOT NULL AND event_type IN ('request.succeeded', 'request.canceled', 'request.failed'))
                OR (workflow_run_id IS NOT NULL AND event_type IN (
                    'workflow.run.succeeded', 'workflow.run.failed', 'workflow.run.canceled', 'workflow.run.expired'
                ))
                OR (budget_alert_id IS NOT NULL AND event_type = 'budget.threshold_reached')
        END
    ) NOT VALID,
    ADD CONSTRAINT gateway_webhook_deliveries_test_evidence_check CHECK (
        CASE WHEN is_test THEN test_receipt_digest IS NOT NULL AND octet_length(test_receipt_digest) = 32
            AND test_signing_version IS NOT NULL AND test_signing_version > 0 AND payload <> ''
            ELSE test_receipt_digest IS NULL AND test_signing_version IS NULL END
    ) NOT VALID;

CREATE UNIQUE INDEX gateway_webhook_test_receipt
    ON public.gateway_webhook_deliveries (subscription_id, test_receipt_digest) WHERE is_test;
CREATE INDEX gateway_webhook_recent_tests
    ON public.gateway_webhook_deliveries (project_id, occurred_at DESC) WHERE is_test;

ALTER TABLE public.gateway_webhook_attempts
    ADD COLUMN signing_version integer CHECK (signing_version > 0),
    ADD COLUMN signed_with_previous boolean,
    DROP CONSTRAINT gateway_webhook_attempts_outcome_check,
    ADD CONSTRAINT gateway_webhook_attempts_outcome_check CHECK (outcome IN (
        'delivered', 'http_error', 'network_error', 'timeout', 'lease_expired',
        'destination_unavailable', 'trace_preparation_error'
    )) NOT VALID;

CREATE OR REPLACE FUNCTION public.set_gateway_webhook_delivery_project() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog AS $$
BEGIN
    IF NEW.is_test THEN
        SELECT s.project_id INTO STRICT NEW.project_id
        FROM public.gateway_webhook_subscriptions s
        WHERE s.id = NEW.subscription_id AND s.format = NEW.format;
    ELSIF NEW.format = 'otlp' THEN
        SELECT r.project_id INTO STRICT NEW.project_id
        FROM public.gateway_requests r
        JOIN public.gateway_webhook_subscriptions s
          ON s.id = NEW.subscription_id AND s.account_id = r.account_id AND s.project_id = r.project_id
         AND s.format = 'otlp' AND (s.client_ref IS NULL OR s.client_ref = r.client_ref)
        WHERE r.id = NEW.request_id;
    ELSIF NEW.format = 'budget' THEN
        SELECT a.project_id INTO STRICT NEW.project_id
        FROM public.gateway_budget_alerts a
        JOIN public.gateway_webhook_subscriptions s
          ON s.id = NEW.subscription_id AND s.account_id = a.account_id AND s.project_id = a.project_id
         AND s.format = 'budget' AND (s.client_ref IS NULL OR (a.scope = 'client' AND s.client_ref = a.subject_ref))
        WHERE a.id = NEW.budget_alert_id;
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

-- An old worker can select a due synthetic row and fail its final subject join.
INSERT INTO public.gateway_schema_compatibility (migration_version, oldest_gateway_schema) VALUES (175, 175);
