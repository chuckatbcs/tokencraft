CREATE TABLE gateway_budget_alerts (
    id text COLLATE "C" DEFAULT gen_random_uuid()::text PRIMARY KEY,
    account_id text NOT NULL REFERENCES accounts (id) ON DELETE CASCADE,
    project_id text,
    scope text NOT NULL,
    subject_ref text COLLATE "C",
    period text NOT NULL CHECK (period IN ('daily', 'weekly', 'monthly', 'lifetime')),
    resets_at timestamptz,
    threshold_percent smallint NOT NULL CHECK (threshold_percent IN (80, 100)),
    reserved_usd_nanos bigint NOT NULL,
    limit_usd_nanos bigint NOT NULL CHECK (limit_usd_nanos BETWEEN 1 AND 1000000000000000),
    recorded_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    FOREIGN KEY (account_id, project_id) REFERENCES gateway_projects (account_id, id) ON DELETE CASCADE,
    CHECK (
        (scope = 'organization' AND project_id IS NULL AND subject_ref IS NULL AND period = 'monthly')
        OR (scope = 'project' AND project_id IS NOT NULL AND subject_ref IS NULL AND period = 'monthly')
        OR (scope = 'client' AND project_id IS NOT NULL AND subject_ref IS NOT NULL AND period = 'monthly')
        OR (scope = 'principal' AND project_id IS NOT NULL AND subject_ref IS NOT NULL)
    ),
    CHECK ((resets_at IS NULL) = (period = 'lifetime')),
    CHECK (reserved_usd_nanos BETWEEN 1 AND limit_usd_nanos),
    CHECK (reserved_usd_nanos::numeric * 100 >= limit_usd_nanos::numeric * threshold_percent),
    CONSTRAINT gateway_budget_alert_once UNIQUE NULLS NOT DISTINCT
        (account_id, project_id, scope, subject_ref, period, resets_at, threshold_percent)
);

CREATE INDEX gateway_budget_alerts_scope_history_idx
    ON gateway_budget_alerts (account_id, project_id, recorded_at DESC, id DESC);

-- Older gateways can continue to admit requests during rollout.
INSERT INTO public.gateway_schema_compatibility (migration_version, oldest_gateway_schema)
VALUES (162, 159);
