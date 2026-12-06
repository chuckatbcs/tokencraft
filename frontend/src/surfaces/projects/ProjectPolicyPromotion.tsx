import { useEffect, useRef, useState } from "react";
import { Button, Select } from "@/components/ui";
import { ApiError } from "@/lib/api";
import { errorMessage, type ProjectScope } from "@/lib/gateway";
import { chatProviderSortNames, isChatProviderSort, routeRankingNames, type RouteRanking } from "@/lib/routing-policy";
import { applyPromotion, fieldLabels, previewPromotion, type PolicyChange, type PolicyReview } from "./policyPromotionApi";
import { useProject } from "./ProjectScope";

function readable(value: string) {
  return value.replaceAll("_", " ").replace(/^./, (letter) => letter.toUpperCase());
}

function record(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}

function displaySetting(field: PolicyChange["field"], value: unknown) {
  if (value == null) return "Inherit";
  if (field === "advisor_enabled") return value === true ? "Enabled" : "Disabled";
  if (field === "route_ranking" && typeof value === "string" && Object.hasOwn(routeRankingNames, value)) {
    return routeRankingNames[value as RouteRanking];
  }
  const settings = record(value);
  if (field === "chat_provider_routing" && settings && isChatProviderSort(settings.sort)) {
    return `${chatProviderSortNames[settings.sort]} · ${settings.enforce === true ? "Required" : "Default"}`;
  }
  if (field === "defaults" && settings) {
    const defaults = [
      typeof settings.max_relative_error_bps === "number" && `Image aspect ratio tolerance ${settings.max_relative_error_bps / 100}%`,
      typeof settings.video_max_relative_error_bps === "number" && `Video aspect ratio tolerance ${settings.video_max_relative_error_bps / 100}%`,
    ].filter(Boolean);
    return defaults.length ? defaults.join(" · ") : "Inherit";
  }
  if (field === "output_defaults" && settings) {
    const operations = Object.entries(settings).map(([operation, values]) => {
      const options = Object.entries(record(values) ?? {}).map(([name, setting]) => `${readable(name)} ${
        name === "dimensions" && record(setting) ? `${record(setting)?.width} × ${record(setting)?.height}` : String(setting)
      }`);
      return `${readable(operation)} · ${options.join(", ")}`;
    });
    return operations.length ? operations.join("\n") : "Inherit";
  }
  return typeof value === "number" ? value.toLocaleString() : String(value);
}

export function ProjectPolicyPromotion({ scope, targetName, onApplied }: { scope: ProjectScope; targetName: string; onApplied: () => void }) {
  const { projects } = useProject();
  const [source, setSource] = useState("");
  const [review, setReview] = useState<PolicyReview>();
  const [busy, setBusy] = useState<"preview" | "apply">();
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [expired, setExpired] = useState(false);
  const pending = useRef<AbortController | undefined>(undefined);
  const sources = projects.filter((project) => project.id !== scope.project_id);
  useEffect(() => () => pending.current?.abort(), []);
  useEffect(() => {
    if (!review?.expires_at) return;
    const timer = window.setTimeout(() => setExpired(true), Math.max(0, Date.parse(review.expires_at) - Date.now()));
    return () => window.clearTimeout(timer);
  }, [review]);

  async function run(mode: "preview" | "apply") {
    if (!source || pending.current || (mode === "apply" && (!review?.review_token || expired))) return;
    const controller = new AbortController();
    pending.current = controller;
    const deadline = AbortSignal.timeout(15_000);
    const signal = AbortSignal.any([controller.signal, deadline]);
    setBusy(mode);
    setError("");
    setNotice("");
    if (mode === "preview") setReview(undefined);
    try {
      if (mode === "apply" && review) {
        const result = await applyPromotion(scope, review, signal);
        signal.throwIfAborted();
        setNotice(`Routing preferences applied. ${targetName} is now at revision ${result.revision}.`);
        setReview(undefined);
        onApplied();
      } else {
        const result = await previewPromotion(scope, source, signal);
        signal.throwIfAborted();
        setExpired(false);
        setReview(result);
      }
    } catch (failure) {
      if (controller.signal.aborted) return;
      if (mode === "apply") {
        setReview(undefined);
        if (deadline.aborted || !(failure instanceof ApiError) || failure.status === 0 || failure.status >= 500) onApplied();
      }
      setError(deadline.aborted
        ? mode === "apply" ? "Couldn’t confirm the policy update. Review the current policy before applying again." : "The policy preview timed out."
        : errorMessage(failure));
    } finally {
      pending.current = undefined;
      if (!controller.signal.aborted) setBusy(undefined);
    }
  }

  if (!sources.length) return <p className="text-sm text-muted">Create a second project in this organization to review a promotion.</p>;
  return <div className="space-y-4">
    <p className="text-sm text-muted">Review applied routing preferences from another project before saving them to {targetName}. Manage provider access, per-request and monthly cost caps, privacy rules, and credentials separately in each project.</p>
    <div className="flex flex-wrap items-end gap-2">
      <label className="block min-w-0 w-full max-w-xs space-y-1 text-sm font-medium">Source project
        <Select value={source} disabled={Boolean(busy)} onValueChange={(value) => {
          setSource(value);
          setReview(undefined);
          setError("");
          setNotice("");
        }}>
          <option value="" disabled>Choose a source project</option>
          {sources.map((project) => <option key={project.id} value={project.id}>{project.name}</option>)}
        </Select>
      </label>
      <Button variant="outline" size="sm" disabled={!source || Boolean(busy)} onClick={() => void run("preview")}>
        {busy === "preview" ? "Reviewing…" : "Review changes"}
      </Button>
    </div>
    {error && <p role="alert" className="text-sm text-rose-600 dark:text-rose-300">{error}</p>}
    {notice && <p role="status" className="text-sm text-muted">{notice}</p>}
    {review && <section aria-label="Routing promotion review" className="space-y-3 rounded-lg border border-border p-3 sm:p-4">
      <h3 className="font-semibold">{review.source.name} → {review.target.name}</h3>
      <p className="text-xs text-muted">Source revision {review.source.revision} · Target revision {review.target.revision}</p>
      {review.changes.length === 0 ? <p className="text-sm text-muted" role="status">There are no routing preferences to change.</p> : <>
        <table className="w-full table-fixed text-left text-sm">
          <thead className="text-xs text-muted"><tr><th className="pb-2 pr-2">Setting</th><th className="pb-2 pr-2">Current target</th><th className="pb-2">Proposed target</th></tr></thead>
          <tbody className="divide-y divide-border">
            {review.changes.map((change) => <tr key={change.field} className="align-top">
              <th scope="row" className="break-words py-2 pr-2 font-medium">{fieldLabels[change.field]}</th>
              <td className="whitespace-pre-line break-words py-2 pr-2 text-muted">{displaySetting(change.field, change.current)}</td>
              <td className="whitespace-pre-line break-words py-2">{displaySetting(change.field, change.proposed)}</td>
            </tr>)}
          </tbody>
        </table>
        {expired && <p className="text-sm text-muted" role="status">This review expired. Review changes again to apply.</p>}
        <Button size="sm" disabled={Boolean(busy) || expired} onClick={() => void run("apply")}>
          {busy === "apply" ? "Applying…" : `Apply to ${targetName}`}
        </Button>
      </>}
    </section>}
  </div>;
}
