import { useEffect, useMemo, useRef } from "react";
import { Link, useLocation, useNavigate, useSearchParams } from "react-router-dom";
import { Compass, History, LayoutGrid, Rows3, Search, TrendingDown, TrendingUp, X } from "lucide-react";
import { Badge, Button, Container, Input, Select, ToggleChips, buttonClass } from "@/components/ui";
import { Sparkline } from "@/components/Sparkline";
import { ModelCard } from "@/components/ModelCard";
import { ModelIcon } from "@/components/ModelArt";
import { MODELS, MODALITY_LABEL, PROVIDERS, type Modality } from "@/lib/catalog";
import { SORTS, rankModels, sortMetric, type RankedModel, type SortKey } from "@/lib/model-stats";
import { cn } from "@/lib/cn";
import { gatewayEnabled } from "@/lib/gateway";
import { ModelAdvisor } from "./ModelAdvisor";
import "./catalog.css";

const MODALITIES = ["all", "image", "video", "3d", "world", "chat"] as const;
const focusRing = "focus-visible:outline-solid focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-brand";
const defaultSort: SortKey = "newest";
const catalogSorts = ["newest", "price_asc", "price_desc", "generations", "output", "value", "trending"] as const;
const sampleSorts: readonly SortKey[] = ["generations", "output", "value", "trending"];

function normalizeSearch(value: string) {
  return value.toLowerCase().replace(/[_\p{Pd}]+/gu, " ").trim();
}

