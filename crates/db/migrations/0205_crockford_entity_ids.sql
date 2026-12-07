-- Two leading zero bits let 26 Crockford digits encode a 128-bit value.
CREATE FUNCTION public.crockford_entity_id(kind text, value uuid) RETURNS text
LANGUAGE sql IMMUTABLE STRICT SET search_path = pg_catalog AS $$
    SELECT kind || '_' || string_agg(
        substr('0123456789abcdefghjkmnpqrstvwxyz',
            1 + substring(bits FROM position FOR 5)::integer, 1),
        '' ORDER BY position)
    FROM (SELECT B'00' || ('x' || replace(value::text, '-', ''))::bit(128) AS bits) input
    CROSS JOIN generate_series(1, 126, 5) AS digit(position)
$$;

CREATE FUNCTION public.mint_entity_id(kind text) RETURNS text
LANGUAGE sql VOLATILE STRICT SET search_path = pg_catalog AS $$
    SELECT public.crockford_entity_id(kind, gen_random_uuid())
$$;

-- Independently allocated entity IDs have a database default as well as an
-- application generator. Explicit IDs remain valid for replay, restores and
-- client-generated identities. References and composite keys keep their values.
DO $$
DECLARE
    entity record;
BEGIN
    FOR entity IN
        SELECT * FROM (VALUES
            ('account_audit_logs', 'aaudit'),
            ('account_members', 'mem'),
            ('accounts', 'acct'),
            ('api_keys', 'key'),
            ('asset_ingests', 'ingest'),
            ('auto_refill_rules', 'refill'),
            ('billing_events', 'bevt'),
            ('content_labels', 'cl'),
            ('email_changes', 'emailchg'),
            ('email_sends', 'mail'),
            ('email_verifications', 'emailver'),
            ('end_users', 'enduser'),
            ('files', 'file'),
            ('gateway_archives', 'arc'),
            ('gateway_assets', 'asset'),
            ('gateway_budget_alerts', 'bal'),
            ('gateway_checkout_topups', 'topup'),
            ('gateway_export_events', 'evt'),
            ('gateway_export_snapshots', 'exp'),
            ('gateway_inference_batches', 'batch'),
            ('gateway_management_keys', 'mkey'),
            ('gateway_mcp_grants', 'mcpgrant'),
            ('gateway_project_keys', 'pkey'),
            ('gateway_projects', 'proj'),
            ('gateway_provider_dispatch_evidence', 'dsp'),
            ('gateway_requests', 'req'),
            ('gateway_saved_usage_reports', 'report'),
            ('gateway_service_principals', 'svc'),
            ('gateway_webhook_deliveries', 'whd'),
            ('gateway_webhook_subscriptions', 'whs'),
            ('idempotency_keys', 'idem'),
            ('impersonation_audit_logs', 'impaudit'),
            ('inbound_webhooks', 'iwh'),
            ('invitations', 'inv'),
            ('invoices', 'invoice'),
            ('job_events', 'jevt'),
            ('job_slices', 'slice'),
            ('jobs', 'job'),
            ('ledger_entries', 'txn'),
            ('legal_acceptances', 'legal'),
            ('model_usage_summary', 'sum'),
            ('outputs', 'out'),
            ('password_resets', 'pwreset'),
            ('payment_methods', 'pm'),
            ('provider_calls', 'pcall'),
            ('queue_tasks', 'task'),
            ('request_logs', 'rlog'),
            ('sessions', 'sess'),
            ('spend_limits', 'limit'),
            ('stripe_customers', 'cust'),
            ('stripe_events', 'sevt'),
            ('usage_rollups', 'roll'),
            ('usage_rollups_app', 'rolla'),
            ('usage_rollups_category', 'rollc'),
            ('usage_rollups_language', 'rolll'),
            ('user_audit_logs', 'uaudit'),
            ('user_avatar_files', 'uaf'),
            ('user_avatars', 'avatar'),
            ('user_sso_connections', 'sso'),
            ('user_sso_disconnections', 'ssodisc'),
            ('users', 'usr'),
            ('webhook_deliveries', 'whd'),
            ('webhook_secrets', 'whs'),
            ('workflow_apps', 'wfa'),
            ('workflow_keys', 'wfk'),
            ('workflow_runs', 'wfr'),
            ('workflow_uploads', 'wfu'),
            ('workflows', 'wf')
        ) AS mapping(table_name, prefix)
    LOOP
        EXECUTE format('ALTER TABLE public.%I ALTER COLUMN id SET DEFAULT public.mint_entity_id(%L)',
                       entity.table_name, entity.prefix);
    END LOOP;
