import type { OutputOptions } from "@/lib/operation";

export type PrimitiveKind = "text" | "image" | "video" | "speech_synthesis" | "transcription" | "web_search" | "web_fetch" | "decision" | "rerank";
export type LogicKind = "condition" | "select";
export type ConditionOperator = "is_true" | "is_false" | "all_true" | "any_true"
  | "text_equals" | "text_contains" | "integer_equals" | "integer_greater_than" | "integer_less_than";
export type Gate = { condition: string; outcome: boolean };
export type SelectKind = "text" | "boolean" | "integer" | ArtifactKind;
export type DecisionAnswerSpec =
  | { type: "boolean" }
  | { type: "choice"; options: string[] }
  | { type: "score"; min: number; max: number };
export type ArtifactKind = "image" | "video" | "audio" | "metadata" | "mesh" | "document" | "archive";
export type ValueKind = "text" | "boolean" | "integer" | "parameter" | "media" | ArtifactKind;
export type ToolParameter = { type: "integer" | "number"; minimum: number; maximum: number; multipleOf?: number; default?: number }
  | { type: "string"; enum: string[]; default?: string };
export type ToolOperation = {
  id: string;
  revision: number;
  label: string;
  inputs: Record<string, { kind: UploadKind }>;
  parameters: { properties: Record<string, ToolParameter>; required: string[] };
  output: { kind: ArtifactKind; content_types: string[] };
};
export type ToolBinding = { name: string; revision: string; manifest: { tools: ToolOperation[] } };
export type ToolStep = {
  binding_revision: string;
  revision: number;
  inputs: Record<string, UploadKind>;
  output: ArtifactKind;
  parameters: Record<string, Scalar>;
  parameter_inputs?: Record<string, string>;
};
export type Scalar = string | number;
export type UploadKind = Exclude<ArtifactKind, "metadata" | "archive"> | "media";
export type UploadReference = { upload_id: string };
export type InputValue = Scalar | boolean;
export type InvocationInput = InputValue | UploadReference;
export type DraftArtifactReference = { type: "artifact"; request_id: string; slot: number };
export type DraftInvocationInput = InvocationInput | DraftArtifactReference;
export type Bindings = Record<string, Binding>;
export type Binding =
  | { source: "fixed"; value: InputValue }
  | { source: "request"; field: string }
  | { source: "step"; step: string }
  | { source: "template"; text: string };

export type Setting = { name: string; label: string; kind: ValueKind; required: boolean };
export type Primitive = { kind: PrimitiveKind; label: string; output: ValueKind; settings: Setting[] };
export type WorkflowModel = {
  id: string;
  kind: PrimitiveKind;
  providers: string[];
  aspect_ratios: string[];
  durations: number[];
  resolutions: string[];
  accepts_first_frame: boolean;
  asset_inputs?: string[][];
  search_offer_ids?: string[];
  fetch_offer_ids?: string[];
  decision_offer_ids?: string[];
  rerank_offer_ids?: string[];
};
export type Capabilities = { primitives: Primitive[]; models: WorkflowModel[]; tools?: ToolBinding[]; logic_steps?: boolean; date_time_step?: boolean; approval_step?: boolean };
export type ProposedStep = { kind: PrimitiveKind; title: string; animated_image?: boolean };
export type WorkflowInput = { title: string } & (
  | { kind: "text" | "integer" | UploadKind; default: Scalar | null }
  | { kind: "boolean"; default: boolean | null }
  | { kind: "parameter"; default: Scalar | null; parameter: ToolParameter }
);
export type Step = {
  id: string;
  title: string;
  kind: PrimitiveKind | LogicKind | "date_time" | "approval" | "tool";
  model: string;
  tool?: ToolStep;
  when?: Gate;
  condition?: ConditionOperator;
  select_type?: SelectKind;
  pinned_offer_id?: string;
  decision_answer?: DecisionAnswerSpec;
  max_usd_nanos: number;
  settings: Bindings;
  output?: OutputOptions;
};
export type Graph = {
  schema: 1;
  title: string;
  inputs: Record<string, WorkflowInput>;
  nodes: Step[];
  outputs: Record<string, string>;
  max_usd_nanos: number;
};
export type WorkflowSummary = { id: string; title: string; revision: number; active_version: number | null; paused: boolean };
export type Workflow = WorkflowSummary & { draft: Graph };
export type Release = { version: number; draft_revision: number; published_at: string };
export type RunStatus = "queued" | "running" | "reconciling" | "awaiting_review" | "succeeded" | "failed" | "canceled" | "expired";
export type RunSummary = { id: string; status: RunStatus; version: number | null; draft_revision: number; created_at: string };
export type WorkflowRequestParent = { workflow_id: string; run_id: string; title: string };
export type Receipt = { id: string; workflow_version: number | null; status_url: string; replayed: boolean };
export type SearchOutput = { type: "web_search"; request_id: string; text: string; expires_at: string;
  results: { url: string; title?: string; highlights: string[] }[] };
export type FetchOutput = { type: "web_fetch"; request_id: string; text: string; expires_at: string;
  page: { url: string; title?: string; text: string; truncated: boolean; source: "cached" } | null };
export type RerankOutput = { type: "rerank"; request_id: string; expires_at: string; ranking: { index: number; score: number }[] };
type RunOutput =
  | { type: "text"; text: string }
  | { type: "boolean"; value: boolean }
  | { type: "integer"; value: number }
  | SearchOutput
  | FetchOutput
  | RerankOutput
  | { type: "decision"; request_id: string; value: boolean; expires_at: string }
  | { type: "decision_choice"; request_id: string; value: string; expires_at: string }
  | { type: "decision_score"; request_id: string; value: number; expires_at: string }
  | { type: "media"; kind: ArtifactKind; download_url: string }
  | { type: "fixture"; kind: ValueKind };
export type ExecutionNode = {
  id: string;
  title: string;
  kind: Step["kind"];
  dependencies: string[];
  status: string;
  condition_result?: boolean;
  request: string | null;
  request_status: string | null;
  provider: string | null;
  admitted_at: string | null;
  finished_at: string | null;
};
export type RunReview = { node_id: string; requested_at: string; deadline: string; approved?: boolean; decided_at?: string };
export type Run = {
  id: string;
  workflow_version: number | null;
  draft_revision: number;
  status: RunStatus;
  created_at: string;
  client_ref?: string;
  steps: { node: string; request: string; status: string }[];
  skipped_steps?: string[];
  tools?: Record<string, { request_id: string; status: string; admitted_at: string; finished_at: string | null }>;
  reuse?: { source_run_id: string; steps: string[] };
  reviews?: RunReview[];
  error: string | null;
  outputs?: Record<string, RunOutput>;
  execution?: { title: string; evidence_expired: boolean; nodes: ExecutionNode[] };
};
export type Permission = "runs:submit" | "runs:read" | "outputs:read" | "runs:cancel";
export type AppKey = { app_id: string; key_id: string; scopes: Permission[]; name: string; prefix: string; expires_at: string; revoked_at: string | null };
export type IssuedKey = { app_id: string; key_id: string; secret: string; expires_at: string };

export const TERMINAL: ReadonlySet<RunStatus> = new Set(["succeeded", "failed", "canceled", "expired"]);
export const statusLabel: Record<RunStatus, string> = {
  queued: "Queued", running: "Running", reconciling: "Reconciling", awaiting_review: "Awaiting review", succeeded: "Succeeded",
  failed: "Failed", canceled: "Canceled", expired: "Expired",
};
