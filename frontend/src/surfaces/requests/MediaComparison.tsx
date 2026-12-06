import { useCallback, useEffect, useRef, useState, type FormEvent } from "react";
import { Columns3, Plus, RefreshCw } from "lucide-react";
import { Button, Card, Input, Select } from "@/components/ui";
import { useAuth } from "@/lib/auth";
import { scheduleDeadline } from "@/lib/deadline";
import { errorMessage, isProviderId, readGatewayWithBackoff, withProject, type GatewayReadBackoff, type ProjectScope } from "@/lib/gateway";
import { useOrg } from "@/lib/org";
import { useScopedPolling } from "@/lib/useScopedPolling";
import { providerLabel } from "@/surfaces/comparison/api";
import { useDeadlineClock } from "@/surfaces/comparison/QuoteExpiry";
import { ProjectStatus, useProject } from "@/surfaces/projects/ProjectScope";
import { MediaBlindReview } from "./MediaBlindReview";
import { MediaComparisonCard } from "./MediaComparisonCard";
import { shuffledReceipts } from "./mediaBlindReviewApi";
import { eventAt, listMediaHistory, mediaComparisonStorageKey, mediaKind, mediaKinds, mediaMetrics, modelOf, readMediaPrompt, readMediaRun, receiptId,
  type MediaKind, type MediaReceipt, type MediaRun } from "./mediaComparisonApi";
import { catalogModelName } from "./modelOptions";

const selectionLimit = 4;
const sorts = { selection: "Selection order", elapsed: "Fastest end-to-end time", estimate: "Lowest quoted estimate",
  reported: "Lowest provider-reported cost", settled: "Lowest supplier-settled cost" } as const;
type Sort = keyof typeof sorts;
type ObservedRun = { data?: MediaRun; error?: string; failureStatus?: number; loading: boolean; refresh: () => void };
const shortDate = new Intl.DateTimeFormat(undefined, { dateStyle: "medium", timeStyle: "short" });
const labelClass = "block min-w-0 space-y-1.5 text-xs font-medium";

function selectionFrom(storageKey?: string) {
  if (!storageKey) return [];
  try {
    const stored = sessionStorage.getItem(storageKey) ?? "[]";
    if (stored.length > 256) return [];
    const value: unknown = JSON.parse(stored);
    if (!Array.isArray(value)) return [];
    return [...new Set(value.filter((id): id is string => typeof id === "string" && receiptId.test(id)))].slice(0, selectionLimit);
  } catch { return []; }
}

function ReceiptObserver({ scope, id, client, onRead }: {
  scope: ProjectScope; id: string; client: string | null; onRead: (id: string, result: ObservedRun) => void;
}) {
  const read = useCallback((target: ProjectScope, request: string, signal: AbortSignal, validator: string | null, previous?: MediaRun) =>
    readMediaRun(target, client, request, signal, validator, previous), [client]);
  const current = useScopedPolling(scope, id, read, { timeoutMessage: "Timed out reading the media receipt." });
  const { data, error, failureStatus, loading, refresh } = current;
  const refreshRef = useRef(refresh);
  refreshRef.current = refresh;
  useEffect(() => { onRead(id, { data, error, failureStatus, loading, refresh: () => refreshRef.current() }); },
    [data, error, failureStatus, id, loading, onRead]);
  return null;
}

function sorted(ids: string[], observations: Record<string, ObservedRun>, order: Sort) {
  if (order === "selection") return ids;
  function value(id: string): number | bigint | undefined {
    const receipt = observations[id]?.data?.receipt;
    if (!receipt) return;
    const evidence = mediaMetrics(receipt)[order as Exclude<Sort, "selection">];
    return typeof evidence === "string" ? BigInt(evidence) : evidence;
  }
  return [...ids].sort((a, b) => {
    const first = value(a), second = value(b);
    if (first === undefined) return second === undefined ? 0 : 1;
    if (second === undefined) return -1;
    return first < second ? -1 : first > second ? 1 : 0;
  });
}