export default function Catalog() {
  const location = useLocation();
  const navigate = useNavigate();
  const [params] = useSearchParams();
  const activeModality = MODALITIES.find((modality) => modality === params.get("modality")) ?? "all";
  const query = params.get("q") ?? "";
  const provider = PROVIDERS.find((creator) => creator === params.get("creator")) ?? "all";
  const sort = catalogSorts.find((key) => key === params.get("sort")) ?? defaultSort;
  const view = params.get("view") === "table" ? "table" : "grid";
  const filtered = Boolean(query.trim() || provider !== "all" || activeModality !== "all");
  const sample = sampleSorts.includes(sort);
  const searchInput = useRef<HTMLInputElement>(null);
  const advisorButton = useRef<HTMLButtonElement>(null);
  const advisorOpen = location.hash === "#advisor";

  const ranked = useMemo(() => {
    const terms = normalizeSearch(query).split(/\s+/).filter(Boolean);
    const filtered = MODELS.filter((model) => {
      if (activeModality !== "all" && model.modality !== activeModality) return false;
      if (provider !== "all" && model.provider !== provider) return false;
      if (!terms.length) return true;
      const searchText = normalizeSearch([
        model.name, model.slug, model.provider, MODALITY_LABEL[model.modality], model.tagline, ...model.tags,
      ].join(" "));
      return terms.every((term) => searchText.includes(term));
    });
    return rankModels(filtered, sort);
  }, [activeModality, provider, query, sort]);

  useEffect(() => {
    if (advisorOpen) return;
    function focusSearch(event: KeyboardEvent) {
      if (event.defaultPrevented || event.isComposing || event.altKey || event.shiftKey) return;
      if (!(event.metaKey || event.ctrlKey) || event.key.toLowerCase() !== "k") return;
      event.preventDefault();
      searchInput.current?.focus();
      searchInput.current?.select();
    }
    window.addEventListener("keydown", focusSearch);
    return () => window.removeEventListener("keydown", focusSearch);
  }, [advisorOpen]);

  function changeParams(values: Record<string, string>) {
    const next = new URLSearchParams(params);
    Object.entries(values).forEach(([key, value]) => {
      if (value) next.set(key, value);
      else next.delete(key);
    });
    navigate({ search: next.toString(), hash: location.hash }, { replace: true });
  }

  function setModality(modality: Modality | "all") {
    changeParams({ modality: modality === "all" ? "" : modality });
  }

  function setAdvisorOpen(open: boolean) {
    navigate({ pathname: location.pathname, search: location.search, hash: open ? "#advisor" : "" }, { replace: true });
    if (!open) advisorButton.current?.focus({ preventScroll: true });
  }

  function clearSearch() {
    changeParams({ q: "" });
    searchInput.current?.focus();
  }

  function resetSearchAndFilters() {
    changeParams({ modality: "", creator: "", q: "" });
    searchInput.current?.focus();
  }

  const shortcut = /Macintosh/.test(navigator.userAgent) ? "⌘ K" : "Ctrl K";

  return (
    <>
      <section className="catalog-banner border-b border-border" aria-labelledby="catalog-title">
        <Container className="pb-5 pt-6 sm:py-8">
          <div className="motion-safe:animate-fade-up">
            <div className="flex flex-wrap items-center justify-between gap-3">
              <h1 id="catalog-title" className="font-display text-4xl font-extrabold tracking-tight sm:text-5xl">Model catalog</h1>
              {gatewayEnabled && <div className="flex flex-wrap gap-2">
                <Link to="/compare?view=project&catalog=prices" className={buttonClass({ variant: "outline" })}>Project model prices</Link>
                <Link to="/models/releases" className={buttonClass({ variant: "outline" })}>
                  <History className="h-4 w-4" aria-hidden /> Model releases
                </Link>
              </div>}
            </div>
            <div className="mt-4 flex flex-wrap items-center gap-2.5 sm:mt-5 sm:gap-3">
              <div role="search" className="group relative w-full min-w-0 flex-1">
                <Search className="pointer-events-none absolute left-4 top-1/2 h-5 w-5 -translate-y-1/2 text-muted group-focus-within:text-brand motion-safe:transition-colors" aria-hidden="true" />
                <Input
                  ref={searchInput}
                  type="search"
                  aria-label="Search models"
                  aria-keyshortcuts="Control+K Meta+K"
                  placeholder="Search models"
                  value={query}
                  onChange={(event) => changeParams({ q: event.target.value })}
                  className={cn("catalog-search-input h-11 bg-surface pl-12 text-base focus:border-brand/70 motion-reduce:transition-none", query ? "pr-12" : "sm:pr-20")}
                />
                {query ? (
                  <Button type="button" variant="ghost" aria-label="Clear search" onClick={clearSearch} className="absolute right-1.5 top-1/2 h-11 w-11 -translate-y-1/2 rounded-lg p-0 motion-reduce:transition-none">
                    <X className="h-4 w-4" aria-hidden="true" />
                  </Button>
                ) : (
                  <kbd aria-hidden="true" className="pointer-events-none absolute right-3 top-1/2 hidden -translate-y-1/2 rounded-md border border-border bg-bg px-2 py-0.5 font-mono text-xs text-muted sm:block">
                    {shortcut}
                  </kbd>
                )}
              </div>
              <Button
                ref={advisorButton}
                type="button"
                variant="outline"
                aria-label="Model Advisor"
                aria-haspopup="dialog"
                onClick={() => setAdvisorOpen(true)}
                className="group h-11 shrink-0 px-2.5 hover:bg-surface2/70 motion-reduce:transition-none sm:px-4"
              >
                <Compass className="h-4 w-4 text-brand motion-safe:transition-transform motion-safe:group-hover:rotate-12" aria-hidden="true" />
                <span className="sm:hidden">Advisor</span><span className="hidden sm:inline">Model Advisor</span>
              </Button>
            </div>
          </div>
        </Container>
      </section>

      <Container className="pb-12 pt-5 sm:pt-6">
        <div className="flex flex-col gap-3 border-b border-border pb-4 lg:flex-row lg:items-center lg:justify-between">
          <ToggleChips label="Model categories" value={activeModality} onValueChange={setModality}
            items={MODALITIES.map((modality) => ({ value: modality, label: modality === "all" ? "All models" : MODALITY_LABEL[modality] }))} />
          <div className="grid grid-cols-[minmax(0,1fr)_minmax(0,1.3fr)] gap-2 sm:grid-cols-[9rem_11rem]">
            <Select aria-label="Model creator" value={provider} onValueChange={(value) => changeParams({ creator: value === "all" ? "" : value })} className="h-9 truncate bg-surface motion-reduce:transition-none">
              <option value="all">All creators</option>
              {PROVIDERS.map((creator) => <option key={creator} value={creator}>{creator}</option>)}
            </Select>
            <Select aria-label="Sort by" value={sort} onValueChange={(value) => changeParams({ sort: value === defaultSort ? "" : value })}
              className="h-9 truncate bg-surface motion-reduce:transition-none" options={catalogSorts.map((key) => ({
                value: key, label: SORTS.find((sort) => sort.key === key)?.label ?? key, detail: sampleSorts.includes(key) ? "Sample data" : undefined,
              }))} />
          </div>
        </div>

        <div className="flex min-h-16 flex-wrap items-center justify-between gap-x-3 gap-y-2 py-2">
          <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
            <p role="status" className="text-sm text-muted">
              <span className="font-semibold tabular-nums text-fg">{ranked.length}</span> {ranked.length === 1 ? "model" : "models"}
              {sample && <span> · Sample usage data</span>}
            </p>
            {filtered && ranked.length > 0 && <button type="button" onClick={resetSearchAndFilters} className="text-sm text-brand hover:underline">Clear filters</button>}
          </div>
          <ToggleChips look="segmented" label="Catalog view" value={view} onValueChange={(value) => changeParams({ view: value === "grid" ? "" : value })} items={[
            { value: "grid", label: <><LayoutGrid className="h-4 w-4" aria-hidden /><span className="sr-only sm:not-sr-only">Grid</span></> },
            { value: "table", label: <><Rows3 className="h-4 w-4" aria-hidden /><span className="sr-only sm:not-sr-only">Table</span></> },
          ]} />
        </div>

        {!ranked.length ? (
          <div className="grid justify-items-center rounded-xl border border-dashed border-border bg-surface/60 px-5 py-12 text-center motion-safe:animate-fade-up">
            <Search className="h-5 w-5 text-brand" aria-hidden="true" />
            <h2 className="mt-3 font-display text-lg font-bold">No models found</h2>
            <p className="mt-1 text-sm text-muted">Try a different search or reset your filters.</p>
            <Button type="button" variant="outline" onClick={resetSearchAndFilters} className="mt-4 rounded-lg motion-reduce:transition-none">
              Reset search and filters
            </Button>
          </div>
        ) : view === "grid" ? (
          <div className="grid gap-4 motion-safe:animate-fade-up sm:grid-cols-2 lg:grid-cols-3 xl:grid-cols-4">
            {ranked.map((entry) => (
              <ModelCard key={entry.model.slug} model={entry.model} metric={sortMetric(entry, sort)} />
            ))}
          </div>
        ) : (
          <TableView ranked={ranked} sort={sort} sample={sample} />
        )}
      </Container>
      {advisorOpen && <ModelAdvisor onClose={() => setAdvisorOpen(false)} />}
    </>
  );
}

