import { useEffect, useRef, useState } from "react";
import { Download } from "lucide-react";
import { Button } from "@/components/ui";
import { ApiError } from "@/lib/api";
import { downloadBlob } from "@/lib/download";
import { errorMessage, gatewayRequest, gatewayResponse, isGatewayEndpointUnavailable, withProject, type ProjectScope } from "@/lib/gateway";
import type { TraceSnapshot } from "@/surfaces/comparison/api";

function downloadTiming(snapshot: TraceSnapshot) {
  const { evidence, revision, observed_at } = snapshot;
  const timing = {
    request_id: evidence.request_id,
    status: evidence.status,
    revision,
    observed_at,
    steps: evidence.steps.map(({ id, parent_id, component, kind, started_at, ended_at, tone, logs }) => ({
      id, parent_id, component, kind, started_at, ended_at, tone,
      events: logs.map(({ at, code }) => ({ at, code })),
    })),
  };
  const blob = new Blob([JSON.stringify(timing, null, 2)], { type: "application/json" });
  downloadBlob(blob, `tokencraft-${evidence.request_id}-timing.json`);
}

export function TraceDownload({ scope, snapshot }: { scope: ProjectScope; snapshot: TraceSnapshot }) {
  const requestId = snapshot.evidence.request_id;
  const active = useRef<AbortController | null>(null);
  const [pending, setPending] = useState<"trace" | "metadata" | null>(null);
  const [timingOnly, setTimingOnly] = useState(false);
  const [notice, setNotice] = useState("");
  useEffect(() => () => active.current?.abort(), []);

  async function download(format: "trace" | "metadata") {
    if (active.current) return;
    if (format === "trace" && timingOnly) {
      downloadTiming(snapshot);
      setNotice("Request timings downloaded.");
      return;
    }
    const controller = new AbortController();
    active.current = controller;
    setPending(format);
    setNotice("");
    try {
      if (format === "metadata") {
        const path = withProject(`/v1/generations/${encodeURIComponent(requestId)}`, scope.project_id, scope.account_id);
        const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(8_000)]);
        const data = await gatewayRequest<{ id: string; account_id: string; project_id: string }>(path, { signal, cache: "no-store" });
        if (controller.signal.aborted) return;
        if (!data || data.id !== requestId || data.account_id !== scope.account_id || data.project_id !== scope.project_id) {
          throw new ApiError(0, "invalid_response", "The downloaded metadata did not match this request.");
        }
        const blob = new Blob([JSON.stringify(data, null, 2) + "\n"], { type: "application/json" });
        downloadBlob(blob, `tokencraft-${requestId}-generation.json`);
        setNotice("Generation metadata downloaded.");
        return;
      }
      const path = withProject(`/v1/requests/${encodeURIComponent(requestId)}/trace/otlp`, scope.project_id, scope.account_id);
      const response = await gatewayResponse(path, { signal: controller.signal });
      const blob = await response.blob();
      if (!controller.signal.aborted) {
        downloadBlob(blob, `tokencraft-${requestId}-otel.json`);
        setNotice("OpenTelemetry trace downloaded.");
      }
    } catch (cause) {
      if (controller.signal.aborted) return;
      if (format === "trace" && isGatewayEndpointUnavailable(cause)) {
        setTimingOnly(true);
        downloadTiming(snapshot);
        setNotice("Downloaded request timings. OpenTelemetry export is unavailable on this gateway.");
      } else {
        setNotice(errorMessage(cause));
      }
    } finally {
      active.current = null;
      if (!controller.signal.aborted) setPending(null);
    }
  }

  return (
    <>
      <Button variant="outline" size="sm" onClick={() => void download("trace")} disabled={Boolean(pending)}
        aria-label={timingOnly ? "Download request timings" : "Download OpenTelemetry trace"}>
        <Download className="h-4 w-4" aria-hidden /> {pending === "trace" ? "Downloading…" : timingOnly ? "Download request timings" : "Download trace"}
      </Button>
      <Button variant="outline" size="sm" onClick={() => void download("metadata")} disabled={Boolean(pending)} aria-label="Download generation metadata">
        <Download className="h-4 w-4" aria-hidden /> {pending === "metadata" ? "Downloading…" : "Generation JSON"}
      </Button>
      <p className="basis-full text-xs text-muted empty:hidden" role="status">{notice}</p>
    </>
  );
}