function PromptCheck({ scope, rows, count }: { scope: ProjectScope; rows: MediaRun[]; count: number }) {
  const [observed, setObserved] = useState<{ id: string; text: string; deadline: number }[]>();
  const [checking, setChecking] = useState(false);
  const active = useRef<AbortController | null>(null);
  const expiry = observed?.length ? Math.min(...observed.map(({ deadline }) => deadline)) : undefined;
  const known = observed?.filter(({ id, deadline }) => deadline > Date.now() && rows.some(({ receipt }) => receipt.id === id));
  const groupCount = new Set(known?.map(({ text }) => text)).size;
  const outcome = !known ? "" : groupCount > 1 ? "Retained prompt text differs."
    : known.length === count ? "Exact retained prompt text matches."
      : "Exact prompt matching is unavailable for some selected runs.";

  useEffect(() => () => active.current?.abort(), []);
  useEffect(() => { if (expiry) return scheduleDeadline(expiry, () => setObserved(undefined)); }, [expiry]);

  async function check() {
    if (active.current || rows.length < 2) return;
    const controller = new AbortController();
    const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(10_000)]);
    active.current = controller;
    setChecking(true);
    setObserved(undefined);
    try {
      const results = await Promise.allSettled(rows.map(async ({ receipt }) => {
        const result = await readMediaPrompt(scope, receipt.id, signal);
        return result && { ...result, id: receipt.id };
      }));
      if (!controller.signal.aborted) setObserved(results.flatMap((result) => result.status === "fulfilled" && result.value ? [result.value] : []));
    } finally {
      active.current = null;
      if (!controller.signal.aborted) setChecking(false);
    }
  }

  return <Card className="min-w-0 space-y-2 p-3 sm:p-4">
    <div className="flex flex-wrap items-center justify-between gap-2">
      <h3 className="text-sm font-semibold">Prompt comparison</h3>
      <Button type="button" size="sm" variant="outline" disabled={checking || rows.length < 2} onClick={() => void check()}>
        {checking ? "Checking retained prompts…" : "Check retained prompts"}
      </Button>
    </div>
    <p className="text-xs text-muted">This checks retained input text. Models, source assets, and output settings can differ.</p>
    {outcome && <p role="status" className="text-sm font-medium">{outcome}</p>}
    {known && known.length > 0 && <details className="text-sm">
      <summary className="cursor-pointer font-medium">Inspect retained prompt text</summary>
      <div className="mt-2 grid min-w-0 gap-2 md:grid-cols-2">
        {known.map(({ id, text }) => <div key={id} className="min-w-0 space-y-1 border border-border bg-surface2 p-3">
          <p className="wrap-anywhere font-mono text-xs text-muted">{id}</p>
          <p className="whitespace-pre-wrap wrap-anywhere">{text}</p>
        </div>)}
      </div>
    </details>}
  </Card>;
}

export default function MediaComparison() {
  const { scope, project } = useProject();
  const { user, signOutStatus } = useAuth();
  const { withScope } = useOrg();
  if (!scope || !project) return <ProjectStatus />;
  if (project.role === "billing_viewer") return <p className="text-sm text-muted">Your billing viewer role can read usage for this project.</p>;
  if (signOutStatus) return <p className="text-sm text-muted">Resolve sign-out to use Media comparison.</p>;
  const identity = JSON.stringify([user?.id, scope.account_id, scope.project_id, project.client_ref]);
  return <Workspace key={JSON.stringify([identity, project.role])} scope={scope} client={project.client_ref} history={withProject(withScope("/requests"), scope.project_id)}
    storageKey={user?.id ? mediaComparisonStorageKey(user.id, scope, project.client_ref) : undefined} />;
}