function TableView({ ranked, sort, sample }: { ranked: RankedModel[]; sort: SortKey; sample: boolean }) {
  const navigate = useNavigate();
  const metricLabel = sortMetric(ranked[0], sort).label;
  return (
    <div className="scrollbar-thin overflow-x-auto border border-border bg-surface motion-safe:animate-fade-up" role="region" aria-label="Model catalog table" tabIndex={0}>
      <table className="w-full text-sm">
        <thead className="border-b border-border bg-surface2/40 text-left text-muted">
          <tr>
            <th scope="col" className="px-3 py-3 font-medium sm:px-4">Model</th>
            <th scope="col" className="hidden px-4 py-3 font-medium sm:table-cell">Modality</th>
            <th scope="col" className="px-3 py-3 text-right font-medium sm:px-4">{metricLabel}</th>
            {sample && sort !== "trending" && <th scope="col" className="hidden px-4 py-3 text-right font-medium sm:table-cell">Weekly</th>}
            {sample && <th scope="col" className="hidden px-4 py-3 lg:table-cell">14-day activity</th>}
          </tr>
        </thead>
        <tbody>
          {ranked.map((rm) => {
            const m = rm.model;
            const met = sortMetric(rm, sort);
            const up = rm.stats.wow >= 0;
            return (
              <tr
                key={m.slug}
                onClick={(event) => {
                  if (event.target instanceof Element && !event.target.closest("a")) navigate(`/models/${m.slug}`);
                }}
                className="cursor-pointer border-b border-border/60 last:border-0 hover:bg-surface2/40 motion-safe:transition-colors"
              >
                <td className="px-3 py-3 sm:px-4">
                  <div className="flex items-center gap-2">
                    <ModelIcon model={m} />
                    <div className="min-w-0">
                      <div className="flex flex-wrap items-center gap-1.5">
                        <Link to={`/models/${m.slug}`} className={cn("wrap-break-word font-medium text-fg hover:text-brand", focusRing)}>{m.name}</Link>
                        {m.status === "new" && <Badge tone="green">New</Badge>}
                        {m.status === "preview" && <Badge tone="amber">Preview</Badge>}
                      </div>
                      <div className="text-xs text-muted">{m.provider}</div>
                    </div>
                  </div>
                </td>
                <td className="hidden px-4 py-3 sm:table-cell">
                  <Badge>{MODALITY_LABEL[m.modality]}</Badge>
                </td>
                <td className="px-3 py-3 text-right font-medium tabular-nums sm:px-4">{met.value}</td>
                {sample && sort !== "trending" && <td className="hidden px-4 py-3 text-right sm:table-cell">
                  <span className={cn("inline-flex items-center gap-0.5 text-xs font-semibold", up ? "text-emerald-500" : "text-rose-500")}>
                    {up ? <TrendingUp className="h-3.5 w-3.5" aria-hidden /> : <TrendingDown className="h-3.5 w-3.5" aria-hidden />}
                    {up ? "+" : ""}
                    {(rm.stats.wow * 100).toFixed(0)}%
                  </span>
                </td>}
                {sample && <td className="hidden px-4 py-3 lg:table-cell">
                  <Sparkline data={rm.stats.sparkline} />
                </td>}
              </tr>
            );
          })}
        </tbody>
      </table>
    </div>
  );
}
