import { useCallback, useEffect, useRef, useState, type FormEvent } from "react";
import { Link, useSearchParams } from "react-router-dom";
import { ArrowUpRight, ChevronLeft, ChevronRight, Download, Layers3, Plus, RefreshCw } from "lucide-react";
import { Badge, Button, Card, Input } from "@/components/ui";
import { useAuth } from "@/lib/auth";
import { downloadBlob } from "@/lib/download";
import { errorMessage, withProject, type GatewayReadBackoff, type ProjectScope } from "@/lib/gateway";
import { parseClientReference } from "@/surfaces/comparison/modelSubmission";
import { statusNames } from "@/surfaces/comparison/RequestHistoryFilters";
import { ProjectStatus, useProject } from "@/surfaces/projects/ProjectScope";
import { ChatBatchComposer } from "./ChatBatchComposer";
import { batchIdPattern, chatBatchesApi, type ChatBatch, type ChatBatchPage, type ChatBatchProgress, type ChatBatchSummary } from "./chatBatchesApi";
import { chatBatchResults } from "./chatBatchResults";
import { ProviderBatchComposer } from "./ProviderBatchComposer";
import { ProviderBatchDetails } from "./ProviderBatchDetails";
import { providerBatchId } from "./providerBatchApi";

const formatDate = new Intl.DateTimeFormat(undefined, { dateStyle: "medium", timeStyle: "short" });
const batchStatus = { submitting: "Submitting", in_progress: "In progress", completed: "Completed" } as const;
const progressLabels = [
  ["succeeded", "succeeded"], ["failed", "failed"], ["canceled", "canceled"],
  ["awaiting_reconciliation", "unconfirmed"], ["running", "running"], ["queued", "queued"], ["submitting", "submitting"],
] as const;

function progressText(progress: ChatBatchProgress) {
  return progressLabels.flatMap(([key, label]) => progress[key] ? [`${progress[key]} ${label}`] : []).join(" · ");
}

export default function ChatBatches() {
  const { user, signOutStatus } = useAuth();
  const { project, scope } = useProject();
  const [params, setParams] = useSearchParams();
  if (!project || !scope) return <ProjectStatus />;
  if (project.role === "billing_viewer") return <p className="text-sm text-muted">Your billing viewer role can read project usage.</p>;
  const clientRef = project.client_ref ?? parseClientReference(params.get("client_ref") ?? "");
  if (clientRef === undefined) return <Card className="space-y-2 p-4">
    <p role="alert" className="text-sm text-muted">The client reference in this link is invalid.</p>
    <Button type="button" size="sm" variant="outline" onClick={() => {
      const next = new URLSearchParams(params);
      next.delete("client_ref");
      next.delete("batch_id");
      next.delete("provider_batch_id");
      setParams(next, { replace: true });
    }}>Clear client filter</Button>
  </Card>;
  return <BatchWorkspace key={JSON.stringify([user?.id, scope.account_id, scope.project_id, project.role, clientRef])}
    scope={scope} clientRef={clientRef} boundClient={Boolean(project.client_ref)} actor={signOutStatus ? undefined : user?.id}
    canManage={project.role === "admin" || project.role === "developer"} />;
}

