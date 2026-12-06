import { useEffect, useState, type ReactNode } from "react";
import { Link, useLocation, useNavigate, useSearchParams } from "react-router-dom";
import { ArrowLeft, ArrowLeftRight, ArrowUpRight, Link2, RefreshCw } from "lucide-react";
import { Badge, Button, buttonClass, Card, Input } from "@/components/ui";
import { useAuth } from "@/lib/auth";
import { withProject, type ProjectScope } from "@/lib/gateway";
import { useOrg } from "@/lib/org";
import { formatNanoUsd, providerLabel } from "@/surfaces/comparison/api";
import { costStateNames, statusNames } from "@/surfaces/comparison/RequestHistoryFilters";
import { ProjectStatus, useProject } from "@/surfaces/projects/ProjectScope";
import {
  comparisonError, comparisonReceiptId, comparisonUrl, readReceiptComparison, recordedCount, recordedNanos,
  type ComparisonReceipt,
} from "./requestComparisonData";
import { durationLabel } from "./traceTiming";

type Pair = readonly [string, string];
type LoadedPair = Awaited<ReturnType<typeof readReceiptComparison>>;
type Metric = { label: string; a?: bigint; b?: bigint; format: (value: bigint) => string; comparable?: boolean };
type MetricGroup = { title: string; help: string; rows: Metric[] };

const usd = (nanos: bigint) => formatNanoUsd(nanos.toString());
const integer = (value: bigint) => value.toLocaleString();
const milliseconds = (value: bigint) => `${integer(value)} ms`;
const microseconds = (value: bigint) => `${integer(value)} µs`;
const missing = <span className="text-muted"><span aria-hidden>—</span><span className="sr-only">Unavailable</span></span>;

function asInteger(value: unknown) {
  const count = recordedCount(value);
  return count === undefined ? undefined : BigInt(count);
}

function validPair([a, b]: Pair) {
  return comparisonReceiptId.test(a) && comparisonReceiptId.test(b) && a !== b;
}

function metricGroups(a: ComparisonReceipt, b: ComparisonReceipt): MetricGroup[] {
  const cost = (label: string, key: "estimated_usd_nanos" | "provider_reported_usd_nanos"
    | "supplier_settled_usd_nanos" | "fixture_reported_usd_nanos"): Metric => ({
    label, a: recordedNanos(a.receipt.costs[key]), b: recordedNanos(b.receipt.costs[key]), format: usd,
  });
  const tokens = (label: string, key: "input" | "output" | "reasoning" | "cached_input" | "cache_write_input"): Metric => ({
    label, a: asInteger(a.receipt.tokens?.[key]), b: asInteger(b.receipt.tokens?.[key]), format: integer,
  });
  const timing = (label: string, key: "time_to_send_ms" | "end_to_end_ms" | "send_to_first_stored_output_ms"): Metric => ({
    label, a: asInteger(a.receipt.timing[key]), b: asInteger(b.receipt.timing[key]), format: milliseconds,
  });
  const routing = (value: ComparisonReceipt) => {
    const observed = value.receipt.timing.routing_decision;
    return observed?.source === "gateway_admission_monotonic" ? asInteger(observed.duration_us) : undefined;
  };
  return [
    { title: "Cost", help: "USD amounts are grouped by their recorded source.", rows: [
      cost("Routing estimate", "estimated_usd_nanos"),
      cost("Provider reported", "provider_reported_usd_nanos"),
      cost("Supplier settled", "supplier_settled_usd_nanos"),
      cost("Fixture reported", "fixture_reported_usd_nanos"),
    ] },
    { title: "Token usage", help: "Provider-reported counts can include cached input and reasoning output.", rows: [
      tokens("Input tokens", "input"), tokens("Output tokens", "output"), tokens("Reasoning tokens", "reasoning"),
      tokens("Cached input tokens", "cached_input"), tokens("Cache write input tokens", "cache_write_input"),
    ] },
    {
      title: "Latency",
      help: "Gateway clocks. The provider window requires one recorded attempt and includes any wait to observe completion. Its delta requires matching adapter types.",
      rows: [
        { label: "Routing decision", a: routing(a), b: routing(b), format: microseconds },
        timing("Admission to send", "time_to_send_ms"),
        timing("Send to first stored output", "send_to_first_stored_output_ms"),
        {
          label: "Send to observed provider completion",
          a: asInteger(a.providerWindow?.ms), b: asInteger(b.providerWindow?.ms), format: milliseconds,
          comparable: a.providerWindow?.adapter === b.providerWindow?.adapter,
        },
        timing("Admission to terminal state", "end_to_end_ms"),
      ],
    },
  ];
}

