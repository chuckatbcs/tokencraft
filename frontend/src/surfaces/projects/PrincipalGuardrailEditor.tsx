import { useEffect, useRef, useState, type FormEvent } from "react";
import { Button } from "@/components/ui";
import { isDefiniteClientRejection } from "@/lib/api";
import { errorMessage, gatewayRequest } from "@/lib/gateway";
import type { DataRequirements } from "@/lib/routing-policy";
import { guardrailDraft, guardrailInput, RoutingGuardrailFields, type Guardrail } from "./RoutingGuardrailFields";

type View = {
  revision: number;
  guardrail: Guardrail;
  assigned_guardrail?: string;
  eligible_models: string[];
  eligible_providers: string[];
  effective_data_requirements: DataRequirements;
};

const requestTimeoutMs = 15_000;
const count = (items: string[], item: string) => `${items.length} ${items.length === 1 ? item : `${item}s`}`;

export function PrincipalGuardrailEditor({ path, disabled }: { path: string; disabled?: boolean }) {
  const [view, setView] = useState<View>();
  const [draft, setDraft] = useState(() => guardrailDraft());
  const [issue, setIssue] = useState("");
  const [busy, setBusy] = useState(false);
  const [saved, setSaved] = useState(false);
  const [reload, setReload] = useState(0);
  const lifetime = useRef<AbortController>(null);

  function useResponse(value: View) {
    setView(value);
    setDraft(guardrailDraft(value.guardrail));
  }

  useEffect(() => {
    const controller = new AbortController();
    lifetime.current = controller;
    setView(undefined);
    setIssue("");
    setSaved(false);
    setBusy(false);
    const deadline = AbortSignal.timeout(requestTimeoutMs);
    const signal = AbortSignal.any([controller.signal, deadline]);
    gatewayRequest<View>(path, { signal, cache: "no-store" }).then((value) => {
      if (!controller.signal.aborted) useResponse(value);
    }).catch((error) => {
      if (!controller.signal.aborted) setIssue(deadline.aborted ? "Couldn’t load the routing guardrail in time." : errorMessage(error));
    });
    return () => controller.abort();
  }, [path, reload]);

  async function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const controller = lifetime.current;
    if (!view || busy || disabled || !controller) return;
    const guardrail = guardrailInput(draft, view.guardrail);
    if (typeof guardrail === "string") {
      setIssue(guardrail);
      return;
    }
    setBusy(true);
    setIssue("");
    setSaved(false);
    const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(requestTimeoutMs)]);
    try {
      const result = await gatewayRequest<View>(path, { method: "PUT", signal,
        headers: { "Content-Type": "application/json" }, body: JSON.stringify({ expected_revision: view.revision, guardrail }),
      });
      if (!controller.signal.aborted) { useResponse(result); setSaved(true); }
    } catch (error) {
      if (!controller.signal.aborted) setIssue(isDefiniteClientRejection(error, signal)
        ? errorMessage(error) : "Couldn’t confirm the guardrail change. Reload to see the current settings.");
    } finally {
      if (!controller.signal.aborted) setBusy(false);
    }
  }

  return <div className="space-y-3 text-sm">
    {!view && !issue && <p role="status" className="text-muted">Loading routing guardrail…</p>}
    {view && <>
      <p className="text-muted">This guardrail applies alongside organization and project rules{view.assigned_guardrail
        && <> and the assigned guardrail <code className="wrap-anywhere font-medium text-fg">{view.assigned_guardrail}</code></>}.</p>
      <form aria-label="Service principal routing guardrail" className="space-y-3" onSubmit={save}>
        <RoutingGuardrailFields value={draft} disabled={busy || disabled}
          onChange={(value) => { setDraft(value); setSaved(false); }} />
        <Button type="submit" size="sm" disabled={busy || disabled}>{busy ? "Saving…" : "Save guardrail"}</Button>
      </form>
      <details className="rounded-sm border border-border px-3 py-2">
        <summary className="cursor-pointer font-medium">Policy eligibility · {count(view.eligible_models, "model")} / {count(view.eligible_providers, "provider")}</summary>
        <dl className="mt-2 space-y-2 wrap-anywhere text-xs text-muted">
          <div><dt className="font-medium text-fg">Models</dt><dd>{view.eligible_models.join(", ") || "None"}</dd></div>
          <div><dt className="font-medium text-fg">Providers</dt><dd>{view.eligible_providers.join(", ") || "None"}</dd></div>
          {view.effective_data_requirements.allowed_regions && <div><dt className="font-medium text-fg">Processing regions</dt>
            <dd>{view.effective_data_requirements.allowed_regions.join(", ") || "None"}</dd></div>}
          {view.effective_data_requirements.max_retention_seconds !== undefined && <div><dt className="font-medium text-fg">Maximum upstream retention</dt>
            <dd>{view.effective_data_requirements.max_retention_seconds} seconds</dd></div>}
          {view.effective_data_requirements.require_no_training && <div><dt className="font-medium text-fg">Training use</dt>
            <dd>Declared exclusion from training required</dd></div>}
          {view.effective_data_requirements.require_abuse_prevention_only && <div><dt className="font-medium text-fg">Retention purpose</dt>
            <dd>Declared zero retention or abuse prevention only</dd></div>}
          {view.effective_data_requirements.require_current_assurance && <div><dt className="font-medium text-fg">Provider assurance</dt>
            <dd>Current exact-offer review required</dd></div>}
        </dl>
      </details>
    </>}
    {issue && <div className="flex flex-wrap items-center gap-3"><p role="alert" className="text-rose-600 dark:text-rose-300">{issue}</p>
      <Button type="button" size="sm" variant="outline" onClick={() => setReload((value) => value + 1)}>Reload guardrail</Button></div>}
    {saved && <p role="status" className="text-muted">Guardrail saved.</p>}
  </div>;
}
