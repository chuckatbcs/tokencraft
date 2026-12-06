import { parseRetentionDeadline } from "@/lib/deadline";
import { ApiError } from "@/lib/api";
import { gatewayRequest, withProject, type ProjectScope } from "@/lib/gateway";
import type { Trace } from "@/surfaces/comparison/api";
import type { OperationCapability } from "@/lib/operation";

export type Taxonomy = Record<string, { labels: string[]; description?: string }>;
export type Classifier = {
  slug: string; revision: number; model: string; enabled: boolean;
  max_cost_usd_nanos: number; taxonomy: Taxonomy; created_at: string;
};
export type ClassifierUpdate = Omit<Classifier, "slug" | "revision" | "created_at"> & { expected_revision: number };
export type ClassificationIntent = { classifier: string; revision: number };
export type Classification = ClassificationIntent & {
  parent_request_id: string; request_id: string; model: string; provider: string; client_ref: string | null;
  created_at: string; status: Trace["status"]; error_code?: string; labels?: Record<string, string>;
};
type ClassificationPage = { data: Classification[]; next_before: string | null };
type ClassificationReceipt = ClassificationIntent & { id: string; parent_request_id: string; status_url: string };

export const classifierName = /^[a-z][a-z0-9_-]{0,39}$/;
export const classifierModel = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,63}$/;
const requestId = /^req_[0-9a-z]{26}$/;
export const textBytes = (value: string) => new TextEncoder().encode(value).length;

export function hasClassifierChat(capabilities?: OperationCapability[]) {
  return capabilities?.some((capability) => capability.kind === "chat" &&
    capability.features?.includes("structured_output") && capability.features.includes("text_output")) === true;
}

function projectPath(scope: ProjectScope, path: string, query = new URLSearchParams()) {
  query.set("account_id", scope.account_id);
  return `/v1/projects/${encodeURIComponent(scope.project_id)}/${path}?${query}`;
}

const read = (signal: AbortSignal): RequestInit => ({ signal, cache: "no-store", redirect: "error" });
const write = (method: "PUT" | "POST", body: unknown, signal: AbortSignal): RequestInit => ({
  ...read(signal), method, headers: { "Content-Type": "application/json" }, body: JSON.stringify(body),
});

export const classifiersApi = {
  list: (scope: ProjectScope, signal: AbortSignal) =>
    gatewayRequest<Classifier[]>(projectPath(scope, "classifiers"), read(signal)),
  update: (scope: ProjectScope, slug: string, draft: ClassifierUpdate, signal: AbortSignal) =>
    gatewayRequest<Classifier>(projectPath(scope, `classifiers/${encodeURIComponent(slug)}`), write("PUT", draft, signal)),
  versions(scope: ProjectScope, slug: string, before: number | undefined, signal: AbortSignal) {
    const query = new URLSearchParams(before === undefined ? {} : { before_revision: String(before) });
    return gatewayRequest<Classifier[]>(projectPath(scope, `classifiers/${encodeURIComponent(slug)}/versions`, query), read(signal));
  },
  async labels(scope: ProjectScope, parent: string, client: string | null, signal: AbortSignal,
    filters?: ClassificationIntent & { before?: never } | { before?: string; classifier?: never; revision?: never }) {
    const query = new URLSearchParams({ parent_request_id: parent });
    if (client) query.set("client_ref", client);
    if (filters?.classifier) {
      query.set("classifier", filters.classifier);
      query.set("revision", String(filters.revision));
      query.set("limit", "1");
    }
    if (filters?.before) query.set("before", filters.before);
    const result = await gatewayRequest<ClassificationPage>(projectPath(scope, "classifications", query), read(signal));
    if (!Array.isArray(result.data) || result.data.some((annotation) => annotation.parent_request_id !== parent ||
        annotation.client_ref !== client || !requestId.test(annotation.request_id) ||
        (filters?.classifier && !sameClassification(annotation, filters))) ||
        (result.next_before !== null && !requestId.test(result.next_before))) {
      throw new Error("The gateway returned classifications outside the requested scope.");
    }
    return result;
  },
  async submit(scope: ProjectScope, parent: string, input: ClassificationIntent, signal: AbortSignal) {
    const path = projectPath(scope, `requests/${encodeURIComponent(parent)}/classifications`);
    const receipt = await gatewayRequest<ClassificationReceipt>(path, write("POST", input, signal));
    if (!requestId.test(receipt.id) || receipt.parent_request_id !== parent || !sameClassification(receipt, input)) {
      throw new Error("The gateway returned a receipt for a different classification.");
    }
    return receipt.id;
  },
};

export function sameClassification(a: ClassificationIntent, b: ClassificationIntent) {
  return a.classifier === b.classifier && a.revision === b.revision;
}

type Content = {
  phase: string; archive_at?: string | null; expires_at?: string | null;
  input?: { messages?: Array<{
    role: string; content?: string | Array<{ type: string; text?: string }>;
    tool_calls?: unknown[]; tool_call_id?: string | null;
  }> };
};

function warmDeadline(content: Content) {
  return content.phase === "available"
    ? Math.min(parseRetentionDeadline(content.archive_at), parseRetentionDeadline(content.expires_at))
    : 0;
}

const noWarmText = "This request has no eligible warm retained user text.";
export async function readClassificationSource(scope: ProjectScope, id: string, client: string | null, signal: AbortSignal) {
  const unavailable = () => new ApiError(409, "classification_source_ineligible", noWarmText);
  const request = await gatewayRequest<{
    id: string; client_ref: string | null; status: Trace["status"]; content_removed_at?: string;
    quote: { input: { workload: { kind: string } }; decision?: unknown; extraction?: unknown; classification?: unknown };
  }>(withProject(`/v1/requests/${encodeURIComponent(id)}`, scope.project_id, scope.account_id), read(signal));
  if (request.id !== id || request.client_ref !== client || request.status !== "succeeded" || request.content_removed_at ||
      request.quote?.input?.workload?.kind !== "text" || request.quote.decision || request.quote.extraction || request.quote.classification) {
    throw unavailable();
  }
  const path = withProject(`/v1/requests/${encodeURIComponent(id)}/content`, scope.project_id, scope.account_id);
  const metadata = await gatewayRequest<Content>(`${path}&metadata_only=true`, read(signal));
  if (warmDeadline(metadata) <= Date.now()) throw unavailable();
  const content = await gatewayRequest<Content>(path, read(signal));
  const deadline = Math.min(warmDeadline(metadata), warmDeadline(content));
  const user = content.input?.messages?.slice().reverse().find((message) => message.role === "user");
  const parts = user?.content;
  const text = typeof parts === "string" ? parts : Array.isArray(parts) &&
    parts.every((part) => part.type === "text" && typeof part.text === "string")
    ? parts.map((part) => part.text).join("\n") : "";
  if (deadline <= Date.now() || user?.tool_calls?.length || user?.tool_call_id != null ||
      !text.trim() || text.includes("\0") || textBytes(text) > 4096) {
    throw unavailable();
  }
  return { text, deadline };
}