function MetricTable({ title, help, rows }: MetricGroup) {
  return <Card className="min-w-0">
    <div className="space-y-1 p-4">
      <h3 className="font-semibold">{title}</h3>
      <p className="text-xs text-muted">{help}</p>
    </div>
    <div className="relative overflow-x-auto" role="region" aria-label={`${title} metrics`} tabIndex={0}>
      <table aria-label={title} className="w-full border-collapse text-sm">
        <thead className="border-y border-border bg-surface2 text-xs text-muted">
          <tr>
            <th scope="col" className="px-2 py-2 text-left sm:px-4">Metric</th>
            <th scope="col" className="px-1.5 py-2 text-right sm:px-3">A</th>
            <th scope="col" className="px-1.5 py-2 text-right sm:px-3">B</th>
            <th scope="col" className="whitespace-nowrap px-1.5 py-2 text-right sm:px-3">B − A</th>
          </tr>
        </thead>
        <tbody className="divide-y divide-border">
          {rows.map(({ label, a, b, format, comparable }) => {
            const delta = a !== undefined && b !== undefined && comparable !== false ? b - a : undefined;
            return <tr key={label}>
              <th scope="row" className="px-2 py-2 text-left text-xs font-medium sm:px-4 sm:text-sm">{label}</th>
              <td className="whitespace-nowrap px-1.5 py-2 text-right font-mono text-xs tabular-nums sm:px-3">{a === undefined ? missing : format(a)}</td>
              <td className="whitespace-nowrap px-1.5 py-2 text-right font-mono text-xs tabular-nums sm:px-3">{b === undefined ? missing : format(b)}</td>
              <td className="px-1.5 py-2 text-right font-mono text-xs tabular-nums sm:px-3">
                {delta !== undefined ? <span className="whitespace-nowrap">{`${delta < 0n ? "−" : delta > 0n ? "+" : ""}${format(delta < 0n ? -delta : delta)}`}</span>
                  : a !== undefined && b !== undefined && comparable === false ? <span className="text-muted">Different adapters</span> : missing}
              </td>
            </tr>;
          })}
        </tbody>
      </table>
    </div>
  </Card>;
}

