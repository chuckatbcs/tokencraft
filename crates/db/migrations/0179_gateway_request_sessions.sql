ALTER TABLE public.gateway_requests
    ADD COLUMN chat_session_group_id text CHECK (chat_session_group_id ~ '^ses_[0-9a-f]{64}$');

CREATE INDEX gateway_request_session_window_idx
    ON public.gateway_requests (account_id, project_id, created_at DESC, sid DESC)
    WHERE chat_session_group_id IS NOT NULL;

CREATE INDEX gateway_request_session_client_window_idx
    ON public.gateway_requests (account_id, project_id, client_ref, created_at DESC, sid DESC)
    WHERE chat_session_group_id IS NOT NULL AND client_ref IS NOT NULL;

CREATE INDEX gateway_request_session_group_window_idx
    ON public.gateway_requests (account_id, project_id, chat_session_group_id, created_at DESC, sid DESC)
    WHERE chat_session_group_id IS NOT NULL;

-- Older gateways can admit requests without a group. Routing affinity remains separate.
INSERT INTO public.gateway_schema_compatibility (migration_version, oldest_gateway_schema)
VALUES (179, 178);
