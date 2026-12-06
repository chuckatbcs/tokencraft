import { useCallback, useEffect, useRef, useState } from "react";
import { Link } from "react-router-dom";
import { Badge, Button, Select } from "@/components/ui";
import { useAuth } from "@/lib/auth";
import { ApiError, isDefiniteClientRejection } from "@/lib/api";
import { scheduleDeadline } from "@/lib/deadline";
import { errorMessage, withProject, type ProjectScope } from "@/lib/gateway";
import { useOrg } from "@/lib/org";
import { dollarText } from "@/lib/routing-policy";
import { useScopedPolling } from "@/lib/useScopedPolling";
import { providerLabel, type Trace } from "@/surfaces/comparison/api";
import { statusNames } from "@/surfaces/comparison/RequestHistoryFilters";
import { ClassifierTaxonomy } from "@/surfaces/projects/ProjectClassifiers";
import { ProjectDisclosure } from "@/surfaces/projects/ProjectDisclosure";
import {
  classifierName, classifiersApi, readClassificationSource, sameClassification,
  type ClassificationIntent, type Classifier,
} from "@/surfaces/projects/classifiersApi";

type Review = { classifier: Classifier; text: string; deadline: number };
const alertClass = "text-sm text-rose-600 dark:text-rose-300";
const when = new Intl.DateTimeFormat(undefined, { dateStyle: "medium", timeStyle: "short" });

function readPending(key: string | undefined): ClassificationIntent | undefined {
  if (!key) return;
  try {
    const entry = JSON.parse(sessionStorage.getItem(key) ?? "null") as Partial<ClassificationIntent> | null;
    if (entry && typeof entry.classifier === "string" && classifierName.test(entry.classifier) &&
        typeof entry.revision === "number" && Number.isSafeInteger(entry.revision) && entry.revision > 0 && entry.revision <= 2_147_483_647) {
      return { classifier: entry.classifier, revision: entry.revision };
    }
  } catch { /* A scoped read still recovers existing runs if browser storage is unavailable. */ }
}

export function RequestClassifications({ scope, trace }: { scope: ProjectScope; trace: Trace }) {
  const { current, withScope } = useOrg();
  const { user } = useAuth();
  const canClassify = current?.account_id === scope.account_id && (current.role === "admin" || current.role === "owner");
  const identity = JSON.stringify([user?.id, scope.account_id, scope.project_id, trace.client_ref, trace.id, canClassify]);
  return <div className="mt-4">
    <ProjectDisclosure title="Classifications" description="Review labels and classify retained chat on demand" unmountOnClose>
      <ClassificationDetail key={identity} scope={scope} trace={trace} canClassify={canClassify}
        storageKey={user?.id && canClassify ? `tokencraft.classifications/v1/${identity}` : undefined}
        history={withProject(withScope("/requests"), scope.project_id)}
        settings={withProject(withScope("/projects/classifiers"), scope.project_id)} />
    </ProjectDisclosure>
  </div>;
}