function ReceiptCard({ label, receipt, attempts, providerWindow, historyUrl }: ComparisonReceipt & {
  label: "A" | "B"; historyUrl: string;
}) {
  const route = receipt.route;
  const history = new URLSearchParams(historyUrl.slice(historyUrl.indexOf("?") + 1));
  history.set("request_id", receipt.id);
  const requestUrl = `${historyUrl.split("?")[0]}?${history}`;
  const first = route.initial_offer_id && (route.initial_provider
    ? `${providerLabel(route.initial_provider)} · ${route.initial_offer_id}` : route.initial_offer_id);

  const rows: readonly [string, ReactNode][] = [
    ["Requested model", route.requested_model],
    ["Recorded provider", providerLabel(route.provider)],
    ["Recorded offer", route.offer_id],
    ["Admitted offer", first],
    ["Service tier", route.service_tier],
    ["Downstream model", route.reported_upstream_model],
    ["Downstream provider", route.reported_upstream_provider],
    ["Offer switches", recordedCount(route.offer_switches)],
    ["Same-offer retries", recordedCount(route.same_offer_retries)],
    ["Cost state", costStateNames[receipt.costs.state]],
    ["Provider completion clock", providerWindow && `${durationLabel(providerWindow.ms)} · ${providerWindow.adapter.replaceAll("_", " ")}`],
    ["Outcome code", route.outcome_code],
  ];

  return <Card className="min-w-0 p-4 sm:p-5">
    <div className="mb-3 flex flex-wrap items-center gap-2">
      <Badge tone="brand">Receipt {label}</Badge>
      <Badge tone={receipt.status === "succeeded" ? "green" : receipt.status === "failed" ? "red" : "muted"}>{statusNames[receipt.status]}</Badge>
    </div>
    <h3 className="wrap-anywhere text-lg font-semibold">{route.model}</h3>
    <Link to={requestUrl} aria-label={`Open receipt ${label} trace`}
      className="mt-1 inline-flex items-center gap-1 font-mono text-xs text-brand hover:underline">
      <span className="wrap-anywhere">{receipt.id}</span><ArrowUpRight className="size-3 shrink-0" aria-hidden />
    </Link>
    <dl className="mt-4 grid grid-cols-[minmax(0,1fr)_minmax(0,1.15fr)] gap-x-3 gap-y-2 text-xs">
      {rows.map(([name, value]) => <div className="contents" key={name}>
        <dt className="text-muted">{name}</dt>
        <dd className="wrap-anywhere">{value ?? missing}</dd>
      </div>)}
    </dl>
    <h4 className="mb-2 mt-5 text-sm font-semibold">Recorded route path</h4>
    {attempts.length > 0 ? <ol className="space-y-2" aria-label={`Receipt ${label} route path`}>
      {attempts.map((attempt, index) => <li key={index} className="min-w-0 rounded-lg border border-border px-3 py-2 text-xs">
        <div className="mb-1 flex flex-wrap items-center justify-between gap-1">
          <span className="font-medium">Step {index + 1}</span>
          <span className="text-muted">{attempt.diagnostic ?? attempt.state.replaceAll("_", " ")}</span>
        </div>
        <Link to={`${requestUrl}&step=${encodeURIComponent(attempt.step_id)}`} className="wrap-anywhere font-mono text-brand hover:underline">
          {attempt.offer_id}<ArrowUpRight className="ml-1 inline size-3" aria-hidden />
        </Link>
        {attempt.provider && <p className="mt-1 text-muted">{providerLabel(attempt.provider)}</p>}
        {attempt.catalog_model && <p className="mt-1 wrap-anywhere text-muted">{attempt.catalog_model}</p>}
        {attempt.nextOffer && <p className="mt-1 wrap-anywhere text-muted">Next offer {attempt.nextOffer}</p>}
      </li>)}
    </ol> : <p className="text-xs text-muted">No recorded provider path.</p>}
  </Card>;
}

function ComparisonEvidence({ scope, pair, boundClient, history, revision }: {
  scope: ProjectScope; pair: Pair; boundClient?: string | null; history: string; revision: number;
}) {
  const [a, b] = pair;
  const { account_id, project_id } = scope;
  const [result, setResult] = useState<{ loaded: LoadedPair } | { error: string }>();
  useEffect(() => {
    const controller = new AbortController();
    readReceiptComparison({ account_id, project_id }, [a, b], boundClient, controller.signal).then((loaded) => {
      if (!controller.signal.aborted) setResult({ loaded });
    }).catch((cause: unknown) => {
      if (!controller.signal.aborted) setResult({ error: comparisonError(cause) });
    });
    return () => controller.abort();
  }, [a, b, account_id, boundClient, project_id, revision]);

  if (!result) return <p role="status" className="p-4 text-sm text-muted">Reading both receipts…</p>;
  if ("error" in result) return <p role="alert" className="p-4 text-sm text-muted">{result.error}</p>;
  const [left, right] = result.loaded;
  return <section aria-label="Receipt comparison results" className="min-w-0 space-y-4">
    <p role="status" className="text-sm text-muted">Client {left.receipt.client_ref ?? "unattributed"}. Deltas show B minus A for recorded, comparable values.</p>
    <div className="grid min-w-0 gap-3 md:grid-cols-2">
      <ReceiptCard label="A" {...left} historyUrl={history} />
      <ReceiptCard label="B" {...right} historyUrl={history} />
    </div>
    {metricGroups(left, right).map(group => <MetricTable key={group.title} {...group} />)}
  </section>;
}

