import type { CallOptions } from "./types.js";

export type ChatRouter = "auto-code" | "zero-rated";

export interface RouterActivityOptions extends CallOptions {
  /** Inclusive UTC admission date. Omit both dates for the most recent seven UTC days. */
  from?: string;
  /** Exclusive UTC admission date. */
  to?: string;
  clientRef?: string;
}

export interface RouterActivityBucket {
  day: string;
  model: string;
  provider: string;
  requests: number;
  succeeded: number;
  failed: number;
  pending: number;
  unconfirmed: number;
  canceled: number;
  fell_back: number;
  provider_cost_requests: number;
  estimated_usd_nanos: string;
  provider_reported_usd_nanos: string | null;
  latest_request_id: string;
  latest_request_at: string;
}

export interface RouterActivity {
  project_id: string;
  client_ref: string | null;
  router: ChatRouter;
  from: string;
  to: string;
  buckets: RouterActivityBucket[];
}
