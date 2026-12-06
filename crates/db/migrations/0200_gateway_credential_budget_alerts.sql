ALTER TABLE public.gateway_budget_alerts
    ADD COLUMN budget_revision integer,
    ADD COLUMN credential_client_ref text COLLATE "C",
    DROP CONSTRAINT gateway_budget_alerts_subject_check,
    ADD CONSTRAINT gateway_budget_alerts_subject_check CHECK (
        (scope = 'organization' AND project_id IS NULL AND subject_ref IS NULL)
        OR (scope = 'project' AND project_id IS NOT NULL AND subject_ref IS NULL)
        OR (scope IN ('client', 'principal', 'credential') AND project_id IS NOT NULL AND subject_ref IS NOT NULL)
    ) NOT VALID,
    ADD CONSTRAINT gateway_budget_alerts_credential_check CHECK (
        (scope = 'credential' AND budget_revision IS NOT NULL AND budget_revision > 0
            AND (left(subject_ref, 5) = 'pkey_' OR (left(subject_ref, 4) = 'key_' AND credential_client_ref IS NULL)))
        OR (scope <> 'credential' AND budget_revision IS NULL AND credential_client_ref IS NULL)
    ) NOT VALID,
    DROP CONSTRAINT gateway_budget_alert_once,
    ADD CONSTRAINT gateway_budget_alert_once UNIQUE NULLS NOT DISTINCT
        (account_id, project_id, scope, subject_ref, period, resets_at, threshold_percent, budget_revision);

CREATE INDEX gateway_budget_alerts_exact_credential_idx
    ON public.gateway_budget_alerts (account_id, subject_ref, recorded_at DESC, id DESC)
    WHERE scope = 'credential';

-- Older authorizers enforce the existing cap but do not write its threshold history.
INSERT INTO public.gateway_schema_compatibility (migration_version, oldest_gateway_schema)
VALUES (200, 200);