function Workspace({ scope, boundClient, pair, mismatch, history }: {
  scope: ProjectScope; boundClient?: string | null; pair: Pair; mismatch: boolean; history: string;
}) {
  const { pathname } = useLocation();
  const navigate = useNavigate();
  const [a, setA] = useState(pair[0]);
  const [b, setB] = useState(pair[1]);
  const [revision, setRevision] = useState(0);
  const [copyStatus, setCopyStatus] = useState("");
  const linked = Boolean(pair[0] || pair[1]);
  const valid = !mismatch && validPair(pair);
  const cleanDraft: Pair = [a.trim(), b.trim()];

  function compare(next: Pair) {
    setCopyStatus("");
    if (valid && pair[0] === next[0] && pair[1] === next[1]) setRevision(value => value + 1);
    else navigate(comparisonUrl(pathname, scope, next));
  }

  async function copyLink() {
    try {
      const url = new URL(comparisonUrl(pathname, scope, pair), window.location.origin);
      await navigator.clipboard.writeText(url.href);
      setCopyStatus("Comparison link copied.");
    } catch {
      setCopyStatus("Copy the link from your browser’s address bar.");
    }
  }

  return <div className="min-w-0 space-y-4">
    <Card className="space-y-4 p-4 sm:p-5">
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div>
          <h2 className="text-lg font-semibold">Compare receipts</h2>
          <p className="mt-1 text-sm text-muted">Compare recorded routing, cost, token usage, and timing for two requests from the same project and client.</p>
        </div>
        <Link to={history} className={buttonClass({ variant: "ghost", size: "sm" })}>
          <ArrowLeft className="size-4" aria-hidden /> Request history
        </Link>
      </div>
      <form className="space-y-3" onSubmit={event => { event.preventDefault(); if (validPair(cleanDraft)) compare(cleanDraft); }}>
        <div className="grid gap-3 sm:grid-cols-2">
          <label className="min-w-0 space-y-1 text-xs font-medium">
            <span>Receipt A</span>
            <Input value={a} onChange={event => setA(event.target.value)} maxLength={64}
              autoComplete="off" autoCapitalize="none" spellCheck={false} placeholder="req_…" className="font-mono" />
          </label>
          <label className="min-w-0 space-y-1 text-xs font-medium">
            <span>Receipt B</span>
            <Input value={b} onChange={event => setB(event.target.value)} maxLength={64}
              autoComplete="off" autoCapitalize="none" spellCheck={false} placeholder="req_…" className="font-mono" />
          </label>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <Button type="submit" size="sm" disabled={!validPair(cleanDraft)}>Compare receipts</Button>
          {valid && <>
            <Button type="button" size="sm" variant="outline" onClick={() => compare([pair[1], pair[0]])}>
              <ArrowLeftRight className="size-4" aria-hidden /> Swap A and B
            </Button>
            <Button type="button" size="sm" variant="outline" onClick={() => { setCopyStatus(""); setRevision(value => value + 1); }}>
              <RefreshCw className="size-4" aria-hidden /> Refresh comparison
            </Button>
            <Button type="button" size="sm" variant="ghost" onClick={() => void copyLink()}>
              <Link2 className="size-4" aria-hidden /> Copy comparison link
            </Button>
          </>}
        </div>
        {copyStatus && <p role="status" className="text-xs text-muted">{copyStatus}</p>}
      </form>
      {mismatch ? <p role="alert" className="text-sm text-muted">This comparison link belongs to a different organization.</p>
        : linked && !valid ? <p role="alert" className="text-sm text-muted">Enter two different TokenCraft request IDs.</p>
          : !linked ? <p className="text-xs text-muted">Select two rows in Request history or paste their request IDs above.</p> : null}
    </Card>
    {valid && <ComparisonEvidence key={revision} scope={scope} pair={pair} boundClient={boundClient} history={history} revision={revision} />}
  </div>;
}

export default function RequestComparisonPage() {
  const { user } = useAuth();
  const { withScope } = useOrg();
  const { project, scope } = useProject();
  const [params] = useSearchParams();
  if (!project || !scope || !user) return <Card className="p-4"><ProjectStatus /></Card>;
  if (project.role === "billing_viewer") return <Card className="p-4"><p role="alert">Request access is required to compare receipts.</p></Card>;
  const mismatch = params.has("account_id") && params.get("account_id") !== scope.account_id;
  const pair: Pair = mismatch ? ["", ""] : [params.get("a") ?? "", params.get("b") ?? ""];
  return <Workspace
    key={JSON.stringify([user.id, scope.account_id, scope.project_id, project.client_ref, project.role, ...pair])}
    scope={scope} boundClient={project.client_ref} pair={pair} mismatch={mismatch}
    history={withProject(withScope("/requests"), scope.project_id, scope.account_id)} />;
}
