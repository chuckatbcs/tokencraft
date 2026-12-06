ALTER TABLE public.gateway_webhook_subscriptions
    DROP CONSTRAINT gateway_webhook_subscriptions_format_check,
    ADD CONSTRAINT gateway_webhook_subscriptions_format_check
        CHECK (format IN ('event', 'otlp', 'budget')) NOT VALID;

CREATE UNIQUE INDEX gateway_webhook_active_budget_destination
    ON public.gateway_webhook_subscriptions (account_id, project_id, destination_id, client_ref) NULLS NOT DISTINCT
    WHERE format = 'budget' AND revoked_at IS NULL;

ALTER TABLE public.gateway_webhook_deliveries
    ADD COLUMN budget_alert_id text COLLATE "C" REFERENCES public.gateway_budget_alerts (id),
    DROP CONSTRAINT gateway_webhook_deliveries_format_check,
    DROP CONSTRAINT gateway_webhook_deliveries_check2,
    DROP CONSTRAINT gateway_webhook_deliveries_check3,
    DROP CONSTRAINT gateway_webhook_deliveries_check4,
    ADD CONSTRAINT gateway_webhook_deliveries_subject_check
        CHECK (num_nonnulls(request_id, workflow_run_id, budget_alert_id) = 1) NOT VALID,
    ADD CONSTRAINT gateway_webhook_deliveries_format_check CHECK (
        (format = 'event' AND budget_alert_id IS NULL)
        OR (format = 'otlp' AND request_id IS NOT NULL AND subscription_id IS NOT NULL)
        OR (format = 'budget' AND budget_alert_id IS NOT NULL AND subscription_id IS NOT NULL)
    ) NOT VALID,
    ADD CONSTRAINT gateway_webhook_deliveries_event_type_check CHECK (
        (request_id IS NOT NULL AND event_type IN ('request.succeeded', 'request.canceled', 'request.failed'))
        OR (workflow_run_id IS NOT NULL AND event_type IN (
            'workflow.run.succeeded', 'workflow.run.failed', 'workflow.run.canceled', 'workflow.run.expired'
        ))
        OR (budget_alert_id IS NOT NULL AND event_type = 'budget.threshold_reached')
    ) NOT VALID;

CREATE UNIQUE INDEX gateway_webhook_budget_alert_delivery_once
    ON public.gateway_webhook_deliveries (budget_alert_id, subscription_id)
    WHERE budget_alert_id IS NOT NULL;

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

-- Upgrade API and delivery workers before activating budget subscriptions.
INSERT INTO public.gateway_schema_compatibility (migration_version, oldest_gateway_schema) VALUES (163, 162);
