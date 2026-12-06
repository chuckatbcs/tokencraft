import type { CallOptions, CostState, Receipt, RequestStatus } from "./types.js";

export type DecisionAnswerSpec =
  | { type: "choice"; options: string[] }
  | { type: "boolean" }
  | { type: "score"; min: number; max: number };

export type DecisionAnswer =
  | { type: "choice"; value: string }
  | { type: "boolean"; value: boolean }
  | { type: "score"; value: number };

export interface DecisionRequest {
  model: string;
  input: string;
  question: string;
  answer: DecisionAnswerSpec;
  client_ref?: string;
  app_ref?: string;
  max_total_usd_nanos?: number;
}

export interface DecisionSubmitOptions extends CallOptions {
  idempotencyKey: string;
  traceparent?: string;
}

export interface DecisionReceipt extends Receipt {
  decision_url: string;
}

export interface DecisionView {
  id: string;
  project_id: string;
  status: RequestStatus;
  model: string;
  provider: string;
  status_url: string;
  answer_spec: DecisionAnswerSpec;
  answer?: DecisionAnswer;
  usage?: { input_tokens?: number; output_tokens?: number };
  estimated_usd_nanos?: string;
  provider_reported_usd_nanos?: string;
  cost_state: CostState;
  error_code?: string;
}