function Workspace({ scope, client, history, storageKey }: { scope: ProjectScope; client: string | null; history: string; storageKey?: string }) {
  const [selection, setSelection] = useState(() => selectionFrom(storageKey));
  const [observations, setObservations] = useState<Record<string, ObservedRun>>({});
  const [order, setOrder] = useState<Sort>("selection");
  const [kind, setKind] = useState<MediaKind | "">("");
  const [filters, setFilters] = useState({ provider: "", model: "" });
  const [page, setPage] = useState<string[]>([]);
  const [revision, setRevision] = useState(0);
  const [observed, setObserved] = useState<{ key: string; rows?: MediaReceipt[]; next?: string | null; issue?: string }>();
  const [receiptIssue, setReceiptIssue] = useState("");
  const [filterIssue, setFilterIssue] = useState("");
  const [round, setRound] = useState<string[]>();
  const startBlindReview = useRef<HTMLButtonElement>(null);
  const backoff = useRef<GatewayReadBackoff["current"]>(undefined);
  const after = page.at(-1);
  const key = JSON.stringify([filters, after, revision]);
  const current = observed?.key === key ? observed : undefined;
  const visible = current?.rows?.filter((row) => !kind || mediaKind(row) === kind);
  const displayed = sorted(selection, observations, order);
  const verifiedReceipts = selection.flatMap((id) => observations[id]?.data ? [observations[id].data] : []);
  const selected = selection.map((id) => observations[id]);
  const now = useDeadlineClock(verifiedReceipts.map(({ media }) => media && new Date(media.deadline).toISOString()));
  const blindIssue = selected.some((observation) => observation?.error && !observation.data)
    ? "A selected receipt could not be read in this scope. Retry it or remove it to start a blind round."
    : verifiedReceipts.some((run) => run.kind !== "image")
      ? "Blind review supports images. Remove video or audio runs to start a round."
      : verifiedReceipts.some(({ media, archiveAvailable }) => !archiveAvailable && (!media || media.deadline <= now))
        ? "A selected image is no longer retained or has expired. Replace it to start a round."
        : verifiedReceipts.length !== selection.length ? "Checking selected image receipts…" : "";

  useEffect(() => {
    if (!storageKey) return;
    try {
      if (selection.length) sessionStorage.setItem(storageKey, JSON.stringify(selection));
      else sessionStorage.removeItem(storageKey);
    } catch { /* The selection remains usable for the current visit. */ }
  }, [selection, storageKey]);

  useEffect(() => {
    if (round) return;
    const controller = new AbortController();
    const timeout = AbortSignal.timeout(10_000);
    const signal = AbortSignal.any([controller.signal, timeout]);
    const get = () => listMediaHistory(scope, client, { ...filters, after }, signal);
    void readGatewayWithBackoff(get, { signal, backoff, expiresAt: performance.now() + 10_000 }).then((result) => {
      signal.throwIfAborted();
      setObserved({ key, ...result });
    }).catch((failure) => {
      if (!controller.signal.aborted) setObserved({ key, issue: timeout.aborted ? "Timed out reading recent media receipts." : errorMessage(failure) });
    });
    return () => controller.abort();
  }, [after, client, filters, key, round, scope]);

  const remember = useCallback((id: string, result: ObservedRun) => setObservations((previous) => ({ ...previous, [id]: result })), []);

  function add(id: string) {
    if (selection.includes(id) || selection.length >= selectionLimit) return;
    setSelection((previous) => previous.includes(id) || previous.length >= selectionLimit ? previous : [...previous, id]);
    setReceiptIssue("");
  }

  function remove(id: string) {
    setSelection((previous) => previous.filter((value) => value !== id));
    setObservations((previous) => { const next = { ...previous }; delete next[id]; return next; });
  }

  function open(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const id = String(new FormData(event.currentTarget).get("receipt") ?? "").trim();
    if (!receiptId.test(id)) { setReceiptIssue("Enter a valid request receipt ID."); return; }
    if (selection.includes(id)) { setReceiptIssue("That receipt is already selected."); return; }
    add(id);
    event.currentTarget.reset();
  }

  function apply(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const data = new FormData(event.currentTarget);
    const provider = String(data.get("provider") ?? "").trim();
    const model = String(data.get("model") ?? "").trim();
    if (provider && !isProviderId(provider)) { setFilterIssue("Enter a lowercase gateway provider ID."); return; }
    setFilterIssue("");
    setPage([]);
    setFilters({ provider, model });
  }

  return <section aria-label="Media comparison workspace" className="space-y-4">
    {selection.map((id) => <ReceiptObserver key={id} scope={scope} id={id} client={client} onRead={remember} />)}
    {round ? <MediaBlindReview scope={scope} client={client} order={round} observations={observations} history={history} onClose={() => {
      setRound(undefined);
      requestAnimationFrame(() => startBlindReview.current?.focus());
    }} /> : <>
    <div className="flex flex-wrap items-start justify-between gap-3">
      <div className="space-y-1">
        <h2 className="flex items-center gap-2 font-display text-xl font-semibold"><Columns3 className="size-5 text-brand" aria-hidden /> Media comparison</h2>
        <p className="text-sm text-muted">Inspect up to four retained image, video, or audio outputs from this project.</p>
      </div>
      {selection.length > 0 && <label className={`${labelClass} w-full max-w-xs`}>Sort selected runs
        <Select aria-label="Sort selected runs" value={order} onValueChange={(value) => { if (Object.hasOwn(sorts, value)) setOrder(value as Sort); }}>
          {Object.entries(sorts).map(([value, label]) => <option key={value} value={value}>{label}</option>)}
        </Select>
      </label>}
    </div>
    {selection.length > 0 && <>
      {selection.length >= 2 && <Card className="flex flex-wrap items-center justify-between gap-2 p-3 sm:p-4">
        <p className="max-w-prose text-sm text-muted">{blindIssue || "Rank one verified image per receipt with model, provider, and cost information hidden until reveal."}</p>
        <Button ref={startBlindReview} type="button" size="sm" variant="outline" disabled={Boolean(blindIssue)}
          onClick={() => { if (!blindIssue && selection.length >= 2) setRound(shuffledReceipts(selection)); }}>Start blind review</Button>
      </Card>}
      <div aria-label="Selected media runs" className="grid min-w-0 gap-3 md:grid-cols-2">
        {displayed.map((id) => <MediaComparisonCard key={id} scope={scope} history={history} id={id}
          run={observations[id]?.data} issue={observations[id]?.error} loading={observations[id]?.loading ?? true}
          onRetry={observations[id]?.refresh} onRemove={() => remove(id)} />)}
      </div>
      {selection.length >= 2 && <PromptCheck key={selection.join(":")} scope={scope} rows={verifiedReceipts} count={selection.length} />}
    </>}
    <Card className="min-w-0 space-y-3 p-4 sm:p-5">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h3 className="font-semibold">Add runs to compare</h3>
        {selection.length > 0 && <Button type="button" size="sm" variant="ghost" onClick={() => { setSelection([]); setObservations({}); }}>Clear selection</Button>}
      </div>
      <form aria-label="Add a receipt by ID" onSubmit={open} className="flex flex-wrap items-end gap-2">
        <label className={`${labelClass} w-full max-w-xs`}>Request receipt ID<Input name="receipt" placeholder="req_…" maxLength={30} required disabled={selection.length >= selectionLimit} /></label>
        <Button type="submit" size="sm" variant="outline" disabled={selection.length >= selectionLimit}><Plus className="size-4" aria-hidden /> Add receipt</Button>
      </form>
      {receiptIssue && <p className="text-sm text-muted" role="alert">{receiptIssue}</p>}
      {selection.length >= selectionLimit && <p className="text-xs text-muted">Four runs selected. Remove a run to add another.</p>}
      <form onSubmit={apply} aria-label="Filter recent media" className="grid items-end gap-2 border-t border-border pt-3 sm:grid-cols-2 xl:grid-cols-4">
        <label className={labelClass}>Model ID<Input name="model" maxLength={64} placeholder="All models" /></label>
        <label className={labelClass}>Gateway provider<Input name="provider" maxLength={64} placeholder="All providers" /></label>
        <label className={labelClass}>Media type on this page<Select value={kind} onValueChange={(value) => { if (!value || Object.hasOwn(mediaKinds, value)) setKind(value as MediaKind | ""); }}>
          <option value="">All media</option>{Object.entries(mediaKinds).map(([value, label]) => <option value={value} key={value}>{label}</option>)}
        </Select></label>
        <Button type="submit" size="sm" variant="outline" className="justify-self-start">Apply model and provider filters</Button>
      </form>
      {filterIssue && <p className="text-sm text-muted" role="alert">{filterIssue}</p>}
      {!current ? <p className="text-sm text-muted" role="status">Loading recent receipts…</p>
        : current.issue ? <p className="text-sm text-muted" role="alert">{current.issue}</p>
          : visible?.length ? <ul aria-label="Recent media receipts" className="space-y-1">
            {visible.map((row) => {
              const model = modelOf(row);
              const accepted = eventAt(row, "accepted");
              const selected = selection.includes(row.id);
              return <li key={row.id} className="flex min-w-0 flex-wrap items-center justify-between gap-2 border border-border px-3 py-2 text-sm">
                <div className="min-w-0"><p className="wrap-anywhere font-medium">{catalogModelName(model) ?? model}</p>
                  <p className="wrap-anywhere text-xs text-muted">{providerLabel(row.provider)}{accepted && Number.isFinite(Date.parse(accepted)) && ` · ${shortDate.format(new Date(accepted))}`} · {row.id}</p></div>
                <Button type="button" size="sm" variant="outline" aria-label={`${selected ? "Selected" : "Compare"} ${row.id}`}
                  disabled={selected || selection.length >= selectionLimit} onClick={() => add(row.id)}>{selected ? "Selected" : "Compare"}</Button>
              </li>;
            })}
          </ul> : <p className="text-sm text-muted">No matching media receipts on this page.</p>}
      <div className="flex flex-wrap items-center gap-2">
        <Button type="button" size="sm" variant="outline" disabled={!page.length || !current} onClick={() => setPage((value) => value.slice(0, -1))}>Newer</Button>
        <span className="text-xs text-muted">Page {page.length + 1}</span>
        <Button type="button" size="sm" variant="outline" disabled={!current?.next} onClick={() => { if (current?.next) setPage([...page, current.next]); }}>Older</Button>
        <Button type="button" size="sm" variant="ghost" disabled={!current} onClick={() => setRevision((value) => value + 1)}><RefreshCw className="size-4" aria-hidden /> Refresh receipts</Button>
      </div>
    </Card>
    </>}
  </section>;
}
