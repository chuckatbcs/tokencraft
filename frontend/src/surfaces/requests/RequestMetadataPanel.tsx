import { useEffect, useState } from "react";
import { Tag } from "lucide-react";
import { Button } from "@/components/ui";
import { parseRetentionDeadline, scheduleDeadline } from "@/lib/deadline";
import { errorMessage, gatewayRequest, withProject, type ProjectScope } from "@/lib/gateway";

type MetadataView = { metadata: Record<string, string>; expires_at?: string };

export function RequestMetadataPanel({ scope, requestId, clientRef }: {
  scope: ProjectScope; requestId: string; clientRef?: string | null;
}) {
  const [open, setOpen] = useState(false);
  const [revision, setRevision] = useState(0);
  const [result, setResult] = useState<MetadataView>();
  const [error, setError] = useState("");
  const { account_id, project_id } = scope;

  useEffect(() => {
    if (!open) return;
    const controller = new AbortController();
    const timeout = AbortSignal.timeout(10_000);
    const signal = AbortSignal.any([controller.signal, timeout]);
    const path = withProject(`/v1/requests/${encodeURIComponent(requestId)}/metadata`, project_id, account_id);
    gatewayRequest<MetadataView>(path, {
      signal, cache: "no-store", redirect: "error",
      headers: clientRef ? { "X-TokenCraft-Client-Ref": clientRef } : undefined,
    }).then((value) => {
      signal.throwIfAborted();
      if (!value?.metadata || typeof value.metadata !== "object" || Array.isArray(value.metadata)
          || Object.keys(value.metadata).length > 16
          || Object.entries(value.metadata).some(([key, text]) => !key || [...key].length > 64
            || typeof text !== "string" || [...text].length > 512)) {
        throw new Error("The gateway returned invalid request metadata.");
      }
      setResult(parseRetentionDeadline(value.expires_at) > Date.now() ? value : { metadata: {} });
    }).catch((cause: unknown) => {
      if (!controller.signal.aborted) setError(timeout.aborted ? "Reading request metadata timed out." : errorMessage(cause));
    });
    return () => controller.abort();
  }, [account_id, clientRef, open, project_id, requestId, revision]);

  const deadline = parseRetentionDeadline(result?.expires_at);
  useEffect(() => {
    if (deadline) return scheduleDeadline(deadline, () => setResult({ metadata: {} }));
  }, [deadline]);

  function toggle() {
    setResult(undefined);
    setError("");
    setOpen(!open);
  }

  const entries = deadline > Date.now() && result ? Object.entries(result.metadata) : [];
  return <section aria-label="Request metadata" className="mt-3 rounded-xl border border-border p-3">
    <Button type="button" size="sm" variant="ghost" aria-expanded={open} onClick={toggle}>
      <Tag className="size-4" aria-hidden /> {open ? "Hide request metadata" : "Show request metadata"}
    </Button>
    {open && (error ? <div className="mt-2 flex flex-wrap items-center gap-2">
      <p role="alert" className="text-sm text-muted">{error}</p>
      <Button type="button" size="sm" variant="outline" onClick={() => { setError(""); setRevision((value) => value + 1); }}>
        Retry metadata
      </Button>
    </div> : !result ? <p role="status" className="p-2 text-xs text-muted">Reading request metadata…</p>
      : entries.length ? <dl className="grid gap-2 px-2 pt-2 text-xs sm:grid-cols-2">
        {entries.map(([key, value]) => <div key={key} className="min-w-0 rounded-md bg-surface2 p-2">
          <dt className="wrap-anywhere font-medium text-muted">{key}</dt>
          <dd className="mt-1 wrap-anywhere whitespace-pre-wrap">{value}</dd>
        </div>)}
      </dl> : <p role="status" className="p-2 text-xs text-muted">No retained request metadata.</p>)}
  </section>;
}
