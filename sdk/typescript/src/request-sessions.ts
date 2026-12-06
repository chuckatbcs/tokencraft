import type { CallOptions, RequestStatus } from "./types.js";

export interface RequestSessionOptions extends CallOptions {
  clientRef?: string;
  from?: string;
  to?: string;
  after?: string;
  limit?: number;
}

export interface RequestSessionWindow { from: string; to: string }

export interface RequestSessionSummary {
  id: string;
  first_request_at: string;
  last_request_at: string;
  requests: number;
  statuses: Record<RequestStatus, number>;
}

export interface RequestSessionList {
  window: RequestSessionWindow;
  requests: number;
  total_sessions: number;
  sessions: RequestSessionSummary[];
  next_after: string | null;
}

export interface RequestSessionTokens {
  reported_requests: number;
  input: number | null;
  output: number | null;
  reasoning: number | null;
  cached_input: number | null;
  cache_write_input: number | null;
}

export interface RequestSessionReceipt {
  id: string;
  created_at: string;
  status: RequestStatus;
  model: string;
  provider: string;
  reported_provider: string | null;
  estimated_usd_nanos: string;
  provider_reported_usd_nanos: string | null;
  tokens: RequestSessionTokens;
}

export interface RequestSessionDetail {
  window: RequestSessionWindow;
  session: RequestSessionSummary;
  estimated_usd_nanos: string;
  provider_reported_usd_nanos: string | null;
  provider_reported_requests: number;
  tokens: RequestSessionTokens;
  providers: { provider: string; requests: number; succeeded: number; upstream_observed: number }[];
  requests: RequestSessionReceipt[];
  next_after: string | null;
}
