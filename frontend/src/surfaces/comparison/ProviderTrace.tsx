import type { ProjectScope } from "@/lib/gateway";
import { useAuth } from "@/lib/auth";
import { useProject } from "@/surfaces/projects/ProjectScope";
import { ChatHistoryPanel } from "@/surfaces/requests/ChatHistoryPanel";
import { RequestResult } from "@/surfaces/requests/RequestResult";
import { formatNanoUsd, formatProviderCharge, type Trace } from "./api";

const healingLabels = {
  unchanged: "Returned original JSON",
  repaired: "Repaired JSON syntax",
  skipped: "Skipped for this completion",
  unrepairable: "Could not repair the structured output",
} as const;

export function ProviderTrace({ trace, scope, previewImages }: { trace: Trace; scope: ProjectScope; previewImages?: boolean }) {
  const { user, signOutStatus } = useAuth();
  const { project, scope: current } = useProject();
  const canReuse = Boolean(user && !signOutStatus && current?.account_id === scope.account_id
    && current.project_id === scope.project_id && (project?.role === "admin" || project?.role === "developer")
    && (project.client_ref == null || project.client_ref === trace.client_ref));
  const upstream = trace.upstream;
  if (!upstream) return null;
  const { temperature, top_p } = trace.chat_options;
  const tokens = [upstream.input_tokens, upstream.output_tokens].map((count) => count?.toLocaleString() ?? "—");
  return (
    <div className="mt-3 space-y-3">
      <dl className="grid grid-cols-2 gap-3 rounded-xl bg-surface2/60 p-4 text-xs">
        {upstream.input_tokens != null && upstream.output_tokens == null
          ? <div><dt className="text-muted">Provider-reported input tokens</dt><dd className="mt-1 font-mono">{tokens[0]}</dd></div>
          : (upstream.input_tokens != null || upstream.output_tokens != null) && <div><dt className="text-muted">Input / output tokens</dt><dd className="mt-1 font-mono">{tokens.join(" / ")}</dd></div>}
        {upstream.reasoning_tokens != null && <div><dt className="text-muted">Reasoning tokens</dt><dd className="mt-1 font-mono">{upstream.reasoning_tokens.toLocaleString()}</dd></div>}
        {upstream.cached_input_tokens != null && <div><dt className="text-muted">Cached input tokens</dt><dd className="mt-1 font-mono">{upstream.cached_input_tokens.toLocaleString()}</dd></div>}
        {upstream.cache_write_input_tokens != null && <div><dt className="text-muted">Cache-write input tokens</dt><dd className="mt-1 font-mono">{upstream.cache_write_input_tokens.toLocaleString()}</dd></div>}
        {upstream.prompt_cache_cost && ([
          ["Estimated cache-read savings", upstream.prompt_cache_cost.read_savings_usd_nanos],
          ["Estimated cache-write premium", upstream.prompt_cache_cost.write_premium_usd_nanos],
          ["Estimated net cache savings", upstream.prompt_cache_cost.net_savings_usd_nanos],
        ] as const).map(([label, amount]) => amount !== undefined && <div key={label}>
          <dt className="text-muted">{label}</dt><dd className="mt-1 font-mono">{formatNanoUsd(amount)}</dd>
        </div>)}
        {upstream.queue_state && <div><dt className="text-muted">Provider queue</dt><dd className="mt-1 capitalize">{upstream.queue_state.replaceAll("_", " ")}</dd></div>}
        {upstream.provider_charge && <div><dt className="text-muted">Provider charge</dt><dd className="mt-1 wrap-break-word font-mono">{formatProviderCharge(upstream.provider_charge)}</dd></div>}
        {upstream.finish_reason && <div><dt className="text-muted">Finish reason</dt><dd className="mt-1 break-all font-mono">{upstream.finish_reason}</dd></div>}
        {upstream.response_healing && <div><dt className="text-muted">Response healing</dt><dd className="mt-1">{healingLabels[upstream.response_healing]}</dd></div>}
        {temperature !== undefined && <div><dt className="text-muted">Temperature</dt><dd className="mt-1 font-mono">{temperature}</dd></div>}
        {top_p !== undefined && <div><dt className="text-muted">Top p</dt><dd className="mt-1 font-mono">{top_p}</dd></div>}
      </dl>
      <ChatHistoryPanel
        key={JSON.stringify([user?.id, scope.account_id, scope.project_id, trace.id, trace.content_removed_at])}
        scope={scope} id={trace.id} status={trace.status} previewImages={previewImages}
        reuse={canReuse && user ? { owner: user.id, trace } : undefined}
        fallback={upstream.result_expires_at && !trace.content_removed_at && (
          <RequestResult key={upstream.result_expires_at} scope={scope} id={trace.id} expiresAt={upstream.result_expires_at} previewImages={previewImages} />
        )}
      />
    </div>
  );
}
