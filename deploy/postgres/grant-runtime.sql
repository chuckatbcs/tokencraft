-- Apply as the migration owner in the dedicated TokenCraft database.
-- psql -X -v ON_ERROR_STOP=1 -v runtime_role=... -f grant-runtime.sql
\set ON_ERROR_STOP on
BEGIN;
SET LOCAL search_path = pg_catalog;
SELECT set_config('tokencraft.runtime_role', :'runtime_role', true) AS runtime_role_name \gset

DO $grants$
DECLARE
    runtime_name text := current_setting('tokencraft.runtime_role');
    runtime_oid oid;
    migration_owner oid;
    metadata_name text;
    metadata oid;
    relation record;
    routine record;
BEGIN
    IF current_setting('server_version_num')::integer < 170000 THEN
        RAISE EXCEPTION 'TokenCraft runtime grants require PostgreSQL 17 or newer';
    END IF;

    SELECT oid INTO migration_owner FROM pg_roles WHERE rolname = current_user;
    SELECT oid INTO runtime_oid FROM pg_roles WHERE rolname = runtime_name;
    IF runtime_oid IS NULL THEN
        RAISE EXCEPTION 'Create the runtime role before applying these grants';
    END IF;
    IF EXISTS (
        SELECT 1 FROM pg_roles
        WHERE pg_has_role(runtime_oid, oid, 'SET')
          AND (oid = migration_owner OR rolsuper OR rolcreaterole OR rolcreatedb OR rolreplication
               OR rolbypassrls OR has_schema_privilege(oid, 'public', 'CREATE'))
    ) THEN
        RAISE EXCEPTION 'Use a separate runtime role without elevated privileges or public schema CREATE';
    END IF;
    IF to_regclass('public._sqlx_migrations') IS NULL THEN
        RAISE EXCEPTION 'Apply TokenCraft migrations before granting runtime access';
    END IF;

    EXECUTE format('GRANT CONNECT ON DATABASE %I TO %I', current_database(), runtime_name);
    EXECUTE format('GRANT USAGE ON SCHEMA public TO %I', runtime_name);
    FOR relation IN
        SELECT c.relname, c.relkind
        FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
        WHERE n.nspname = 'public' AND c.relowner = migration_owner
          AND c.relkind IN ('r', 'p', 'v', 'm', 'S')
          AND c.relname NOT IN ('_sqlx_migrations', 'gateway_schema_compatibility', 'gateway_admission_control',
                                'gateway_chat_preset_versions', 'gateway_evaluation_suite_versions', 'gateway_evaluation_batch_bindings',
                                'gateway_budget_alerts',
                                'gateway_classifier_versions', 'gateway_classifications',
                                'gateway_management_keys', 'gateway_management_key_receipts', 'gateway_catalog_watches',
                                'gateway_catalog_releases', 'gateway_inference_apps', 'gateway_inference_authorizations',
                                'gateway_request_metadata', 'gateway_response_context', 'gateway_dispatch_offer_holds',
                                'gateway_provider_dispatch_evidence',
                                'workflow_run_review_requests', 'workflow_run_review_decisions')
          AND c.relname NOT IN ('gateway_credit_accounts', 'gateway_credit_holds', 'gateway_credit_postings',
                                'gateway_credit_admission_control')
          AND c.relname NOT LIKE 'gateway_checkout_%'
    LOOP
        CASE relation.relkind
            WHEN 'S' THEN
                EXECUTE format('GRANT USAGE ON SEQUENCE public.%I TO %I', relation.relname, runtime_name);
            WHEN 'v', 'm' THEN
                EXECUTE format('GRANT SELECT ON TABLE public.%I TO %I', relation.relname, runtime_name);
            ELSE
                EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.%I TO %I',
                               relation.relname, runtime_name);
        END CASE;
    END LOOP;

    FOREACH metadata_name IN ARRAY ARRAY['gateway_chat_preset_versions', 'gateway_evaluation_suite_versions',
                                         'gateway_evaluation_batch_bindings', 'gateway_budget_alerts',
                                         'gateway_classifier_versions', 'gateway_classifications',
                                         'gateway_management_key_receipts', 'gateway_catalog_releases',
                                         'gateway_inference_apps', 'gateway_provider_dispatch_evidence',
                                         'workflow_run_review_requests', 'workflow_run_review_decisions']
    LOOP
        metadata := to_regclass(format('public.%I', metadata_name));
        CONTINUE WHEN metadata IS NULL;
        IF NOT EXISTS (SELECT 1 FROM pg_class WHERE oid = metadata AND relowner = migration_owner) THEN
            RAISE EXCEPTION 'The migration role must own public.%', metadata_name;
        END IF;
        EXECUTE format('REVOKE ALL ON TABLE public.%I FROM PUBLIC, %I', metadata_name, runtime_name);
        EXECUTE format('GRANT SELECT, INSERT ON TABLE public.%I TO %I', metadata_name, runtime_name);
        IF EXISTS (
            SELECT 1 FROM pg_roles WHERE pg_has_role(runtime_oid, oid, 'SET')
              AND (has_table_privilege(oid, metadata, 'UPDATE, DELETE, TRUNCATE, TRIGGER, MAINTAIN')
                   OR has_any_column_privilege(oid, metadata, 'UPDATE'))
        ) THEN
            RAISE EXCEPTION 'Runtime role can mutate append-only rows in public.%', metadata_name;
        END IF;
    END LOOP;

    IF to_regclass('public.gateway_inference_authorizations') IS NOT NULL THEN
        EXECUTE format('REVOKE ALL ON TABLE public.gateway_inference_authorizations FROM PUBLIC, %I', runtime_name);
        EXECUTE format('GRANT SELECT, INSERT, DELETE ON TABLE public.gateway_inference_authorizations TO %I', runtime_name);
        EXECUTE format('GRANT UPDATE (consumed_at) ON TABLE public.gateway_inference_authorizations TO %I', runtime_name);
    END IF;

    IF to_regclass('public.gateway_request_metadata') IS NOT NULL THEN
        EXECUTE format('REVOKE ALL ON TABLE public.gateway_request_metadata FROM PUBLIC, %I', runtime_name);
        EXECUTE format('GRANT SELECT, INSERT, DELETE ON TABLE public.gateway_request_metadata TO %I', runtime_name);
    END IF;

    IF to_regclass('public.gateway_response_context') IS NOT NULL THEN
        EXECUTE format('REVOKE ALL ON TABLE public.gateway_response_context FROM PUBLIC, %I', runtime_name);
        EXECUTE format('GRANT SELECT, INSERT, DELETE ON TABLE public.gateway_response_context TO %I', runtime_name);
    END IF;

    IF to_regclass('public.gateway_dispatch_offer_holds') IS NOT NULL THEN
        EXECUTE format('REVOKE ALL ON TABLE public.gateway_dispatch_offer_holds FROM PUBLIC, %I', runtime_name);
        EXECUTE format('GRANT SELECT, INSERT, DELETE ON TABLE public.gateway_dispatch_offer_holds TO %I', runtime_name);
    END IF;

    IF to_regclass('public.gateway_catalog_watches') IS NOT NULL THEN
        EXECUTE format('REVOKE ALL ON TABLE public.gateway_catalog_watches FROM PUBLIC, %I', runtime_name);
        EXECUTE format('GRANT SELECT, INSERT, UPDATE (revision, added_models, alias_promotions, read_through, updated_at) ON public.gateway_catalog_watches TO %I', runtime_name);
    END IF;

    metadata := to_regclass('public.gateway_management_keys');
    IF metadata IS NOT NULL THEN
        IF NOT EXISTS (SELECT 1 FROM pg_class WHERE oid = metadata AND relowner = migration_owner) THEN
            RAISE EXCEPTION 'The migration role must own public.gateway_management_keys';
        END IF;
        EXECUTE format('REVOKE ALL ON TABLE public.gateway_management_keys FROM PUBLIC, %I', runtime_name);
        EXECUTE format('GRANT SELECT, INSERT, UPDATE (revoked_at) ON public.gateway_management_keys TO %I', runtime_name);
        IF EXISTS (SELECT 1 FROM pg_attribute WHERE attrelid = metadata AND attname = 'last_used_at' AND NOT attisdropped) THEN
            EXECUTE format('GRANT UPDATE (last_used_at) ON public.gateway_management_keys TO %I', runtime_name);
        END IF;
        IF EXISTS (
            SELECT 1 FROM pg_roles r WHERE pg_has_role(runtime_oid, r.oid, 'SET')
              AND (has_table_privilege(r.oid, metadata, 'UPDATE, DELETE, TRUNCATE, TRIGGER, MAINTAIN')
                   OR EXISTS (SELECT 1 FROM pg_attribute a WHERE a.attrelid = metadata AND a.attnum > 0
                       AND NOT a.attisdropped AND a.attname NOT IN ('revoked_at', 'last_used_at')
                       AND has_column_privilege(r.oid, metadata, a.attname, 'UPDATE')))
        ) THEN
            RAISE EXCEPTION 'Runtime role can alter management key authority';
        END IF;
    END IF;

    IF to_regclass('public.gateway_credit_accounts') IS NOT NULL THEN
        EXECUTE format('REVOKE ALL ON FUNCTION public.gateway_credit_grant(text, text, bigint)
                       FROM PUBLIC, %I', runtime_name);
        IF EXISTS (
            SELECT 1 FROM pg_roles WHERE pg_has_role(runtime_oid, oid, 'SET')
              AND has_function_privilege(oid, 'public.gateway_credit_grant(text, text, bigint)', 'EXECUTE')
        ) THEN
            RAISE EXCEPTION 'Runtime role has inherited credit issuance privileges';
        END IF;
        EXECUTE format('GRANT EXECUTE ON FUNCTION public.gateway_credit_reserve(text) TO %I', runtime_name);
    END IF;

    FOR routine IN
        SELECT p.oid::regprocedure AS signature
        FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
        WHERE n.nspname = 'public' AND p.proowner = migration_owner
          AND p.prokind = 'f' AND NOT p.prosecdef
    LOOP
        EXECUTE format('GRANT EXECUTE ON FUNCTION %s TO %I', routine.signature, runtime_name);
    END LOOP;

    FOREACH metadata_name IN ARRAY ARRAY[
        '_sqlx_migrations', 'gateway_schema_compatibility', 'gateway_admission_control',
        'gateway_credit_accounts', 'gateway_credit_holds', 'gateway_credit_postings',
        'gateway_credit_admission_control', 'gateway_checkout_test_funding'
    ]
    LOOP
        metadata := to_regclass(format('public.%I', metadata_name));
        CONTINUE WHEN metadata IS NULL;
        IF NOT EXISTS (SELECT 1 FROM pg_class WHERE oid = metadata AND relowner = migration_owner) THEN
            RAISE EXCEPTION 'The migration role must own public.%', metadata_name;
        END IF;
        EXECUTE format('REVOKE ALL ON TABLE public.%I FROM PUBLIC, %I', metadata_name, runtime_name);
        EXECUTE format('GRANT SELECT ON TABLE public.%I TO %I', metadata_name, runtime_name);
        IF EXISTS (
            SELECT 1 FROM pg_roles
            WHERE pg_has_role(runtime_oid, oid, 'SET')
              AND (has_table_privilege(oid, metadata, 'INSERT, UPDATE, DELETE, TRUNCATE, TRIGGER, MAINTAIN')
                   OR has_any_column_privilege(oid, metadata, 'INSERT, UPDATE'))
        ) THEN
            RAISE EXCEPTION 'Runtime role has additional write privileges on public.%', metadata_name;
        END IF;
    END LOOP;
END
$grants$;

COMMIT;
