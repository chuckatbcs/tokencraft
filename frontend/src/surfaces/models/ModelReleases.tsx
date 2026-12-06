import { useEffect, useState } from "react";
import { Link, useLocation, useSearchParams } from "react-router-dom";
import { ArrowLeft, Check, Copy, Minus, Plus, Rss } from "lucide-react";
import { Button, Container, buttonClass } from "@/components/ui";
import { API_BASE_URL } from "@/lib/api";
import { errorMessage, gatewayEnabled, gatewayRequest, isGatewayEndpointUnavailable, type ProjectScope } from "@/lib/gateway";
import { ModelRetirementImpact } from "./ModelRetirementImpact";
import { isRetirementNotice, replacementUrl, type ModelRetirementNotice } from "./modelRetirementImpactApi";

type ObservedRelease = { sequence: number; observed_at: string };
type Release = ObservedRelease & {
  previous_sequence: number;
  added_models: string[];
  retired_models: string[];
  alias_promotions: { alias: string; previous_model: string; model: string }[];
};
type Feed = {
  enabled: boolean;
  latest: ObservedRelease | null;
  releases: Release[];
  next_before: number | null;
  rss_path?: string;
};

const releaseRssPath = "/v1/catalog/releases.rss";
const date = new Intl.DateTimeFormat(undefined, { dateStyle: "medium", timeStyle: "short", timeZone: "UTC" });
const catalogId = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,63}$/;
const timestamp = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/;

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function isSequence(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value) && value > 0 && value <= 2_147_483_647;
}

function isCatalogId(value: unknown): value is string {
  return typeof value === "string" && catalogId.test(value);
}

function isTime(value: unknown): value is string {
  return typeof value === "string" && timestamp.test(value) && Number.isFinite(Date.parse(value));
}

function isObservedRelease(value: unknown): value is ObservedRelease {
  return isRecord(value) && isSequence(value.sequence) && isTime(value.observed_at);
}

function isRelease(value: unknown): value is Release {
  if (!isRecord(value)) return false;
  const { previous_sequence, added_models, retired_models, alias_promotions } = value;
  if (!isObservedRelease(value) || !isSequence(previous_sequence) || previous_sequence >= value.sequence) return false;
  return Array.isArray(added_models) && added_models.length <= 64 && added_models.every(isCatalogId)
    && Array.isArray(retired_models) && retired_models.length <= 64 && retired_models.every(isCatalogId)
    && Array.isArray(alias_promotions) && alias_promotions.length <= 64
    && alias_promotions.every((entry: unknown) => isRecord(entry) && isCatalogId(entry.alias)
      && isCatalogId(entry.previous_model) && isCatalogId(entry.model) && entry.previous_model !== entry.model);
}

function isFeed(value: unknown): value is Feed {
  if (!isRecord(value) || typeof value.enabled !== "boolean" || !Array.isArray(value.releases)
    || value.releases.length > 20 || !value.releases.every(isRelease)) return false;
  const { latest, releases, next_before } = value;
  if (latest === null) return releases.length === 0 && next_before === null;
  return value.enabled && isObservedRelease(latest)
    && releases.every((release, index) => release.sequence <= latest.sequence
      && (index === 0 || releases[index - 1].sequence > release.sequence))
    && (next_before === null || (isSequence(next_before) && releases.at(-1)?.sequence === next_before));
}

function ObservedTime({ value }: { value: string }) {
  return <time dateTime={value}>{date.format(new Date(value))} UTC</time>;
}

function ModelId({ model }: { model: string }) {
  const [status, setStatus] = useState<"copied" | "unavailable">();
  const Icon = status === "copied" ? Check : Copy;
  return <span className="inline-flex min-w-0 max-w-full items-center gap-2">
    <code className="min-w-0 wrap-anywhere font-mono text-sm text-fg">{model}</code>
    <Button type="button" variant="ghost" size="sm" aria-label={`Copy model ID ${model}`}
      onClick={async () => {
        try {
          await navigator.clipboard.writeText(model);
          setStatus("copied");
        } catch {
          setStatus("unavailable");
        }
      }}>
      <Icon className="h-3.5 w-3.5" aria-hidden />
    </Button>
    <span role="status" className="sr-only">{status === "copied" ? "Model ID copied." :
      status === "unavailable" ? "Select the model ID to copy it." : ""}</span>
  </span>;
}

function SubscribeToReleases() {
  const [status, setStatus] = useState("");
  const url = `${API_BASE_URL}${releaseRssPath}`;
  return <div className="inline-flex items-center gap-1">
    <a href={url} type="application/rss+xml" className={buttonClass({ variant: "outline", size: "sm" })}>
      <Rss className="h-4 w-4" aria-hidden /> RSS feed
    </a>
    <Button type="button" variant="ghost" size="sm" aria-label="Copy RSS feed URL" onClick={async () => {
      try {
        await navigator.clipboard.writeText(url);
        setStatus("RSS feed URL copied.");
      } catch {
        setStatus("Open the RSS feed to copy its URL.");
      }
    }}><Copy className="h-3.5 w-3.5" aria-hidden /></Button>
    <span role="status" className="sr-only">{status}</span>
  </div>;
}

