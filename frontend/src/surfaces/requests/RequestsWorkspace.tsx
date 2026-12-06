import { useLayoutEffect, useId, useRef, useState, type ReactNode } from "react";
import { Link } from "react-router-dom";
import { ArrowLeft, ArrowLeftRight, Bookmark, Link2, ChevronDown, ChevronLeft, ChevronRight, Clock, Columns3, List, Radio, RefreshCw, SlidersHorizontal, Sparkles, X } from "lucide-react";
import { Badge, Button, buttonClass, Card, Checkbox } from "@/components/ui";
import { useAuth } from "@/lib/auth";
import { historyKeyFilters } from "@/lib/keyAttribution";
import { useOrg } from "@/lib/org";
import { formatNanoUsd, formatProviderCharge, providerLabel, type HistoryFilters, type Trace } from "@/surfaces/comparison/api";
import { costStateNames, RequestHistoryFilters, statusNames } from "@/surfaces/comparison/RequestHistoryFilters";
import { fundingLabel } from "@/surfaces/providers/consumerApi";
import { useProject } from "@/surfaces/projects/ProjectScope";
import { CopyRequestId } from "./CopyRequestId";
import { diagnosticNames, shiftDate, validDate } from "./historyDiagnostics";
import type { useRequestHistory } from "./useRequestHistory";
import { RequestHistoryError } from "./RequestHistoryError";
import { RequestFilterChat } from "./RequestFilterChat";
import { RequestSavedViews } from "./RequestSavedViews";
import { RequestActivityChart } from "./RequestActivityChart";
import { requestCost, requestCostLabels } from "./requestCost";
import { catalogModelName } from "./modelOptions";
import { durationLabel } from "./traceTiming";
import { comparisonReceiptId, comparisonUrl } from "./requestComparisonData";
import "./requests-workspace.css";