END
$$;

-- Keep the existing storage prefix for retained filesystem files and bucket keys.
ALTER TABLE public.gateway_artifact_namespace RENAME COLUMN id TO legacy_storage_prefix;
ALTER TABLE public.gateway_artifact_namespace
    ALTER COLUMN legacy_storage_prefix DROP DEFAULT,
    ALTER COLUMN legacy_storage_prefix DROP NOT NULL,
    ADD COLUMN id text;
UPDATE public.gateway_artifact_namespace
SET id = public.crockford_entity_id('ans', legacy_storage_prefix);
ALTER TABLE public.gateway_artifact_namespace
    ALTER COLUMN id SET NOT NULL,
    ALTER COLUMN id SET DEFAULT public.mint_entity_id('ans'),
    ADD CONSTRAINT gateway_artifact_namespace_id_format CHECK (id ~ '^ans_[0-7][0-9a-hjkmnp-tv-z]{25}$');

-- Existing IDs also identify signed deliveries, checkout attempts and saved
-- report writes across clients. Keep both shapes valid across the upgrade.
ALTER TABLE public.gateway_checkout_topups
    DROP CONSTRAINT gateway_checkout_topups_id_check,
    ADD CONSTRAINT gateway_checkout_topups_id_check
        CHECK (id ~ '^([0-9a-f]{32}|topup_[0-7][0-9a-hjkmnp-tv-z]{25})$') NOT VALID;
ALTER TABLE public.gateway_saved_usage_reports
    DROP CONSTRAINT gateway_saved_usage_reports_id_check,
    ADD CONSTRAINT gateway_saved_usage_reports_id_check
        CHECK (id ~ '^report_([0-9a-f]{32}|[0-7][0-9a-hjkmnp-tv-z]{25})$') NOT VALID;

-- Asset inventory previously got its chronological order from ULIDs. Preserve
-- the order of existing rows by placing them before all new, timestamped rows.
ALTER TABLE public.gateway_assets ADD COLUMN created_at timestamptz;
ALTER TABLE public.gateway_assets ALTER COLUMN created_at SET DEFAULT statement_timestamp();

CREATE INDEX gateway_assets_created_page_idx ON public.gateway_assets
    (account_id, project_id, client_ref, (coalesce(created_at, '-infinity')) DESC, id COLLATE "C" DESC);
CREATE INDEX gateway_archives_created_page_idx ON public.gateway_archives
    (account_id, project_id, created_at DESC, id DESC);
CREATE INDEX gateway_classifications_created_page_idx ON public.gateway_classifications
    (account_id, project_id, created_at DESC, request_id DESC);
CREATE INDEX gateway_classifications_taxonomy_page_idx ON public.gateway_classifications
    (account_id, project_id, slug, revision, created_at DESC, request_id DESC);
CREATE INDEX gateway_export_snapshots_created_page_idx ON public.gateway_export_snapshots
    (account_id, project_id, created_at DESC, id DESC) WHERE NOT automatic_archive;
CREATE INDEX gateway_management_keys_created_page_idx ON public.gateway_management_keys
    (account_id, project_id, created_at DESC, id DESC);
CREATE INDEX gateway_project_keys_created_page_idx ON public.gateway_project_keys
    (account_id, project_id, created_at DESC, id COLLATE "C" DESC) WHERE workload_binding IS NULL;
CREATE INDEX gateway_webhook_deliveries_occurred_page_idx ON public.gateway_webhook_deliveries
    (project_id, occurred_at DESC, id DESC);
CREATE INDEX gateway_webhook_subscriptions_created_page_idx ON public.gateway_webhook_subscriptions
    (account_id, project_id, created_at DESC, id DESC);

-- Earlier gateways cannot interpret new export and provider evidence cursors.
-- Apply with the older readers and writers stopped.