function BatchWorkspace({ scope, clientRef, boundClient, canManage, actor }: {
  scope: ProjectScope; clientRef: string; boundClient: boolean; canManage: boolean; actor?: string;
}) {
  const [params, setParams] = useSearchParams();
  const batchId = params.get("batch_id");
  const nativeReceipt = params.get("provider_batch_id");
  const providerOpen = Boolean(canManage && actor && params.get("composer") === "provider");
  const [client, setClient] = useState(clientRef);
  const [filterError, setFilterError] = useState("");
  const [creating, setCreating] = useState(false);
  const [providerOpened, setProviderOpened] = useState(providerOpen);
  const [receiptInput, setReceiptInput] = useState("");
  const [receiptError, setReceiptError] = useState("");
  const [cursors, setCursors] = useState<string[]>([]);
  const [list, setList] = useState<ChatBatchPage>();
  const [error, setError] = useState("");
  const [revision, setRevision] = useState(0);
  const before = cursors.at(-1);
  const backoff = useRef<GatewayReadBackoff["current"]>(undefined);
  const updateSummary = useCallback((batch: ChatBatchSummary) => {
    setList((page) => page && { ...page, batches: page.batches.map((row) => row.id === batch.id ? batch : row) });
  }, []);

  useEffect(() => {
    const controller = new AbortController();
    setError("");
    chatBatchesApi.list(scope, before, clientRef, backoff, controller.signal).then((page) => {
      if (!controller.signal.aborted) setList(page);
    }).catch((failure) => {
      if (!controller.signal.aborted) setError(errorMessage(failure));
    });
    return () => controller.abort();
  }, [before, clientRef, revision, scope]);

  function select(id: string) {
    setParams((existing) => {
      const next = new URLSearchParams(existing);
      next.delete("provider_batch_id");
      next.set("batch_id", id);
      return next;
    });
  }

  function selectProvider(id: string) {
    setParams((existing) => {
      const next = new URLSearchParams(existing);
      next.delete("batch_id");
      next.delete("composer");
      next.set("provider_batch_id", id);
      return next;
    });
  }

  function toggleProvider(open: boolean) {
    setParams((existing) => {
      const next = new URLSearchParams(existing);
      if (open) next.set("composer", "provider");
      else next.delete("composer");
      return next;
    }, { replace: true });
    if (open) setProviderOpened(true);
  }

  function filter(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const ref = parseClientReference(client);
    if (ref === undefined) { setFilterError("Enter a valid client reference."); return; }
    setFilterError("");
    if (ref === clientRef) return;
    setParams((existing) => {
      const next = new URLSearchParams(existing);
      next.delete("batch_id");
      next.delete("provider_batch_id");
      if (ref) next.set("client_ref", ref);
      else next.delete("client_ref");
      return next;
    });
  }

  const refresh = () => setRevision((value) => value + 1);
  return <div className="min-w-0 space-y-4">
    <div className="flex flex-wrap items-start justify-between gap-3">
      <div>
        <h2 className="font-display text-xl font-semibold">Chat batches</h2>
        <p className="mt-1 text-sm text-muted">Queue text requests through TokenCraft or submit one batch directly to a provider.</p>
      </div>
      <div className="flex flex-wrap gap-2">
        <Button type="button" variant="outline" size="sm" onClick={refresh}><RefreshCw className="h-4 w-4" aria-hidden /> Refresh batches</Button>
        {canManage && <Button type="button" size="sm" aria-expanded={creating} onClick={() => {
          setCreating((value) => !value);
          if (providerOpen) toggleProvider(false);
        }}>
          <Plus className="h-4 w-4" aria-hidden /> {creating ? "Hide batch form" : "New batch"}
        </Button>}
        {canManage && actor && <Button type="button" size="sm" variant="outline" aria-expanded={providerOpen} onClick={() => {
          setCreating(false);
          toggleProvider(!providerOpen);
        }}>{providerOpen ? "Hide provider batch form" : "Provider batch"}</Button>}
      </div>
    </div>
    {boundClient ? <p className="break-all text-sm text-muted">Client {clientRef}</p> : <form onSubmit={filter} className="flex flex-wrap items-end gap-2">
      <label className="block w-full max-w-64 text-sm font-medium">Client reference
        <Input value={client} maxLength={64} placeholder="All permitted clients" className="mt-1" onChange={(event) => setClient(event.target.value)} />
      </label>
      <Button type="submit" size="sm" variant="outline">Apply client</Button>
      {filterError && <p role="alert" className="basis-full text-sm text-rose-600 dark:text-rose-300">{filterError}</p>}
    </form>}
    {canManage && <div hidden={!creating}><ChatBatchComposer scope={scope} clientRef={clientRef} onCreated={(batch) => {
      setCreating(false);
      setCursors([]);
      select(batch.id);
      refresh();
    }} /></div>}
    {canManage && actor && (providerOpened || providerOpen) && <div hidden={!providerOpen}>
      <ProviderBatchComposer scope={scope} clientRef={clientRef} actor={actor} onCreated={selectProvider} />
    </div>}
    <details className="rounded-lg border border-border px-3 py-2 text-sm">
      <summary className="cursor-pointer font-medium">Open provider batch by receipt</summary>
      <form className="mt-2 flex flex-wrap items-end gap-2" onSubmit={(event) => {
        event.preventDefault();
        const value = receiptInput.trim();
        if (!providerBatchId.test(value)) { setReceiptError("Enter a valid TokenCraft request ID."); return; }
        setReceiptError("");
        selectProvider(value);
      }}>
        <label className="block w-full max-w-sm font-medium">Provider batch request ID
          <Input value={receiptInput} maxLength={30} placeholder="req_…" spellCheck={false} className="mt-1 font-mono"
            onChange={(event) => { setReceiptInput(event.target.value); setReceiptError(""); }} />
        </label>
        <Button type="submit" size="sm" variant="outline">Open provider receipt</Button>
        {receiptError && <p role="alert" className="basis-full text-rose-600 dark:text-rose-300">{receiptError}</p>}
      </form>
    </details>
    {nativeReceipt && (providerBatchId.test(nativeReceipt)
      ? <ProviderBatchDetails key={nativeReceipt} scope={scope} clientRef={clientRef} id={nativeReceipt} />
      : <Card className="p-4"><p role="alert" className="text-sm text-muted">The provider batch request ID is invalid.</p></Card>)}
    <div className="grid min-w-0 items-start gap-4 xl:grid-cols-[minmax(15rem,2fr)_minmax(0,3fr)]">
      <Card className="min-w-0 overflow-hidden">
        <h3 className="flex items-center gap-2 border-b border-border px-4 py-3 font-semibold"><Layers3 className="h-4 w-4 text-brand" aria-hidden /> TokenCraft batch history</h3>
        {error && <p role="alert" className="p-4 text-sm text-rose-600 dark:text-rose-300">{error}</p>}
        {!list && !error && <p role="status" className="p-4 text-sm text-muted">Loading batches…</p>}
        {list && !list.batches.length && <p className="p-4 text-sm text-muted">No chat batches in this scope.</p>}
        {!!list?.batches.length && <ul className="divide-y divide-border">
          {list.batches.map((batch) => <li key={batch.id}>
            <button type="button" aria-pressed={batch.id === batchId} onClick={() => select(batch.id)}
              className="block w-full space-y-1 px-4 py-3 text-left hover:bg-surface2 aria-pressed:bg-brand/10">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <span className="font-semibold">{batch.item_count} {batch.item_count === 1 ? "request" : "requests"}</span>
                <Badge tone={batch.status === "in_progress" ? "brand" : "muted"}>{batchStatus[batch.status]}</Badge>
              </div>
              <p className="break-all font-mono text-xs text-muted">{batch.id}</p>
              {batch.evaluation_suite && <p className="wrap-anywhere text-xs text-muted">
                {batch.evaluation_suite.slug} · revision {batch.evaluation_suite.revision}
              </p>}
              <p className="text-xs text-muted">{progressText(batch.progress)}</p>
            </button>
          </li>)}
        </ul>}
        {(before || list?.next_cursor) && <div className="flex flex-wrap gap-2 border-t border-border p-3">
          {before && <Button type="button" size="sm" variant="outline" onClick={() => {
            setList(undefined);
            setCursors((pages) => pages.slice(0, -1));
          }}><ChevronLeft className="h-4 w-4" aria-hidden /> Newer</Button>}
          {list?.next_cursor && <Button type="button" size="sm" variant="outline" onClick={() => {
            const cursor = list.next_cursor;
            if (cursor && cursor !== before) { setList(undefined); setCursors((pages) => [...pages, cursor]); }
          }}>Older <ChevronRight className="h-4 w-4" aria-hidden /></Button>}
        </div>}
      </Card>
      {batchId && (batchIdPattern.test(batchId)
        ? <BatchDetails key={batchId} id={batchId} scope={scope} clientRef={clientRef} canManage={canManage}
          revision={revision} backoff={backoff} onObserved={updateSummary} onChange={refresh} />
        : <Card className="p-4"><p role="alert" className="text-sm text-muted">The batch ID is invalid.</p></Card>)}
    </div>
  </div>;
}