export function ModelRetirements({ scope, boundClient }: { scope?: ProjectScope; boundClient?: string | null }) {
  const path = scope ? `/v1/catalog/retirements/scoped?${new URLSearchParams(scope)}` : "/v1/catalog/retirements";
  const credentials = scope ? "include" : "omit";
  const [result, setResult] = useState<{ path: string; retirements?: ModelRetirementNotice[]; error?: string }>();
  const [attempt, retry] = useState(0);
  const current = result?.path === path ? result : undefined;

  useEffect(() => {
    if (!gatewayEnabled) return;
    const controller = new AbortController();
    const deadline = AbortSignal.timeout(10_000);
    const signal = AbortSignal.any([controller.signal, deadline]);
    gatewayRequest<unknown>(path, { credentials, cache: "no-store", redirect: "error", signal })
      .then((body) => {
        signal.throwIfAborted();
        if (!isRecord(body) || !isTime(body.checked_at) || !Array.isArray(body.retirements)
          || body.retirements.length > 64 || !body.retirements.every(isRetirementNotice)) {
          throw new Error("The gateway returned an invalid retirement schedule.");
        }
        setResult({ path, retirements: body.retirements });
      }).catch((cause: unknown) => {
        if (controller.signal.aborted) return;
        if (isGatewayEndpointUnavailable(cause)) {
          setResult({ path });
          return;
        }
        setResult({ path, error: deadline.aborted ? "Reading the retirement schedule timed out." : errorMessage(cause) });
      });
    return () => controller.abort();
  }, [attempt, credentials, path]);

  if (!gatewayEnabled || (!scope && current && !current.error && !current.retirements?.length)) return null;
  return <section className="mb-8 space-y-4 rounded-lg border border-border bg-surface p-4 sm:p-5" aria-label="Model retirement schedule">
    <h2 className="font-display text-xl font-semibold">{scope ? "Project model retirements" : "Model retirement schedule"}</h2>
    {!current ? <p className="text-sm text-muted" role="status">Loading the retirement schedule…</p>
      : current.error ? <div className="space-y-2 text-sm">
        <p role="alert">{current.error}</p>
        <Button type="button" size="sm" variant="outline" onClick={() => { setResult(undefined); retry((value) => value + 1); }}>
          Retry retirement schedule
        </Button>
      </div> : !current.retirements ? <p className="text-sm text-muted">The retirement schedule is unavailable on this gateway.</p>
        : current.retirements.length === 0 ? <p className="text-sm text-muted">This project has no model retirements in the current catalog.</p>
          : <ul className="divide-y divide-border" aria-label="Model retirements">
            {current.retirements.map(({ model, retire_at, retired, aliases, replacement_model }) => <li key={model} className="space-y-1 py-3">
              <div className="flex flex-wrap items-center justify-between gap-x-3">
                <ModelId model={model} />
                <p className="text-sm text-muted">{retired ? "Retired" : "Retires"} <ObservedTime value={retire_at} /></p>
              </div>
              {aliases.length > 0 && <p className="wrap-anywhere text-sm text-muted">Aliases · {aliases.join(", ")}</p>}
              {replacement_model && <div className="flex flex-wrap items-center gap-x-2 text-sm">
                <span className="text-muted">Suggested replacement</span><ModelId model={replacement_model} />
                {scope && <Link className="font-medium text-brand hover:underline" to={replacementUrl(scope, replacement_model)}>Compare replacement</Link>}
              </div>}
              {scope && <ModelRetirementImpact scope={scope} model={model} boundClient={boundClient} />}
            </li>)}
          </ul>}
  </section>;
}

function ReleaseCard({ release }: { release: Release }) {
  const heading = `catalog-release-${release.sequence}`;
  return <li>
    <article aria-labelledby={heading} className="grid gap-y-4 border-t border-border py-6 sm:grid-cols-[10rem_1fr] sm:gap-x-8">
      <div>
        <h2 id={heading} tabIndex={-1} className="text-xl font-semibold">Release {release.sequence}</h2>
        <p className="mt-1 text-xs text-muted"><ObservedTime value={release.observed_at} /></p>
        <p className="mt-1 text-xs text-muted">Since release {release.previous_sequence}</p>
      </div>
      <div className="space-y-4">
        {release.alias_promotions.length > 0 && <section aria-label="Alias promotions" className="border-l-2 border-brand bg-surface px-4 py-3">
          <h3 className="text-sm font-semibold">Alias promotions</h3>
          <ul className="mt-2 divide-y divide-border">
            {release.alias_promotions.map(({ alias, previous_model, model }) => <li key={alias} className="min-w-0 py-2">
              <code className="wrap-anywhere font-mono text-sm font-semibold">{alias}</code>
              <dl className="mt-1 grid grid-cols-[auto_minmax(0,1fr)] items-center gap-x-3 text-sm">
                <dt className="text-muted">Previous</dt>
                <dd><code className="wrap-anywhere text-xs">{previous_model}</code></dd>
                <dt className="font-medium">Promoted to</dt>
                <dd className="min-w-0"><ModelId model={model} /></dd>
              </dl>
            </li>)}
          </ul>
        </section>}
        {release.added_models.length > 0 && <section aria-label="Added models">
          <h3 className="flex items-center gap-2 text-sm font-semibold"><Plus className="h-4 w-4 text-brand" aria-hidden /> Added models</h3>
          <ul className="mt-1 divide-y divide-border">
            {release.added_models.map((model) => <li key={model}><ModelId model={model} /></li>)}
          </ul>
        </section>}
        {release.retired_models.length > 0 && <section aria-label="Retired models">
          <h3 className="flex items-center gap-2 text-sm font-semibold"><Minus className="h-4 w-4 text-muted" aria-hidden /> Retired models</h3>
          <ul className="mt-2 space-y-2">
            {release.retired_models.map((model) => <li key={model}>
              <code className="wrap-anywhere text-sm text-muted">{model}</code>
            </li>)}
          </ul>
        </section>}
      </div>
    </article>
  </li>;
}

