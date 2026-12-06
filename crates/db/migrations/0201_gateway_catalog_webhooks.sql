ALTER TABLE public.gateway_webhook_subscriptions
    ADD COLUMN catalog_channel text,
    ADD COLUMN catalog_cursor integer,
    DROP CONSTRAINT gateway_webhook_subscriptions_format_check,
    ADD CONSTRAINT gateway_webhook_subscriptions_format_check
        CHECK (format IN ('event', 'otlp', 'budget', 'catalog')) NOT VALID,
    ADD CONSTRAINT gateway_webhook_subscription_catalog_scope CHECK (
        CASE WHEN format = 'catalog' THEN
            catalog_channel IS NOT NULL AND catalog_cursor IS NOT NULL
            AND client_ref IS NULL AND workflow_app_id IS NULL
        ELSE catalog_channel IS NULL AND catalog_cursor IS NULL END
    ) NOT VALID,
    ADD FOREIGN KEY (catalog_channel, catalog_cursor)
        REFERENCES public.gateway_catalog_releases (channel, sequence) NOT VALID;

CREATE UNIQUE INDEX gateway_webhook_active_catalog_destination
    ON public.gateway_webhook_subscriptions (account_id, project_id, destination_id, catalog_channel)
    WHERE format = 'catalog' AND revoked_at IS NULL;

CREATE INDEX gateway_webhook_catalog_cursor
    ON public.gateway_webhook_subscriptions (catalog_channel, catalog_cursor, id)
    WHERE format = 'catalog' AND revoked_at IS NULL;

ALTER TABLE public.gateway_webhook_deliveries
    ADD COLUMN catalog_channel text,
    ADD COLUMN catalog_sequence integer,
    ADD FOREIGN KEY (catalog_channel, catalog_sequence)
        REFERENCES public.gateway_catalog_releases (channel, sequence) MATCH FULL NOT VALID,
    DROP CONSTRAINT gateway_webhook_deliveries_subject_check,
    DROP CONSTRAINT gateway_webhook_deliveries_format_check,
    DROP CONSTRAINT gateway_webhook_deliveries_event_type_check,
    ADD CONSTRAINT gateway_webhook_deliveries_subject_check CHECK (
        CASE WHEN is_test THEN num_nonnulls(request_id, workflow_run_id, budget_alert_id, catalog_sequence) = 0
            ELSE num_nonnulls(request_id, workflow_run_id, budget_alert_id, catalog_sequence) = 1 END
    ) NOT VALID,
    ADD CONSTRAINT gateway_webhook_deliveries_format_check CHECK (
        CASE WHEN is_test THEN subscription_id IS NOT NULL AND format IN ('event', 'otlp', 'budget', 'catalog')
            ELSE (format = 'event' AND budget_alert_id IS NULL AND catalog_sequence IS NULL)
                OR (format = 'otlp' AND request_id IS NOT NULL AND subscription_id IS NOT NULL)
                OR (format = 'budget' AND budget_alert_id IS NOT NULL AND subscription_id IS NOT NULL)
                OR (format = 'catalog' AND catalog_sequence IS NOT NULL AND subscription_id IS NOT NULL
                    AND octet_length(payload) BETWEEN 2 AND 16384)
        END
    ) NOT VALID,
    ADD CONSTRAINT gateway_webhook_deliveries_event_type_check CHECK (
        CASE WHEN is_test THEN event_type = 'webhook.test'
            ELSE (request_id IS NOT NULL AND event_type IN ('request.succeeded', 'request.canceled', 'request.failed'))
                OR (workflow_run_id IS NOT NULL AND event_type IN (
                    'workflow.run.succeeded', 'workflow.run.failed', 'workflow.run.canceled', 'workflow.run.expired'
                ))
                OR (budget_alert_id IS NOT NULL AND event_type = 'budget.threshold_reached')
                OR (catalog_sequence IS NOT NULL AND event_type = 'catalog.release')
        END
    ) NOT VALID;

CREATE UNIQUE INDEX gateway_webhook_catalog_delivery_once
    ON public.gateway_webhook_deliveries (subscription_id, catalog_sequence)
    WHERE catalog_sequence IS NOT NULL;

CREATE OR REPLACE FUNCTION public.set_gateway_webhook_delivery_project() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog AS $$
BEGIN
    IF NEW.is_test THEN
        SELECT s.project_id INTO STRICT NEW.project_id
        FROM public.gateway_webhook_subscriptions s
        WHERE s.id = NEW.subscription_id AND s.format = NEW.format;
    ELSIF NEW.format = 'catalog' THEN
        SELECT s.project_id INTO STRICT NEW.project_id
        FROM public.gateway_webhook_subscriptions s
        WHERE s.id = NEW.subscription_id AND s.format = NEW.format AND s.revoked_at IS NULL
          AND s.catalog_channel = NEW.catalog_channel AND s.catalog_cursor < NEW.catalog_sequence;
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

-- Old workers cannot identify the subject of a pending catalog delivery.
INSERT INTO public.gateway_schema_compatibility (migration_version, oldest_gateway_schema)
VALUES (201, 201);
