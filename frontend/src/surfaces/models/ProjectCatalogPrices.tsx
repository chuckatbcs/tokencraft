import { useEffect, useState, type FormEvent } from "react";
import { Link, useSearchParams } from "react-router-dom";
import { Button, Card, Input, Select } from "@/components/ui";
import { errorMessage, gatewayRequest, isProviderId, type ProjectScope } from "@/lib/gateway";
import { isModelMetadataId, modelAuthorFilter } from "@/lib/model-metadata";
import { isDataRegion, isRetentionTier, retentionTierFor, retentionTierLabels } from "@/lib/routing-policy";
import { serviceTierLabels } from "@/lib/service-tier";
import { providerLabel, type ChatCatalogPrice, type ModelCatalog } from "@/surfaces/comparison/api";
import { providerDirectoryLink, retentionLabel } from "@/surfaces/projects/providers/providerDirectoryData";
import { ModelOffers } from "./ModelOffers";

const sortOptions = [
  { value: "pricing-low-to-high", label: "Lowest price first" },
  { value: "pricing-high-to-low", label: "Highest price first" },
] as const;
const pageSize = 20;
const utcDate = new Intl.DateTimeFormat(undefined, { dateStyle: "medium", timeStyle: "short", timeZone: "UTC" });
const label = "block min-w-0 space-y-1.5 text-sm font-medium";

// The given numerator is measured in half a nano-USD per 1,000 tokens.
function usdPerMillion(numerator: number) {
  const units = 2_000_000;
  const whole = Math.floor(numerator / units);
  const fractional = String(numerator % units * 5).padStart(7, "0").replace(/0+$/, "");
  return `$${whole}${fractional ? `.${fractional}` : ""}`;
}

function validPrice(price: ChatCatalogPrice | undefined): price is ChatCatalogPrice {
  return Boolean(price && isProviderId(price.provider) && price.offer_id
    && [price.usd_nanos_per_1000_input_tokens, price.usd_nanos_per_1000_output_tokens]
      .every((rate) => Number.isInteger(rate) && rate >= 0 && rate <= 1_000_000_000));
}

function utc(value: string) {
  return Number.isFinite(Date.parse(value)) ? `${utcDate.format(new Date(value))} UTC` : undefined;
}

function rateSource(price: ChatCatalogPrice) {
  const value = price.rate_evidence?.source_url;
  if (!value || !URL.canParse(value)) return undefined;
  const url = new URL(value);
  return url.protocol === "https:" && !url.username && !url.password && !url.search ? url.href : undefined;
}

