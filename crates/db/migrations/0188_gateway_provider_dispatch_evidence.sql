CREATE TABLE public.gateway_provider_dispatch_evidence (
    id text PRIMARY KEY DEFAULT replace(gen_random_uuid()::text, '-', ''),
    account_id text NOT NULL,
    project_id text NOT NULL,
    request_id text NOT NULL REFERENCES public.gateway_requests (id) ON DELETE CASCADE,
    client_ref text,
    provider text NOT NULL,
    offer_id text NOT NULL,
    model text NOT NULL,
    authorized_at timestamptz NOT NULL,
    FOREIGN KEY (account_id, project_id) REFERENCES public.gateway_projects (account_id, id) ON DELETE CASCADE
);

CREATE INDEX gateway_provider_dispatch_account_time_idx
    ON public.gateway_provider_dispatch_evidence (account_id, provider, authorized_at DESC, id DESC);
CREATE INDEX gateway_provider_dispatch_project_time_idx
    ON public.gateway_provider_dispatch_evidence (account_id, project_id, provider, authorized_at DESC, id DESC);
CREATE INDEX gateway_provider_dispatch_request_idx
    ON public.gateway_provider_dispatch_evidence (request_id);

-- A worker must record each new authorization in the same transaction.
-- Workers predating this table cannot provide complete coverage.
