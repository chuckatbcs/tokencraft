import { useEffect, useId, useState } from "react";
import { ArrowUpRight } from "lucide-react";
import { Button, Card } from "@/components/ui";
import { gatewayEnabled, gatewayRequest, isGatewayEndpointUnavailable, type ProjectScope } from "@/lib/gateway";

const identifier = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,63}$/;
const units = {
  score: "score", percent: "%", ratio: "ratio", count: "count",
  seconds: "s", milliseconds: "ms", tokens_per_second: "tokens/s",
} as const;
const unitLabels = {
  score: "Score", percent: "Percent", ratio: "Ratio", count: "Count",
  seconds: "Seconds", milliseconds: "Milliseconds", tokens_per_second: "Tokens per second",
} as const;
type Unit = keyof typeof units;
type Series = {
  id: string; source: string; task: string; metric: string; unit: Unit;
  direction: "higher_is_better" | "lower_is_better"; as_of: string;
  minimum: number; maximum: number; citation_url?: string; coding_quality?: boolean;
  scores: { model: string; value: number }[];
};
type Report = { version: 1; models: { requested_model: string; resolved_model: string }[]; series: Series[] };
type Reading = { key: string; report?: Report; error?: boolean };
const numbers = new Intl.NumberFormat(undefined, { maximumSignificantDigits: 15 });
const dates = new Intl.DateTimeFormat(undefined, { dateStyle: "medium", timeZone: "UTC" });

const label = (text: unknown, maximum: number) => typeof text === "string" && !!text.trim() && text.length <= maximum;
const modelId = (name: unknown) => typeof name === "string" && identifier.test(name);
function dateValue(value: string) {
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return;
  const date = new Date(`${value}T00:00:00Z`);
  return Number.isFinite(date.valueOf()) && date.toISOString().slice(0, 10) === value ? date : undefined;
}

function validReport(report: Report, requested: string[]) {
  if (report?.version !== 1 || !Array.isArray(report.models) || report.models.length > requested.length
      || report.models.some((model) => !model || !requested.includes(model.requested_model) || !modelId(model.resolved_model))
      || new Set(report.models.map((model) => model.requested_model)).size !== report.models.length
      || !Array.isArray(report.series) || report.series.length > 32) return false;
  const resolved = new Set(report.models.map((model) => model.resolved_model));
  return report.series.every((series) =>
    !!series && modelId(series.id) && label(series.source, 96) && label(series.task, 160) && label(series.metric, 96)
    && Object.hasOwn(units, series.unit) && ["higher_is_better", "lower_is_better"].includes(series.direction)
    && !!dateValue(series.as_of) && Number.isFinite(series.minimum) && Number.isFinite(series.maximum)
    && series.minimum < series.maximum && Math.abs(series.minimum) <= 1e9 && Math.abs(series.maximum) <= 1e9
    && Array.isArray(series.scores) && series.scores.length > 0 && series.scores.length <= resolved.size
    && series.scores.every((score) => !!score && resolved.has(score.model) && Number.isFinite(score.value)
      && score.value >= series.minimum && score.value <= series.maximum)
    && new Set(series.scores.map((score) => score.model)).size === series.scores.length
  ) && new Set(report.series.map((series) => series.id)).size === report.series.length;
}