const shortTime = new Intl.DateTimeFormat(undefined, { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" });

const unavailable = <span className="text-muted"><span aria-hidden>—</span><span className="sr-only">Unavailable</span></span>;

function historyTime(value?: string) {
  if (!value || !Number.isFinite(Date.parse(value))) return null;
  return <time dateTime={value} title={value}>{shortTime.format(new Date(value))}</time>;
}

function attribution(value?: string | null) {
  return value ? <span className="block max-w-36 truncate" title={value}>{value}</span> : unavailable;
}

function resultObserved(row: Trace) {
  const upstream = row.upstream;
  const observed = upstream && "result_observed_at" in upstream && typeof upstream.result_observed_at === "string"
    ? upstream.result_observed_at : undefined;
  const time = historyTime(observed);
  if (!time || !observed) return unavailable;
  const elapsed = Date.parse(observed) - Date.parse(row.created_at);
  return <>{time}{Number.isFinite(elapsed) && elapsed >= 0 && (
    <span className="mt-0.5 block whitespace-nowrap text-muted" title="Includes gateway queue and provider polling">
      {durationLabel(elapsed)} from admission
    </span>
  )}</>;
}

function costCell(row: Trace) {
  const cost = requestCost(row);
  return <>
    <span className="font-mono tabular-nums">{cost.amount != null ? formatNanoUsd(cost.amount) : unavailable}</span>
    {cost.amount != null && <span className="mt-0.5 block text-muted">{requestCostLabels[cost.state]}</span>}
  </>;
}

const requestColumns = [
  { id: "provider", label: "Provider", render: (row: Trace) => providerLabel(row.provider) },
  { id: "created", label: "Created", render: (row: Trace) => historyTime(row.created_at) ?? unavailable },
  { id: "cost", label: "Cost (USD)", render: costCell },
  { id: "input", label: "Provider input tokens", render: (row: Trace) => row.upstream?.input_tokens?.toLocaleString() ?? unavailable },
  { id: "output", label: "Provider output tokens", render: (row: Trace) => row.upstream?.output_tokens?.toLocaleString() ?? unavailable },
  { id: "reasoning", label: "Reasoning tokens", render: (row: Trace) => row.upstream?.reasoning_tokens?.toLocaleString() ?? unavailable },
  { id: "cached", label: "Cached input tokens", render: (row: Trace) => row.upstream?.cached_input_tokens?.toLocaleString() ?? unavailable },
  { id: "observed", label: "Result observed", render: resultObserved },
  { id: "charge", label: "Provider charge", render: (row: Trace) => row.upstream?.provider_charge
    ? formatProviderCharge(row.upstream.provider_charge) : unavailable },
  { id: "app", label: "App reference", render: (row: Trace) => attribution(row.app_ref) },
  { id: "client", label: "Client reference", render: (row: Trace) => attribution(row.client_ref) },
  { id: "apiKey", label: "API key reference", render: (row: Trace) => attribution(row.api_key_ref) },
] as const;

type ColumnId = typeof requestColumns[number]["id"];
const defaultColumns: readonly ColumnId[] = ["provider", "created", "cost"];

function readColumns(key: string | null): readonly ColumnId[] {
  if (!key) return defaultColumns;
  try {
    const stored = localStorage.getItem(key);
    if (!stored || stored.length > 512) return defaultColumns;
    const values: unknown = JSON.parse(stored);
    if (Array.isArray(values)) {
      const known = requestColumns.map(({ id }) => id).filter(id => values.includes(id));
      if (!values.length || known.length > 0) return known;
    }
  } catch {
    // The history table still works when the browser blocks storage.
  }
  return defaultColumns;
}

function filterChips(filters: HistoryFilters) {
  const chips: { label: string; keys: (keyof HistoryFilters)[] }[] = [];
  const { status, diagnostic, provider, model, from, to, client_ref, app_ref, trace_id, cost_state } = filters;
  if (status) chips.push({ label: statusNames[status] ?? status, keys: ["status"] });
  if (diagnostic) chips.push({ label: diagnosticNames[diagnostic], keys: ["diagnostic"] });
  if (from || to) {
    const end = to && validDate(to) ? shiftDate(to, -1) : to;
    chips.push({ label: from === end ? `${from} UTC` : `${from ?? "…"} – ${end ?? "…"} UTC`, keys: ["from", "to"] });
  }
  if (provider) chips.push({ label: providerLabel(provider), keys: ["provider"] });
  if (model) chips.push({ label: `${filters.exact_model ? "Exact model" : "Model"} · ${model}`, keys: ["model", "exact_model"] });
  if (client_ref || filters.client_unattributed) chips.push({ label: client_ref ? `Client · ${client_ref}` : "Unattributed clients", keys: ["client_ref", "client_unattributed"] });
  if (app_ref || filters.app_unattributed) chips.push({ label: app_ref ? `App · ${app_ref}` : "Unattributed apps", keys: ["app_ref", "app_unattributed"] });
  if (filters.api_key_ref || filters.api_key_unattributed) chips.push({ label: filters.api_key_ref ? `API key · ${filters.api_key_ref}` : "No API key", keys: ["api_key_ref", "api_key_unattributed"] });
  if (filters.credential_id) chips.push({ label: `Credential · ${filters.credential_id}`, keys: ["credential_id"] });
  if (trace_id) chips.push({ label: `Trace · ${trace_id}`, keys: ["trace_id"] });
  if (cost_state) chips.push({ label: costStateNames[cost_state] ?? cost_state, keys: ["cost_state"] });
  return chips;
}

const quickViews = [
  { label: "All", status: undefined, diagnostic: undefined },
  { label: "Failed", status: "failed", diagnostic: undefined },
  { label: "Warnings", status: undefined, diagnostic: "warnings" },
  { label: "Unconfirmed", status: "awaiting_reconciliation", diagnostic: undefined },
] as const;

const statusTone = {
  queued: "muted",
  running: "brand",
  succeeded: "green",
  canceled: "muted",
  failed: "red",
  awaiting_reconciliation: "amber",
} as const;

export function RequestsWorkspace({
  lookup, trace, requestId, filters, boundClient, requestHistory, keyAttribution, onApply, onOpen, onClose,
}: {
  lookup: ReactNode; trace: ReactNode; requestId: string | null;
  filters: HistoryFilters; boundClient?: string | null; requestHistory: ReturnType<typeof useRequestHistory>;
  keyAttribution: boolean;
  onApply: (filters: HistoryFilters) => void;
  onOpen: (id: string) => void; onClose: () => void;
}) {
  const { history, rows, loading, error, page, hasOlder, hasNewer } = requestHistory;
  const { user } = useAuth();
  const { withScope } = useOrg();
  const { scope } = useProject();
  const preferenceScope = user?.id && scope ? JSON.stringify([user.id, scope.account_id, scope.project_id, boundClient ?? null]) : null;
  const viewScope = preferenceScope && `tokencraft:request-views:v1:${preferenceScope}`;
  const columnScope = preferenceScope && `tokencraft:request-columns:v1:${preferenceScope}`;
  const historyId = useId();
  const filtersId = useId();
  const chatId = useId();
  const viewsId = useId();
  const columnsId = useId();
  const comparisonId = useId();
  const [collapsed, setCollapsed] = useState(false);
  const [mobileHistory, setMobileHistory] = useState(false);
  const [copyStatus, setCopyStatus] = useState("");
  const [histogramRevision, setHistogramRevision] = useState(0);
  const [panel, setPanel] = useState<"filters" | "chat" | "views" | "columns" | null>(null);
  const [columnChoice, setColumnChoice] = useState(() => ({ scope: columnScope, ids: readColumns(columnScope), temporary: false }));
  const [comparison, setComparison] = useState<{ scope: string | null; active: boolean; selected: Pick<Trace, "id" | "client_ref">[] }>(
    { scope: null, active: false, selected: [] },
  );
  const comparing = Boolean(preferenceScope) && comparison.scope === preferenceScope && comparison.active && !requestId;
  const selectedReceipts = comparing ? comparison.selected : [];
  const chosen = columnChoice.scope === columnScope ? columnChoice.ids : defaultColumns;
  const available = requestColumns.filter(({ id }) => id !== "apiKey" || keyAttribution);
  const columns = available.filter(({ id }) => chosen.includes(id));
  const wideTable = columns.some(({ id }) => !defaultColumns.includes(id));
  const filterButton = useRef<HTMLButtonElement>(null);
  const viewsButton = useRef<HTMLButtonElement>(null);
  const columnsButton = useRef<HTMLButtonElement>(null);
  const historyTitle = useRef<HTMLHeadingElement>(null);
  const traceTitle = useRef<HTMLHeadingElement>(null);
  const historyScroll = useRef<number | null>(null);
  const previousRequest = useRef<string | null>(null);
  const chips = filterChips(filters);
  const paginated = page > 1 || Boolean(history?.next_after);

  useLayoutEffect(() => {
    setComparison({ scope: preferenceScope, active: false, selected: [] });
  }, [preferenceScope]);

  useLayoutEffect(() => {
    function sync() {
      setColumnChoice({ scope: columnScope, ids: readColumns(columnScope), temporary: false });
    }
    function onStorage(event: StorageEvent) {
      if (event.key === columnScope || event.key === null) sync();
    }
    sync();
    if (!columnScope) return;
    window.addEventListener("storage", onStorage);
    return () => window.removeEventListener("storage", onStorage);
  }, [columnScope]);

  useLayoutEffect(() => {
    setCopyStatus("");
    if (requestId) {
      setMobileHistory(false);
      traceTitle.current?.focus({ preventScroll: true });
      if (previousRequest.current === null) traceTitle.current?.scrollIntoView({ block: "nearest" });
    } else if (previousRequest.current) {
      const results = historyTitle.current?.closest("section");
      const button = results?.querySelector<HTMLButtonElement>(`button[data-request-id="${CSS.escape(previousRequest.current)}"]`);
      (button ?? historyTitle.current)?.focus({ preventScroll: true });
      if (historyScroll.current !== null) {
        window.scrollTo({ top: historyScroll.current, behavior: "instant" });
        historyScroll.current = null;
      }
      (button ?? historyTitle.current)?.scrollIntoView({ block: "nearest" });
    }
    previousRequest.current = requestId;
  }, [requestId]);

  function togglePanel(next: "filters" | "chat" | "views" | "columns") {
    setPanel((current) => current === next ? null : next);
  }

  function changeColumns(ids: readonly ColumnId[], reset = false) {
    let temporary = !columnScope;
    try {
      if (columnScope) {
        if (reset) localStorage.removeItem(columnScope);
        else localStorage.setItem(columnScope, JSON.stringify(ids));
      }
    } catch {
      temporary = true;
    }
    setColumnChoice({ scope: columnScope, ids, temporary });
  }

  function open(id: string) {
    if (!requestId) historyScroll.current = window.scrollY;
    setMobileHistory(false);
    if (id === requestId) traceTitle.current?.focus({ preventScroll: true });
    onOpen(id);
  }

  return (
    <div className="tc-requests-workspace" data-trace={Boolean(requestId)}
      data-collapsed={collapsed} data-mobile-history={mobileHistory}>
      <section id={historyId} className="tc-requests-history" aria-label="Request history">
        <Card className="min-w-0">
          <div className="tc-requests-toolbar">
            <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
              <h2 ref={historyTitle} tabIndex={-1} className="mr-auto flex items-center gap-2 text-base font-semibold">
                <Clock className="h-4 w-4 text-brand" aria-hidden /> Request history
              </h2>
              <Button type="button" size="sm" variant="ghost" onClick={() => {
                requestHistory.refresh();
                setHistogramRevision((value) => value + 1);
              }} disabled={loading}
                aria-label="Refresh history" title="Refresh history" className="px-2">
                <RefreshCw className="h-4 w-4" aria-hidden />
              </Button>
              {requestId && <Button type="button" size="sm" variant="ghost" onClick={() => {
                setCollapsed(true);
                requestAnimationFrame(() => traceTitle.current?.focus({ preventScroll: true }));
              }}
                aria-label="Collapse history" aria-expanded={!collapsed} aria-controls={historyId} title="Collapse history"
                className="tc-requests-desktop px-2">
                <ChevronLeft className="h-4 w-4" aria-hidden />
              </Button>}
              {requestId && <Button type="button" size="sm" variant="outline" className="tc-requests-mobile"
                onClick={() => { setMobileHistory(false); requestAnimationFrame(() => traceTitle.current?.focus({ preventScroll: true })); }}>
                View trace <ChevronRight className="h-4 w-4" aria-hidden />
              </Button>}
            </div>
            {boundClient && <p className="break-all text-xs text-muted">Client <code>{boundClient}</code></p>}
            <div className="tc-requests-search">
              {lookup}
              <div className="flex flex-wrap gap-2">
                <Button ref={filterButton} type="button" size="sm" variant={panel === "filters" ? "secondary" : "outline"}
                  className="h-10 rounded-lg" aria-controls={filtersId} aria-expanded={panel === "filters"}
                  onClick={() => togglePanel("filters")}>
                  <SlidersHorizontal className="h-4 w-4" aria-hidden /> Filters
                  {chips.length > 0 && <span className="rounded bg-brand/10 px-1.5 text-xs text-brand">{chips.length}</span>}
                  <ChevronDown className={`h-3.5 w-3.5 ${panel === "filters" ? "rotate-180" : ""}`} aria-hidden />
                </Button>
                <Button type="button" size="sm" variant={panel === "chat" ? "secondary" : "outline"}
                  className="h-10 rounded-lg text-brand" aria-controls={chatId} aria-expanded={panel === "chat"}
                  onClick={() => togglePanel("chat")}>
                  <Sparkles className="h-4 w-4" aria-hidden /> Ask AI
                </Button>
                {viewScope && <Button ref={viewsButton} type="button" size="sm" variant={panel === "views" ? "secondary" : "outline"}
                  className="h-10 rounded-lg" aria-controls={viewsId} aria-expanded={panel === "views"}
                  onClick={() => togglePanel("views")}>
                  <Bookmark className="h-4 w-4" aria-hidden /> Saved views
                </Button>}
                {preferenceScope && !requestId && <Button type="button" size="sm" variant={comparing ? "secondary" : "outline"}
                  className="h-10 rounded-lg" aria-expanded={comparing} aria-controls={comparisonId}
                  onClick={() => setComparison({ scope: preferenceScope, active: !comparing, selected: [] })}>
                  <ArrowLeftRight className="h-4 w-4" aria-hidden /> Compare receipts
                </Button>}
                <Button ref={columnsButton} type="button" size="sm" variant={panel === "columns" ? "secondary" : "outline"}
                  className="tc-requests-wide h-10 rounded-lg" aria-controls={columnsId} aria-expanded={panel === "columns"}
                  onClick={() => togglePanel("columns")}>
                  <Columns3 className="h-4 w-4" aria-hidden /> Columns
                </Button>
              </div>
            </div>
            <div id={comparisonId} hidden={!comparing}>
              <div className="flex flex-wrap items-center gap-2 rounded-lg border border-border bg-surface2 px-3 py-2">
                <p className="mr-auto text-xs text-muted" role="status">
                  {selectedReceipts.length}/2 selected. Choose two requests with the same client attribution.
                </p>
                {selectedReceipts.map(({ id }, index) => <Button key={id} type="button" size="sm" variant="ghost"
                  aria-label={`Remove receipt ${index === 0 ? "A" : "B"} ${id}`}
                  onClick={() => setComparison(current => ({ ...current, selected: current.selected.filter(row => row.id !== id) }))}>
                  {index === 0 ? "A" : "B"} · <span className="font-mono">{id.slice(-6)}</span><X className="size-3" aria-hidden />
                </Button>)}
                {scope && selectedReceipts.length === 2 && <Link className={buttonClass({ size: "sm" })}
                  to={comparisonUrl(withScope("/requests/compare"), scope, [selectedReceipts[0].id, selectedReceipts[1].id])}>
                  Compare 2 receipts
                </Link>}
              </div>
            </div>
            <div id={filtersId} hidden={panel !== "filters"}>
              <RequestHistoryFilters embedded key={JSON.stringify(filters)} applied={filters} providers={rows.map((row) => row.provider)}
                boundClient={boundClient} keyAttribution={keyAttribution} onApply={(next) => {
                  onApply(next);
                  setPanel(null);
                  filterButton.current?.focus();
                }} />
            </div>
            <div id={chatId} hidden={panel !== "chat"}>
              <RequestFilterChat filters={filters} providers={rows.map((row) => row.provider)} onApply={onApply}
                describe={(value) => filterChips(value).map(({ label }) => label).join(" · ") || "All requests"} />
            </div>
            {viewScope && <div id={viewsId} hidden={panel !== "views"}>
              {panel === "views" && <RequestSavedViews key={viewScope} storageKey={viewScope} filters={filters}
                describe={(value) => filterChips(value).map(({ label }) => label).join(" · ") || "All requests"}
                onApply={(next) => {
                  onApply(next);
                  setPanel(null);
                  viewsButton.current?.focus();
                }} />}
            </div>}
            <div id={columnsId} className="tc-requests-wide" hidden={panel !== "columns"} onKeyDown={event => {
              if (event.key === "Escape") {
                setPanel(null);
                columnsButton.current?.focus();
              }
            }}>
              <fieldset className="tc-request-column-picker">
                <legend className="px-1 text-xs font-semibold">Visible columns</legend>
                <div className="tc-request-column-options">
                  {available.map(({ id, label }) => <label key={id} className="flex min-h-8 items-center gap-2 text-xs">
                    <Checkbox checked={chosen.includes(id)} onCheckedChange={checked => {
                      changeColumns(checked ? [...chosen, id] : chosen.filter(column => column !== id));
                    }} />
                    {label}
                  </label>)}
                </div>
                <div className="mt-2 flex flex-wrap items-center gap-2">
                  <Button type="button" variant="ghost" size="sm" onClick={() => {
                    changeColumns(defaultColumns, true);
                    setPanel(null);
                    columnsButton.current?.focus();
                  }}
                    disabled={chosen.length === defaultColumns.length && defaultColumns.every(id => chosen.includes(id))}>
                    Reset columns
                  </Button>
                  {columnChoice.temporary && <p role="status" className="text-xs text-muted">Column changes apply to this page only.</p>}
                </div>
              </fieldset>
            </div>
            <div className="flex flex-wrap items-center gap-1.5" role="group" aria-label="Quick views">
              {quickViews.map(({ label, status, diagnostic }) => {
                const selected = filters.status === status && filters.diagnostic === diagnostic;
                return <button type="button" key={label} aria-pressed={selected} className="tc-request-quick-view"
                  onClick={() => onApply({ ...filters, status, diagnostic })}>{label}</button>;
              })}
            </div>
            {chips.length > 0 && <div className="flex flex-wrap items-center gap-1.5" role="group" aria-label="Applied filters">
              {chips.map(({ label, keys }) => (
                <button type="button" key={keys[0]} title={`Remove ${label}`} aria-label={`Remove ${label}`}
                  className="tc-request-filter-chip" onClick={() => {
                    const next = { ...filters };
                    keys.forEach((key) => delete next[key]);
                    onApply(next);
                  }}>
                  <span className="truncate">{label}</span><X className="h-3 w-3 shrink-0" aria-hidden />
                </button>
              ))}
              <button type="button" className="px-1.5 py-1 text-xs text-muted hover:text-fg hover:underline"
                onClick={() => onApply({})}>Clear all</button>
            </div>}
          </div>
          <div className="tc-requests-results" aria-busy={loading}>
            {error && <div className="px-4 py-4">
              <RequestHistoryError error={error} showingPrevious={Boolean(history)} onRetry={requestHistory.refresh} />
            </div>}
            {scope && !requestId && history && (keyAttribution || !historyKeyFilters.some((key) => filters[key])) && (
              <RequestActivityChart scope={scope} filters={filters} boundClient={boundClient} revision={histogramRevision} onDay={(from) => {
                onApply({ ...filters, from, to: shiftDate(from, 1) });
                historyTitle.current?.focus({ preventScroll: true });
              }} />
            )}
            {rows.length ? (
              <div className="tc-requests-table-scroll" data-wide={wideTable}
                role={wideTable ? "region" : undefined} aria-label={wideTable ? "Request history table" : undefined}
                tabIndex={wideTable ? 0 : undefined}>
              <table className="tc-requests-table" data-wide={wideTable}>
                <thead><tr>
                  <th scope="col" data-column="request">Request</th>
                  <th scope="col" data-column="status">Status</th>
                  {columns.map(({ id, label }) => <th key={id} scope="col" data-column={id}
                    className={id === "cost" ? "tc-requests-cost" : "tc-requests-wide"}>{label}</th>)}
                  <th scope="col" data-column="copy"><span className="sr-only">{comparing ? "Compare or copy" : "Copy"}</span></th>
                </tr></thead>
                <tbody>
                  {rows.map((item) => {
                    const time = historyTime(item.created_at);
                    const provider = providerLabel(item.provider);
                    const cost = requestCost(item);
                    const warning = history?.diagnostic === "warnings"
                      || (history?.diagnostic === "failed_or_warning" && item.status !== "failed");
                    const selectionIndex = selectedReceipts.findIndex(row => row.id === item.id);
                    const canCompare = comparisonReceiptId.test(item.id) && (!selectedReceipts.length
                      || (selectedReceipts.length < 2 && (selectedReceipts[0].client_ref ?? null) === (item.client_ref ?? null)));
                    return <tr key={item.id} data-selected={item.id === requestId}>
                      <td>
                        <button type="button" data-request-id={item.id} aria-current={item.id === requestId || undefined}
                          className="tc-requests-row-title" onClick={() => open(item.id)}>
                          <span className="min-w-0">
                            <span className="block truncate font-semibold" title={item.model}>{catalogModelName(item.model) ?? item.model}</span>
                            <span className="tc-requests-wide block truncate text-xs text-muted">
                              {[
                                item.app_ref && !chosen.includes("app") && `App ${item.app_ref}`,
                                item.client_ref && !chosen.includes("client") && `Client ${item.client_ref}`,
                                item.api_key_ref && !(keyAttribution && chosen.includes("apiKey")) && `Key ${item.api_key_ref}`,
                              ].filter(Boolean).join(" · ")}
                            </span>
                            <span className="tc-requests-narrow block truncate text-xs text-muted">{provider}{time && <> · {time}</>}</span>
                            {cost.amount != null && <span className="tc-requests-narrow block text-xs text-muted">
                              {formatNanoUsd(cost.amount)} · {requestCostLabels[cost.state]}
                            </span>}
                            {item.funding && <span className="block truncate text-xs text-muted">{fundingLabel(item.funding)}</span>}
                          </span>
                          <ChevronRight className="h-4 w-4 shrink-0 text-muted" aria-hidden />
                        </button>
                      </td>
                      <td>
                        <Badge className="text-xs" tone={statusTone[item.status]}>{statusNames[item.status]}</Badge>
                        {warning && <Badge className="ml-1 text-xs" tone="amber">Warning</Badge>}
                      </td>
                      {columns.map(({ id, render }) => <td key={id} data-column={id} className={id === "cost"
                        ? "tc-requests-cost text-right text-xs" : `tc-requests-wide text-xs ${id === "provider" || id === "created" ? "text-muted" : ""}`}>
                        {render(item)}
                      </td>)}
                      <td>
                        {comparing ? <Checkbox checked={selectionIndex !== -1} disabled={selectionIndex === -1 && !canCompare}
                          aria-label={`Select ${item.id} for comparison`}
                          onCheckedChange={checked => setComparison(current => ({
                            ...current,
                            selected: checked ? [...current.selected, { id: item.id, client_ref: item.client_ref }]
                              : current.selected.filter(row => row.id !== item.id),
                          }))} /> : <CopyRequestId id={item.id} />}
                      </td>
                    </tr>;
                  })}
                </tbody>
              </table>
              </div>
            ) : !error && <div className="px-4 py-8 text-center text-sm">
              <p role="status">{loading ? "Loading history…"
                : chips.length ? "No matching requests" : "No requests yet"}</p>
              {!loading && chips.length > 0 && <button type="button" onClick={() => onApply({})}
                className="mt-2 text-sm font-medium text-brand hover:underline">Reset filters</button>}
            </div>}
          </div>
          {(rows.length > 0 || paginated) && <footer className="tc-requests-footer">
            <p className="mr-auto text-xs text-muted" aria-live="polite">
              {history ? `${paginated ? `Page ${page} · ` : ""}${rows.length} shown${loading ? " · Updating…" : ""}` : null}
            </p>
            {paginated && <>
              <Button size="sm" type="button" variant="ghost" disabled={!hasNewer} onClick={requestHistory.newer}
                aria-label="Newer requests" title="Newer requests" className="px-2"><ChevronLeft className="h-4 w-4" aria-hidden /></Button>
              <Button size="sm" type="button" variant="ghost" disabled={!hasOlder} onClick={requestHistory.older}
                aria-label="Older requests" title="Older requests">Older <ChevronRight className="h-4 w-4" aria-hidden /></Button>
            </>}
          </footer>}
        </Card>
      </section>
      {requestId && (
        <section className="tc-requests-trace" aria-label="Request trace">
          <Card className="min-w-0 p-3 sm:p-5">
            <div className="mb-4 flex flex-wrap items-center gap-2">
              <Button type="button" variant="ghost" size="sm" className="-ml-2 px-2" onClick={onClose}>
                <ArrowLeft className="h-4 w-4" aria-hidden /> Back to history
              </Button>
              {collapsed && <Button type="button" variant="outline" size="sm" className="tc-requests-desktop ml-auto"
                aria-controls={historyId} aria-expanded={false} onClick={() => {
                  setCollapsed(false);
                  requestAnimationFrame(() => historyTitle.current?.focus({ preventScroll: true }));
                }}>
                <ChevronRight className="h-4 w-4" aria-hidden /> Show history
              </Button>}
              <Button type="button" variant="outline" size="sm" className="tc-requests-mobile ml-auto"
                aria-controls={historyId} aria-expanded={mobileHistory} onClick={() => {
                  setMobileHistory(true);
                  requestAnimationFrame(() => historyTitle.current?.focus({ preventScroll: true }));
                }}>
                <List className="h-4 w-4" aria-hidden /> Browse
              </Button>
              <Button type="button" variant="ghost" size="sm" aria-label="Copy trace link" title="Copy trace link"
                onClick={async () => {
                  try {
                    await navigator.clipboard.writeText(window.location.href);
                    setCopyStatus("Link copied");
                  } catch {
                    setCopyStatus("Copy the link from the address bar");
                  }
                }} className="px-2"><Link2 className="h-4 w-4" aria-hidden /></Button>
              <span className="text-xs text-muted" role="status">{copyStatus}</span>
            </div>
            <h2 ref={traceTitle} tabIndex={-1} className="mb-3 flex items-center gap-2 text-lg font-semibold">
              <Radio className="h-4 w-4 text-brand" aria-hidden /> Request trace
            </h2>
            {trace}
          </Card>
        </section>
      )}
    </div>
  );
}