function ClassificationDetail({ scope, trace, canClassify, storageKey, history, settings }: {
  scope: ProjectScope; trace: Trace; canClassify: boolean; storageKey?: string; history: string; settings: string;
}) {
  const { account_id, project_id } = scope;
  const { id, client_ref: client = null } = trace;
  const canReview = canClassify && !trace.content_removed_at;
  const [configs, setConfigs] = useState<Classifier[]>();
  const [configError, setConfigError] = useState("");
  const [configReload, setConfigReload] = useState(0);
  const [selection, setSelection] = useState(() => readPending(storageKey)?.classifier ?? "");
  const [before, setBefore] = useState<string>();
  const [review, setReview] = useState<Review>();
  const [consent, setConsent] = useState(false);
  const [recovery, setRecovery] = useState(() => readPending(storageKey));
  const [prior, setPrior] = useState<string>();
  const [busy, setBusy] = useState<"review" | "check" | "send">();
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [retryAt, setRetryAt] = useState(0);
  const operation = useRef<AbortController | null>(null);
  const eligible = configs?.filter((config) => config.enabled && config.model !== trace.model);
  const current = eligible?.find((config) => config.slug === selection);

  const readLabels = useCallback(async (scope: ProjectScope, parent: string, signal: AbortSignal) => {
    const page = await classifiersApi.labels(scope, parent, client, signal, { before });
    return {
      data: page, validator: null,
      delay: page.data.some((row) => row.status === "queued" || row.status === "running") ? 2_000 : 15_000,
    };
  }, [before, client]);
  const observed = useScopedPolling(scope, id, readLabels, {
    version: before, timeoutMessage: "Timed out reading classification receipts.",
  });

  useEffect(() => () => operation.current?.abort(), []);
  useEffect(() => {
    if (!canReview) return;
    const controller = new AbortController();
    const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(10_000)]);
    setConfigError("");
    classifiersApi.list({ account_id, project_id }, signal).then((result) => {
      signal.throwIfAborted();
      setConfigs(result);
    }).catch((cause) => { if (!controller.signal.aborted) setConfigError(errorMessage(cause)); });
    return () => controller.abort();
  }, [account_id, project_id, canReview, configReload]);

  useEffect(() => {
    if (!review) return;
    if (!canReview) {
      setReview(undefined);
      setConsent(false);
      return;
    }
    return scheduleDeadline(review.deadline, () => {
      setReview(undefined);
      setConsent(false);
      setNotice("The warm review expired. Review the current request before classifying.");
    });
  }, [review, canReview]);
  useEffect(() => { if (retryAt) return scheduleDeadline(retryAt, () => setRetryAt(0)); }, [retryAt]);

  function savePending(intent?: ClassificationIntent) {
    setRecovery(intent);
    if (!storageKey) return;
    try {
      if (intent) sessionStorage.setItem(storageKey, JSON.stringify(intent));
      else sessionStorage.removeItem(storageKey);
    } catch { /* The receipt remains recoverable through the scoped gateway. */ }
  }

  function accept(receiptId: string) {
    savePending();
    setPrior(receiptId);
    setReview(undefined);
    setConsent(false);
    setBefore(undefined);
    setNotice("Classification receipt confirmed.");
    observed.refresh();
  }

  async function run(action: NonNullable<typeof busy>, perform: (signal: AbortSignal) => Promise<void>) {
    if (operation.current || retryAt > Date.now()) return;
    const controller = new AbortController();
    operation.current = controller;
    const deadline = AbortSignal.timeout(12_000);
    const signal = AbortSignal.any([controller.signal, deadline]);
    setError("");
    setNotice("");
    setBusy(action);
    try {
      await perform(signal);
    } catch (cause) {
      if (!controller.signal.aborted) {
        if (action === "send" && isDefiniteClientRejection(cause, signal) && cause.status !== 429) savePending();
        if (cause instanceof ApiError && cause.retryAfterMs !== undefined) setRetryAt(Date.now() + cause.retryAfterMs);
        setError(deadline.aborted ? "The gateway timed out. Check the existing classification receipt before retrying." : errorMessage(cause));
      }
    } finally {
      operation.current = null;
      if (!controller.signal.aborted) setBusy(undefined);
    }
  }

  async function lookup(intent: ClassificationIntent, signal: AbortSignal) {
    const page = await classifiersApi.labels(scope, id, client, signal, intent);
    signal.throwIfAborted();
    return page.data[0]?.request_id;
  }

  function prepare(config: Classifier) {
    const intent = { classifier: config.slug, revision: config.revision };
    void run("review", async (signal) => {
      setReview(undefined);
      setConsent(false);
      const found = await lookup(intent, signal);
      if (found) { accept(found); return; }
      const source = await readClassificationSource(scope, id, client, signal);
      signal.throwIfAborted();
      setReview({ classifier: config, ...source });
    });
  }

  function check(intent: ClassificationIntent) {
    void run("check", async (signal) => {
      const found = await lookup(intent, signal);
      if (found) { accept(found); return; }
      setNotice("No receipt has been confirmed. Review this revision again before retrying.");
    });
  }

  function submit() {
    if (!review || !canReview || !consent || review.deadline <= Date.now()) return;
    const intent = { classifier: review.classifier.slug, revision: review.classifier.revision };
    void run("send", async (signal) => {
      const found = await lookup(intent, signal);
      if (found) { accept(found); return; }
      if (review.deadline <= Date.now()) {
        setReview(undefined);
        setConsent(false);
        setNotice("The warm review expired. Review the current request before classifying.");
        return;
      }
      savePending(intent);
      setReview(undefined);
      setConsent(false);
      const receipt = await classifiersApi.submit(scope, id, intent, signal);
      signal.throwIfAborted();
      accept(receipt);
    });
  }

  const retrying = retryAt > Date.now();
  const ready = current && (!recovery || sameClassification(recovery, { classifier: current.slug, revision: current.revision }));
  const manage = <Link to={settings} className="shrink-0 text-sm text-brand hover:underline">Manage classifiers</Link>;
  return <div className="space-y-4">
    {canClassify && <div className="space-y-3 rounded-lg border border-border p-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h3 className="text-sm font-semibold">Classify retained chat</h3>{manage}
      </div>
      {!canReview && <p className="text-sm text-muted">The source content was removed. Existing receipts are listed below.</p>}
      {canReview && !configs && !configError && <p className="text-sm text-muted" role="status">Loading classifier settings…</p>}
      {canReview && configError && <div className="space-y-2">
        <p className={alertClass} role="alert">{configError}</p>
        <Button type="button" size="sm" variant="outline" onClick={() => setConfigReload((value) => value + 1)}>Retry classifier settings</Button>
      </div>}
      {canReview && eligible?.length === 0 && <p className="text-sm text-muted">Enable a classifier with a model distinct from this request’s model.</p>}
      {canReview && !!eligible?.length && <div className="grid gap-2 sm:grid-cols-[1fr_auto] sm:items-end">
        <div className="space-y-1">
          <p className="text-sm font-medium">Published classifier</p>
          <Select aria-label="Published classifier" value={selection} placeholder="Select a classifier" disabled={!!busy}
            options={eligible.map((config) => ({ value: config.slug, label: `${config.slug} · revision ${config.revision}` }))}
            onValueChange={(value) => {
              setSelection(value);
              setReview(undefined);
              setConsent(false);
              setError("");
            }} />
        </div>
        <Button type="button" variant="outline" disabled={!ready || !!busy || retrying} onClick={() => ready && current && prepare(current)}>
          {busy === "review" ? "Checking retained input…" : "Review input and cost"}
        </Button>
      </div>}
      {canReview && review && review.deadline > Date.now() && <div className="space-y-3 border-t border-border pt-3">
        <div className="flex flex-wrap gap-x-3 gap-y-1 text-sm">
          <span className="font-semibold">{review.classifier.slug} · revision {review.classifier.revision}</span>
          <span className="wrap-anywhere">{review.classifier.model}</span>
          <span>Maximum estimate ${dollarText(review.classifier.max_cost_usd_nanos)} USD</span>
        </div>
        <ClassifierTaxonomy taxonomy={review.classifier.taxonomy} />
        <p className="text-xs text-muted">The classifier receives this final retained user message as source data, along with the taxonomy above. The configured route must declare zero upstream retention.</p>
        <pre aria-label="Final retained user message" className="max-h-48 overflow-auto whitespace-pre-wrap wrap-anywhere rounded-lg border border-border bg-surface2 p-3 font-mono text-xs">{review.text}</pre>
        <label className="flex items-start gap-2 text-sm">
          <input type="checkbox" className="mt-0.5" checked={consent} disabled={!!busy} onChange={(event) => setConsent(event.target.checked)} />
          I approve sending this text and the estimated cost cap.
        </label>
        <div className="flex flex-wrap gap-2">
          <Button type="button" disabled={!consent || !!busy || retrying} onClick={submit}>{busy === "send" ? "Confirming…" : "Classify request"}</Button>
          <Button type="button" variant="ghost" disabled={!!busy} onClick={() => { setReview(undefined); setConsent(false); }}>Close review</Button>
        </div>
      </div>}
      {recovery && <div className="space-y-2 text-sm">
        <p className="text-muted">Check the receipt for {recovery.classifier} revision {recovery.revision} before retrying.</p>
        <div className="flex flex-wrap gap-2">
          <Button type="button" size="sm" variant="outline" disabled={!!busy || retrying} onClick={() => check(recovery)}>
            {busy === "check" ? "Checking…" : "Check classification receipt"}
          </Button>
          <Button type="button" size="sm" variant="ghost" disabled={!!busy} onClick={() => { savePending(); setNotice(""); }}>
            Dismiss receipt check
          </Button>
        </div>
      </div>}
      {retrying && <p className="text-sm text-muted" role="status">The gateway requested a brief pause. Retry when the controls are available.</p>}
      {notice && <p className="text-sm text-muted" role="status">{notice}</p>}
      {error && <p className={alertClass} role="alert">{error}</p>}
      {prior && <Link to={`${history}&request_id=${encodeURIComponent(prior)}`} className="text-sm text-brand hover:underline">Open confirmed classifier receipt</Link>}
    </div>}
    {observed.loading && <p className="text-sm text-muted" role="status">Loading classification receipts…</p>}
    {observed.error && <div className="space-y-2">
      <p className={alertClass} role="alert">{observed.error}</p>
      <Button type="button" variant="outline" size="sm" onClick={observed.refresh}>Refresh classifications</Button>
    </div>}
    {!observed.error && observed.data && <>
      {observed.data.data.length === 0 && <p className="text-sm text-muted">No classification receipts on this page.</p>}
      <ul className="divide-y divide-border">
        {observed.data.data.map((row) => <li key={row.request_id} className="space-y-2 py-2.5 text-sm">
          <div className="flex flex-wrap items-center gap-2">
            <span className="wrap-anywhere font-medium">{row.classifier} · revision {row.revision}</span>
            <Badge tone={row.status === "succeeded" ? "green" : "muted"}>{statusNames[row.status]}</Badge>
            <time className="text-xs text-muted" dateTime={row.created_at}>{when.format(new Date(row.created_at))}</time>
          </div>
          <p className="wrap-anywhere text-xs text-muted">{row.model} · {providerLabel(row.provider)}</p>
          {row.labels && !trace.content_removed_at
            ? <dl className="flex flex-wrap gap-x-3 gap-y-1">{Object.entries(row.labels).map(([dimension, label]) =>
              <div key={dimension} className="min-w-0 rounded-md border border-border px-2 py-1"><dt className="wrap-anywhere text-xs text-muted">{dimension}</dt>
                <dd className="wrap-anywhere font-mono text-xs">{label}</dd></div>)}</dl>
            : row.status === "succeeded" && <p className="text-xs text-muted">Labels have no retained result.</p>}
          {row.error_code && <p className="wrap-anywhere font-mono text-xs text-muted">{row.error_code}</p>}
          <Link to={`${history}&request_id=${encodeURIComponent(row.request_id)}`} className="font-medium text-brand hover:underline">Open classifier receipt</Link>
        </li>)}
      </ul>
      <div className="flex flex-wrap gap-2">
        {before && <Button type="button" size="sm" variant="ghost" onClick={() => setBefore(undefined)}>Newest classifications</Button>}
        {observed.data.next_before && <Button type="button" size="sm" variant="outline" onClick={() => setBefore(observed.data?.next_before ?? undefined)}>Older classifications</Button>}
      </div>
    </>}
  </div>;
}