function sourceLink(value: unknown) {
  if (typeof value !== "string" || value.length > 1024 || /[\p{Cc}\s\\]/u.test(value)) return;
  const authority = /^https:\/\/([^/?#]+)/.exec(value)?.[1];
  if (!authority || authority.includes("@")) return;
  try {
    const url = new URL(value);
    if (url.protocol === "https:" && url.hostname && !url.username && !url.password) return url;
  } catch {
    return;
  }
}

function formatScore(value: number, unit: Unit) {
  const number = numbers.format(value);
  if (unit === "score" || unit === "ratio" || unit === "count") return number;
  return unit === "percent" ? `${number}%` : `${number} ${units[unit]}`;
}

export function ModelBenchmarks({ models, scope, quiet = false, modelName = (model) => model }: {
  models: readonly string[]; scope?: ProjectScope; quiet?: boolean; modelName?: (model: string) => string;
}) {
  const heading = useId();
  const [retried, setRetried] = useState(0);
  const [reading, setReading] = useState<Reading>();
  const selected = models.join(",");
  const account = scope?.account_id;
  const project = scope?.project_id;
  const key = JSON.stringify([account, project, selected, retried]);
  useEffect(() => {
    if (!gatewayEnabled || !selected) return;
    const controller = new AbortController();
    const timeout = AbortSignal.timeout(8_000);
    const path = account && project ? "/v1/catalog/benchmarks/scoped" : "/v1/catalog/benchmarks";
    const query = new URLSearchParams({ models: selected });
    if (account && project) {
      query.set("account_id", account);
      query.set("project_id", project);
    }
    void gatewayRequest<Report>(`${path}?${query}`, {
      signal: AbortSignal.any([controller.signal, timeout]), cache: "no-store", redirect: "error",
    }).then((report) => {
      if (controller.signal.aborted) return;
      if (!validReport(report, selected.split(","))) throw new Error("Invalid benchmark evidence");
      setReading({ key, report });
    }).catch((error) => {
      if (controller.signal.aborted) return;
      if (quiet && isGatewayEndpointUnavailable(error)) setReading({ key });
      else setReading({ key, error: true });
    });
    return () => controller.abort();
  }, [account, project, key, selected, quiet]);
  if (!gatewayEnabled || !selected) return null;
  const current = reading?.key === key ? reading : undefined;
  if (quiet && !current?.error && !current?.report?.series.length) return null;
  return <section aria-labelledby={heading} className="space-y-3">
    <h2 id={heading} className="font-display text-xl font-semibold">Benchmarks</h2>
    {!current && <p role="status" className="text-sm text-muted">Loading benchmark evidence…</p>}
    {current?.error && <div className="flex flex-wrap items-center gap-2">
      <p role="alert" className="text-sm text-muted">Benchmark evidence is unavailable.</p>
      <Button type="button" variant="outline" size="sm" onClick={() => setRetried((value) => value + 1)}>Retry benchmarks</Button>
    </div>}
    {current?.report?.series.length === 0 &&
      <p className="text-sm text-muted">No reviewed benchmark scores are published for these models.</p>}
    {current?.report?.series.map((series) => <SeriesCard key={series.id} series={series}
      models={current.report!.models} modelName={modelName} />)}
  </section>;
}

function SeriesCard({ series, models, modelName }: {
  series: Series; models: Report["models"]; modelName: (model: string) => string;
}) {
  const link = sourceLink(series.citation_url);
  const observed = dateValue(series.as_of)!;
  const scores = new Map(series.scores.map(({ model, value }) => [model, value]));
  return <Card className="min-w-0 space-y-3 p-4">
    <div className="space-y-1">
      <h3 className="wrap-break-word text-base font-semibold">{series.task}</h3>
      <p className="wrap-break-word text-sm text-muted">{series.metric} · {unitLabels[series.unit]} · {series.direction === "higher_is_better" ? "Higher is better" : "Lower is better"}</p>
      {series.coding_quality === true && <p className="wrap-anywhere text-xs text-muted">
        Auto Code series ID <code className="font-mono text-fg">{series.id}</code> · Routing evidence expires 90 days after observation.
      </p>}
      <p className="flex flex-wrap gap-x-2 text-xs text-muted">
        {link ? <a className="inline-flex max-w-full items-center gap-1 wrap-break-word text-brand hover:underline"
          href={link.href} target="_blank" rel="noopener noreferrer" referrerPolicy="no-referrer">
          <span className="min-w-0">{series.source}</span>
          <ArrowUpRight className="size-3 shrink-0" aria-hidden />
        </a> : <span className="min-w-0 wrap-break-word">{series.source}</span>}
        <span>As of <time dateTime={series.as_of}>{dates.format(observed)}</time></span>
        <span>{formatScore(series.minimum, series.unit)} to {formatScore(series.maximum, series.unit)}</span>
      </p>
    </div>
    <dl className="grid gap-3 sm:grid-cols-2 xl:grid-cols-3">
      {models.map(({ requested_model: requested, resolved_model: resolved }) => {
        const value = scores.get(resolved);
        return <div key={requested} className="min-w-0 space-y-1 rounded-lg bg-surface2/70 p-3">
          <dt className="wrap-break-word text-sm font-medium">{modelName(requested)}
            {requested !== resolved && <span className="block text-xs text-muted">Resolves to {resolved}</span>}
          </dt>
          <dd className="font-semibold tabular-nums">{value !== undefined ? formatScore(value, series.unit)
            : <span className="text-sm font-normal text-muted">No score</span>}</dd>
          {value !== undefined && <div className="h-1.5 overflow-hidden rounded-full bg-border" aria-hidden>
            <div className="h-full bg-brand" style={{ width: `${100 * (value - series.minimum) / (series.maximum - series.minimum)}%` }} />
          </div>}
        </div>;
      })}
    </dl>
  </Card>;
}