function BatchDetails({ scope, clientRef, id, canManage, revision, backoff, onObserved, onChange }: {
  scope: ProjectScope; clientRef: string; id: string; canManage: boolean; revision: number;
  backoff: GatewayReadBackoff; onObserved: (batch: ChatBatchSummary) => void; onChange: () => void;
}) {
  const [batch, setBatch] = useState<ChatBatch>();
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const [downloadError, setDownloadError] = useState("");
  const [downloading, setDownloading] = useState(false);
  const write = useRef<AbortController | undefined>(undefined);
  const download = useRef<AbortController | undefined>(undefined);
  useEffect(() => () => { write.current?.abort(); download.current?.abort(); }, []);

  useEffect(() => {
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    async function poll() {
      try {
        const result = await chatBatchesApi.detail(scope, id, clientRef, backoff, controller.signal);
        if (controller.signal.aborted) return;
        if (result.id !== id) throw new Error("Batch receipt mismatch");
        if (!write.current) {
          setBatch(result);
          onObserved(result);
          setError("");
        }
        if (result.status !== "completed") timer = setTimeout(poll, 4_000);
      } catch (failure) {
        if (!controller.signal.aborted) setError(errorMessage(failure));
      }
    }
    void poll();
    return () => { controller.abort(); clearTimeout(timer); };
  }, [backoff, clientRef, id, onObserved, revision, scope]);

  async function cancel() {
    if (write.current || !window.confirm("Cancel the queued requests in this batch?")) return;
    const controller = new AbortController();
    write.current = controller;
    const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(15_000)]);
    setBusy(true);
    setError("");
    try {
      const result = await chatBatchesApi.cancel(scope, id, clientRef, signal);
      signal.throwIfAborted();
      if (result.id !== id) throw new Error("Batch receipt mismatch");
      setBatch(result);
      onObserved(result);
      onChange();
    } catch (failure) {
      if (!controller.signal.aborted) setError(errorMessage(failure));
    } finally {
      write.current = undefined;
      if (!controller.signal.aborted) setBusy(false);
    }
  }

  async function downloadResults() {
    if (batch?.status !== "completed" || download.current) return;
    const controller = new AbortController();
    download.current = controller;
    setDownloadError("");
    setDownloading(true);
    try {
      const blob = await chatBatchResults(scope, id, clientRef, backoff, controller.signal);
      controller.signal.throwIfAborted();
      downloadBlob(blob, `tokencraft-${id}-results.jsonl`);
    } catch (failure) {
      if (!controller.signal.aborted) setDownloadError(errorMessage(failure));
    } finally {
      download.current = undefined;
      if (!controller.signal.aborted) setDownloading(false);
    }
  }

  return <Card className="min-w-0 overflow-hidden">
    <div className="flex flex-wrap items-start justify-between gap-3 border-b border-border p-4">
      <div className="min-w-0">
        <h3 className="font-semibold">Batch details</h3>
        <p className="mt-1 break-all font-mono text-xs text-muted">{id}</p>
        {batch && <p className="mt-1 text-xs text-muted">{formatDate.format(new Date(batch.created_at))} · {batchStatus[batch.status]}</p>}
        {batch?.evaluation_suite && <p className="mt-1 wrap-anywhere text-xs text-muted">
          Verified evaluation suite <code>{batch.evaluation_suite.slug}</code> · revision {batch.evaluation_suite.revision}
        </p>}
      </div>
      {canManage && batch?.status === "in_progress" && batch.items.some(({ can_cancel }) => can_cancel) && (
        <Button type="button" size="sm" variant="outline" disabled={busy} onClick={() => void cancel()}>Cancel queued requests</Button>
      )}
      {batch?.status === "completed" && <Button type="button" size="sm" variant="outline" disabled={downloading}
        onClick={() => void downloadResults()}>
        <Download className="h-4 w-4" aria-hidden /> {downloading ? "Gathering results…" : "Download results JSONL"}
      </Button>}
    </div>
    {error && <p role="alert" className="p-4 text-sm text-rose-600 dark:text-rose-300">{error}</p>}
    {downloadError && <p role="alert" className="p-4 text-sm text-rose-600 dark:text-rose-300">{downloadError}</p>}
    {!batch && !error && <p role="status" className="p-4 text-sm text-muted">Loading batch details…</p>}
    {batch && <>
      <p role="status" className="border-b border-border px-4 py-3 text-sm text-muted">{progressText(batch.progress)}</p>
      <ul className="divide-y divide-border" aria-label="Batch requests">
        {batch.items.map((item) => <BatchRow key={item.ordinal} item={item} scope={scope} />)}
      </ul>
    </>}
  </Card>;
}

function BatchRow({ item, scope }: { item: ChatBatch["items"][number]; scope: ProjectScope }) {
  const request = item.request_id;
  const status = item.status === "submitting" ? "Submitting" : !request && item.error_code ? "Admission failed" : statusNames[item.status];
  return <li className="flex flex-wrap items-start justify-between gap-2 px-4 py-3 text-sm">
    <div className="min-w-0"><p className="break-all font-medium">{item.custom_id}</p>
      <p className="break-all text-xs text-muted">{status}{item.error_code && ` · ${item.error_code.replaceAll("_", " ")}`}</p></div>
    {request && <Link className="inline-flex items-center gap-1 font-medium text-brand hover:underline"
      to={`${withProject(`/dashboard/${scope.account_id}/requests`, scope.project_id)}&${new URLSearchParams({ request_id: request })}`}>
      Open request <ArrowUpRight className="h-3 w-3" aria-hidden />
    </Link>}
  </li>;
}
