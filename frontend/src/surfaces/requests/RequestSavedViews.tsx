import { useEffect, useRef, useState, type FormEvent } from "react";
import { Trash2 } from "lucide-react";
import { Button, Input } from "@/components/ui";
import { isProviderId } from "@/lib/gateway";
import type { HistoryFilters } from "@/surfaces/comparison/api";
import { costStateNames, statusNames } from "@/surfaces/comparison/RequestHistoryFilters";
import { dateRangeError, diagnosticFromUrl } from "./historyDiagnostics";
import { historySearch, setHistoryFilters } from "./historyQuery";

const maxViews = 12;
const maxNameLength = 48;
const maxFilterLength = 4096;

type SavedView = { name: string; search: string };

function viewSearch(filters: HistoryFilters) {
  const params = setHistoryFilters(new URLSearchParams(), filters);
  if (filters.diagnostic) params.set("diagnostic", filters.diagnostic);
  return params.toString();
}

function viewFilters(search: string): HistoryFilters | undefined {
  if (search.length > maxFilterLength) return;
  const params = new URLSearchParams(search);
  const filters: HistoryFilters = Object.fromEntries(new URLSearchParams(historySearch(params)));
  const diagnostic = diagnosticFromUrl(params.get("diagnostic"));
  if (diagnostic) filters.diagnostic = diagnostic;
  // Only complete, recognized filter sets survive a storage round trip. Scope and selection live in the current URL.
  if (viewSearch(filters) !== search || dateRangeError(filters)
    || (filters.status && !Object.hasOwn(statusNames, filters.status))
    || (filters.cost_state && !Object.hasOwn(costStateNames, filters.cost_state))
    || (filters.provider && !isProviderId(filters.provider))
    || (filters.trace_id && !/^[0-9a-f]{32}$/.test(filters.trace_id))) return;
  return filters;
}

function readViews(storageKey: string): SavedView[] {
  const raw = localStorage.getItem(storageKey);
  if (!raw || raw.length > maxViews * (maxFilterLength * 2 + 512)) return [];
  let records: unknown;
  try { records = JSON.parse(raw); } catch { return []; }
  if (!Array.isArray(records)) return [];
  const views = new Map<string, SavedView>();
  for (const record of records.slice(0, maxViews)) {
    if (!record || typeof record.name !== "string" || typeof record.search !== "string") continue;
    const name = record.name.trim();
    const key = name.toLowerCase();
    if (name && name.length <= maxNameLength && !views.has(key) && viewFilters(record.search)) {
      views.set(key, { name, search: record.search });
    }
  }
  return Array.from(views.values());
}

const storageError = "Saved views are unavailable in this browser.";

export function RequestSavedViews({ storageKey, filters, describe, onApply }: {
  storageKey: string;
  filters: HistoryFilters;
  describe: (filters: HistoryFilters) => string;
  onApply: (filters: HistoryFilters) => void;
}) {
  const [views, setViews] = useState<SavedView[]>([]);
  const [name, setName] = useState("");
  const [notice, setNotice] = useState("");
  const [error, setError] = useState("");
  const nameInput = useRef<HTMLInputElement>(null);
  const search = viewSearch(filters);

  useEffect(() => {
    function reload() {
      try { setViews(readViews(storageKey)); } catch { setError(storageError); }
    }
    function onStorage(event: StorageEvent) {
      if (event.key === storageKey || event.key === null) reload();
    }
    reload();
    window.addEventListener("storage", onStorage);
    return () => window.removeEventListener("storage", onStorage);
  }, [storageKey]);

  function write(next: SavedView[]) {
    localStorage.setItem(storageKey, JSON.stringify(next));
    setViews(next);
    setError("");
  }

  function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const trimmed = name.trim();
    if (!trimmed || trimmed.length > maxNameLength) return;
    setNotice("");
    if (!viewFilters(search)) {
      setError("Check the current filters before saving this view.");
      return;
    }
    try {
      const current = readViews(storageKey);
      if (current.some((view) => view.name.toLowerCase() === trimmed.toLowerCase())) {
        setError("A saved view already uses that name.");
      } else if (current.length >= maxViews) {
        setError(`Remove a saved view before adding another. This project can store ${maxViews} views in this browser.`);
      } else {
        write([...current, { name: trimmed, search }]);
        setName("");
        setNotice(`Saved ${trimmed}.`);
        nameInput.current?.focus();
      }
    } catch {
      setError(storageError);
    }
  }

  function remove(view: SavedView) {
    setNotice("");
    try {
      write(readViews(storageKey).filter((current) => current.name !== view.name));
      setNotice(`Removed ${view.name}.`);
      nameInput.current?.focus();
    } catch {
      setError(storageError);
    }
  }

  return (
    <section aria-label="Saved request views" className="min-w-0 space-y-3 border border-border bg-bg p-3 text-sm">
      <p className="text-xs text-muted">Saved in this browser for your current project.</p>
      <form onSubmit={save} className="flex flex-wrap items-end gap-2">
        <label className="grid min-w-0 flex-[1_1_10rem] gap-1 text-xs font-medium">
          View name
          <Input ref={nameInput} value={name} onChange={(event) => { setName(event.target.value); setError(""); setNotice(""); }}
            maxLength={maxNameLength} required autoComplete="off" />
        </label>
        <Button type="submit" size="sm" variant="outline" className="min-h-control" disabled={!name.trim()}>Save current filters</Button>
      </form>
      {error && <p role="alert" className="text-xs text-rose-600 dark:text-rose-300">{error}</p>}
      {notice && <p role="status" className="text-xs text-muted">{notice}</p>}
      {views.length === 0 ? <p className="text-xs text-muted">No saved views yet.</p> : (
        <ul className="divide-y divide-border border-y border-border">
          {views.map((view) => {
            const savedFilters = viewFilters(view.search);
            if (!savedFilters) return null;
            return (
              <li key={view.name} className="flex items-center gap-2">
                <button type="button" aria-label={`Apply view ${view.name}`} className="min-w-0 flex-1 py-2 text-left hover:text-brand"
                  onClick={() => onApply(savedFilters)}>
                  <span className="block wrap-break-word font-semibold">{view.name}</span>
                  <span className="block wrap-break-word text-xs text-muted">{describe(savedFilters)}</span>
                </button>
                <Button type="button" variant="ghost" size="sm" className="shrink-0 px-2" aria-label={`Delete view ${view.name}`}
                  onClick={() => remove(view)}><Trash2 className="h-4 w-4" aria-hidden /></Button>
              </li>
            );
          })}
        </ul>
      )}
    </section>
  );
}