function ReleaseFeed({ before }: { before: string | null }) {
  const { hash } = useLocation();
  const [feed, setFeed] = useState<Feed>();
  const [error, setError] = useState("");
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    if (!gatewayEnabled) return;
    const controller = new AbortController();
    const deadline = AbortSignal.timeout(10_000);
    const signal = AbortSignal.any([controller.signal, deadline]);
    const query = before === null ? "" : `?${new URLSearchParams({ before })}`;
    gatewayRequest<unknown>(`/v1/catalog/releases${query}`, { credentials: "omit", cache: "no-store", redirect: "error", signal })
      .then((body) => {
        signal.throwIfAborted();
        if (!isFeed(body)) {
          setError("The gateway returned an invalid release history.");
          return;
        }
        setFeed(body);
      })
      .catch((cause) => {
        if (!controller.signal.aborted) {
          setError(deadline.aborted ? "Reading release history timed out."
            : isGatewayEndpointUnavailable(cause) ? "Release history is unavailable on this gateway." : errorMessage(cause));
        }
      });
    return () => controller.abort();
  }, [before, attempt]);
  useEffect(() => {
    if (feed && /^#catalog-release-[1-9]\d*$/.test(hash)) {
      document.getElementById(hash.slice(1))?.focus();
    }
  }, [feed, hash]);
  if (!gatewayEnabled || feed?.enabled === false) return <p className="text-muted">Release history is unavailable for this catalog.</p>;
  if (error) return <div className="space-y-3" role="alert">
    <p>{error}</p>
    <Button variant="outline" onClick={() => { setError(""); setAttempt((value) => value + 1); }}>Retry release history</Button>
  </div>;
  if (!feed) return <p role="status" className="text-muted">Loading release history…</p>;
  return <>
    <div className="mb-4 flex flex-wrap items-center justify-between gap-3">
      <div>{feed.latest && <p className="text-sm text-muted">
        Latest observed release <strong className="text-fg">{feed.latest.sequence}</strong> · <ObservedTime value={feed.latest.observed_at} />
      </p>}</div>
      {feed.rss_path === releaseRssPath && <SubscribeToReleases />}
    </div>
    {feed.releases.length > 0 ? <ol aria-label="Catalog release history">
      {feed.releases.map((release) => <ReleaseCard key={release.sequence} release={release} />)}
    </ol> : <p className="border-t border-border py-6 text-muted">
      {before !== null ? "There are no earlier recorded model changes." : feed.latest
        ? "The catalog baseline is recorded. Changes will appear after the next publication."
        : "Waiting for the first observed catalog publication."}
    </p>}
    {(before !== null || feed.next_before !== null) && <nav aria-label="Catalog release pages" className="flex flex-wrap gap-3 border-t border-border pt-4">
      {before !== null && <Link to="/models/releases" className={buttonClass({ variant: "outline" })}>Latest releases</Link>}
      {feed.next_before !== null && <Link to={`?before=${feed.next_before}`} className={buttonClass({ variant: "outline" })}>Earlier releases</Link>}
    </nav>}
  </>;
}

export default function ModelReleases() {
  const [params] = useSearchParams();
  const before = params.get("before");
  return <Container className="max-w-4xl pb-14 pt-8 sm:pt-12">
    <Link to="/models" className="inline-flex items-center gap-2 text-sm text-muted hover:text-brand">
      <ArrowLeft className="h-4 w-4" aria-hidden /> Model catalog
    </Link>
    <header className="mb-8 mt-5">
      <h1 className="font-display text-4xl font-extrabold tracking-tight sm:text-5xl">Model releases</h1>
      <p className="mt-3 max-w-xl text-muted">Track additions, retirements, and alias promotions in the public catalog. Copy a concrete model ID to pin a release.</p>
      {gatewayEnabled && <Link className="mt-3 inline-block text-sm font-medium text-brand hover:underline"
        to="/compare?view=project&catalog=watch">Open project catalog watch</Link>}
    </header>
    {before === null && <ModelRetirements />}
    <ReleaseFeed key={before ?? "latest"} before={before} />
  </Container>;
}