export function ProjectCatalogPrices({ scope }: { scope: ProjectScope }) {
  const [params, setParams] = useSearchParams();
  const query = params.get("price_q")?.trim().slice(0, 64) || "";
  const provider = params.get("price_provider") || "";
  const authors = modelAuthorFilter(params.get("price_authors") ?? "") ?? "";
  const rawFamily = params.get("price_family");
  const family = isModelMetadataId(rawFamily) ? rawFamily : "";
  const rawRegion = params.get("price_region") ?? "";
  const region = isDataRegion(rawRegion) ? rawRegion : "";
  const selection = params.get("price_zdr");
  const tier = params.get("price_retention_tier");
  const retention = isRetentionTier(tier) && tier !== "zero" ? tier
    : selection === "true" || selection === "false" ? selection : "";
  const privacyFiltered = Boolean(region || retention);
  const sort = sortOptions.find(({ value }) => value === params.get("price_sort"))?.value ?? sortOptions[0].value;
  const rawOffset = Number(params.get("price_offset") || 0);
  const offset = Number.isInteger(rawOffset) && rawOffset >= 0 && rawOffset <= 0xfffffff0 ? rawOffset : 0;
  const [attempt, retry] = useState(0);
  const [filterError, setFilterError] = useState("");
  const request = new URLSearchParams({ ...scope, operation: "chat", output_modalities: "text",
    sort, offset: String(offset), limit: String(pageSize) });
  if (query) request.set("q", query);
  if (isProviderId(provider)) request.set("provider", provider);
  if (authors) request.set("model_authors", authors);
  if (family) request.set("arch", family);
  if (region) request.set("region", region);
  if (retention) request.set(isRetentionTier(retention) ? "retention_tier" : "zdr", retention);
  const path = `/v1/catalog/models/scoped?${request}`;
  const [result, setResult] = useState<{ path: string; catalog?: ModelCatalog; error?: string }>();
  const current = result?.path === path ? result : undefined;

  useEffect(() => {
    const controller = new AbortController();
    const timeout = AbortSignal.timeout(10_000);
    const signal = AbortSignal.any([controller.signal, timeout]);
    gatewayRequest<ModelCatalog>(path, { signal, cache: "no-store", redirect: "error" }).then((catalog) => {
      signal.throwIfAborted();
      if (!catalog.price_sort_at || typeof catalog.total_count !== "number" || !Array.isArray(catalog.models)) {
        throw new Error("This gateway did not return a priced catalog page.");
      }
      setResult({ path, catalog });
    }).catch((cause: unknown) => {
      if (!controller.signal.aborted) setResult({ path, error: timeout.aborted ? "Reading project prices timed out." : errorMessage(cause) });
    });
    return () => controller.abort();
  }, [attempt, path]);

  function setFilters(values: Record<string, string>) {
    setParams((previous) => {
      const next = new URLSearchParams(previous);
      Object.entries(values).forEach(([name, value]) => value ? next.set(name, value) : next.delete(name));
      return next;
    });
  }

  function search(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = new FormData(event.currentTarget);
    const value = String(form.get("retention") || "");
    const tierFilter = isRetentionTier(value);
    const modelAuthors = modelAuthorFilter(String(form.get("authors") || ""));
    const modelFamily = String(form.get("family") || "").trim();
    if (modelAuthors === undefined || (modelFamily && !isModelMetadataId(modelFamily))) {
      setFilterError("Enter up to 16 distinct author IDs and one optional family ID. Use lowercase letters, digits, and hyphens.");
      return;
    }
    setFilterError("");
    setFilters({
      price_q: String(form.get("query") || "").trim(),
      price_provider: String(form.get("provider") || "").trim(),
      price_region: String(form.get("region") || ""),
      price_authors: modelAuthors,
      price_family: modelFamily,
      price_zdr: tierFilter ? "" : value,
      price_retention_tier: tierFilter ? value : "",
      price_offset: "",
    });
  }

  const page = current?.catalog;
  const total = page?.total_count ?? 0;
  const checked = page?.price_sort_at && utc(page.price_sort_at);
  return <section className="space-y-4" aria-labelledby="project-pricing-title">
    <Card className="space-y-4 p-4 sm:p-5">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <h2 id="project-pricing-title" className="font-display text-xl font-semibold">Project model prices</h2>
          <p className="mt-1 max-w-2xl text-sm text-muted">
            USD per million tokens. Each model uses the lowest average of its prompt and completion rates from one eligible offer. Compare a workload to estimate its total.
          </p>
        </div>
        <Link className="text-sm font-medium text-brand hover:underline" to={`/compare?${new URLSearchParams({ ...scope, view: "project" })}`}>Compare project offers</Link>
      </div>
      <form key={JSON.stringify([query, provider, region, retention, authors, family])} aria-label="Filter project prices" onSubmit={search}
        className="grid min-w-0 items-end gap-3 sm:grid-cols-2 xl:grid-cols-4">
        <label className={`${label} w-full min-w-40 flex-1`}>Model ID
          <Input name="query" type="search" defaultValue={query} maxLength={64} placeholder="Search model aliases" />
        </label>
        <label className={`${label} w-full min-w-40 flex-1`}>Provider ID
          <Input name="provider" defaultValue={isProviderId(provider) ? provider : ""} maxLength={64} placeholder="All providers"
            pattern={"[a-z][a-z0-9_\\-]{0,63}"} />
        </label>
        <label className={label}>Processing region
          <Input name="region" defaultValue={region} minLength={2} maxLength={32} placeholder="Any region"
            pattern={"[a-z][a-z0-9]*(?:-[a-z0-9]+)*"} spellCheck={false}
            title="Native region ID, for example eu-west-1. All declared processing must stay within this region." />
        </label>
        <label className={label}>Upstream retention
          <Select aria-label="Upstream retention" name="retention" defaultValue={retention}>
            <option value="">Any retention</option>
            <option value="true">Declared zero retention</option>
            <option value="false">Declared retention above zero</option>
            <option value="abuse_prevention_only">Abuse prevention only</option>
            <option value="general_purpose">General-purpose retention</option>
            <option value="unknown">Retention purpose unknown</option>
          </Select>
        </label>
        <label className={label}>Model authors
          <Input name="authors" defaultValue={authors} maxLength={1039} placeholder="Comma-separated author IDs" spellCheck={false} />
        </label>
        <label className={label}>Model family
          <Input name="family" defaultValue={family} maxLength={64} placeholder="Exact family ID" spellCheck={false} />
        </label>
        <label className={label}>Price order
          <Select value={sort} onValueChange={(value) => setFilters({ price_sort: value, price_offset: "" })}>
            {sortOptions.map(({ value, label }) => <option key={value} value={value}>{label}</option>)}
          </Select>
        </label>
        <Button type="submit" variant="outline" className="justify-self-start">Apply filters</Button>
        {filterError && <p role="alert" className="col-span-full text-sm text-rose-600 dark:text-rose-300">{filterError}</p>}
      </form>
    </Card>
    {current?.error ? <Card className="space-y-3 p-4">
      <p className="text-sm text-muted" role="alert">{current.error}</p>
      <Button type="button" variant="outline" onClick={() => { setResult(undefined); retry((value) => value + 1); }}>Retry prices</Button>
    </Card> : !page ? <p className="text-sm text-muted" role="status">Loading project model prices…</p> : <>
      <div className="flex flex-wrap items-baseline justify-between gap-2 text-xs text-muted">
        <p role="status">{page.models.length ? `Showing ${offset + 1}–${offset + page.models.length} of ${total} models`
          : total ? "No models on this page." : "No models match these filters."}</p>
        {checked && <p>Rates checked <time dateTime={page.price_sort_at}>{checked}</time></p>}
      </div>
      <ul aria-label="Ranked model prices" className="grid gap-3 sm:grid-cols-2 xl:grid-cols-3">
        {page.models.map(({ id, resolved_model, model_metadata, chat_price }) => {
          const price = validPrice(chat_price) && priceMatchesData(chat_price, region, retention) ? chat_price : undefined;
          const source = price && rateSource(price);
          const author = isModelMetadataId(model_metadata?.author) ? model_metadata.author : "";
          const modelFamily = isModelMetadataId(model_metadata?.family) ? model_metadata.family : "";
          return <li key={id} className="min-w-0">
          <Card className="space-y-3 p-4">
            <header>
              <h3 className="wrap-anywhere font-semibold">{id}</h3>
              {resolved_model && <p className="wrap-anywhere text-xs text-muted">Resolves to {resolved_model}</p>}
              {(author || modelFamily) && <div className="flex flex-wrap gap-x-3 text-xs text-muted">
                {author && <button type="button"
                  className="text-left wrap-anywhere hover:text-brand hover:underline"
                  onClick={() => { setFilterError(""); setFilters({ price_authors: author, price_offset: "" }); }}>
                  Author {author}
                </button>}
                {modelFamily && <button type="button"
                  className="text-left wrap-anywhere hover:text-brand hover:underline"
                  onClick={() => { setFilterError(""); setFilters({ price_family: modelFamily, price_offset: "" }); }}>
                  Family {modelFamily}
                </button>}
              </div>}
            </header>
            {price ? <>
              <dl className="grid grid-cols-3 gap-2 text-sm wrap-anywhere tabular-nums">
                <div><dt className="text-xs text-muted">Average</dt><dd className="font-semibold">{usdPerMillion(price.usd_nanos_per_1000_input_tokens + price.usd_nanos_per_1000_output_tokens)}</dd></div>
                <div><dt className="text-xs text-muted">Prompt</dt><dd>{usdPerMillion(2 * price.usd_nanos_per_1000_input_tokens)}</dd></div>
                <div><dt className="text-xs text-muted">Completion</dt><dd>{usdPerMillion(2 * price.usd_nanos_per_1000_output_tokens)}</dd></div>
              </dl>
              <p className="wrap-anywhere text-xs text-muted">{providerLabel(price.provider)} · {serviceTierLabels[price.service_tier]} · <code>{price.offer_id}</code></p>
              <p className="text-xs text-muted">{price.rate_evidence ? <>Verified feed · valid until {utc(price.rate_evidence.valid_until)}{source && <>
                {" · "}<a className="text-brand hover:underline" href={source} target="_blank" rel="noreferrer">Rate source</a>
              </>}</> : "Reviewed catalog rate"}</p>
              <p className="wrap-anywhere text-xs text-muted">
                {price.data_handling?.processing_regions?.join(", ") ?? "Region unknown"} · {retentionLabel(price.data_handling?.retention_seconds)}
                {price.data_handling?.retention_purpose && ` · ${retentionTierLabels[retentionTierFor(price.data_handling)]}`}
              </p>
              <Link to={providerDirectoryLink(scope, price.offer_id)} className="text-xs font-medium text-brand hover:underline">
                Inspect offer data handling
              </Link>
            </> : <p className="text-sm text-muted">No current matching offer rate</p>}
            <ModelOffers model={id} scope={scope} label={privacyFiltered ? "All project offers" : undefined} />
          </Card>
        </li>;
        })}
      </ul>
      {(offset > 0 || offset + pageSize < total) && <nav aria-label="Price pages" className="flex justify-end gap-2">
        <Button type="button" variant="outline" disabled={!offset} onClick={() => setFilters({ price_offset: String(Math.max(0, offset - pageSize)) })}>Previous page</Button>
        <Button type="button" variant="outline" disabled={offset + pageSize >= total} onClick={() => setFilters({ price_offset: String(offset + pageSize) })}>Next page</Button>
      </nav>}
    </>}
  </section>;
}

function priceMatchesData(price: ChatCatalogPrice, region: string, retention: string) {
  const handling = price.data_handling;
  const seconds = handling?.retention_seconds;
  return (!region || (handling?.processing_regions?.length === 1 && handling.processing_regions[0] === region))
    && (!retention || (isRetentionTier(retention) ? retentionTierFor(handling) === retention
      : seconds !== undefined && (retention === "true" ? seconds === 0 : seconds > 0)));
}
