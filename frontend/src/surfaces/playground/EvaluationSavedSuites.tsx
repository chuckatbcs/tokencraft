import { useEffect, useRef, useState } from "react";
import { BookMarked } from "lucide-react";
import { Button, Input, Select } from "@/components/ui";
import { ApiError } from "@/lib/api";
import { type ProjectScope } from "@/lib/gateway";
import { validEvaluationSuiteSlug, evaluationSuitesApi, suiteCases, type SavedEvaluationSuite, type SuiteSummary } from "./evaluationSuitesApi";

type Props = {
  scope: ProjectScope;
  clientRef: string | undefined;
  active: boolean;
  canSave: boolean;
  raw: string;
  loaded?: SavedEvaluationSuite;
  onLoad: (suite: SavedEvaluationSuite, replacedDraft: string) => void;
};

function mergeSuites(earlier: SuiteSummary[] | undefined, observed: SuiteSummary[]) {
  const suites = new Map(earlier?.map(item => [item.slug, item]));
  for (const item of observed) {
    if ((suites.get(item.slug)?.revision ?? 0) <= item.revision) suites.set(item.slug, item);
  }
  return [...suites.values()].sort((left, right) => left.slug < right.slug ? -1 : left.slug > right.slug ? 1 : 0);
}

export function EvaluationSavedSuites(props: Props) {
  const { scope, clientRef, active, canSave } = props;
  const [open, setOpen] = useState(false);
  return <details open={open} onToggle={event => setOpen(event.currentTarget.open)} className="rounded-lg border border-border">
    <summary className="flex min-h-10 cursor-pointer items-center gap-2 px-3 py-2 text-sm font-semibold">
      <BookMarked className="size-4 text-brand" aria-hidden /> Saved suites
    </summary>
    {open && active && (clientRef === undefined
      ? <p className="px-3 pb-3 text-xs text-muted">Enter a valid client reference to browse its saved suites.</p>
      : <SuitePicker
        key={JSON.stringify([scope.account_id, scope.project_id, clientRef, canSave])}
        scope={scope} clientRef={clientRef} canSave={canSave} raw={props.raw} loaded={props.loaded} onLoad={props.onLoad} />)}
  </details>;
}

function SuitePicker({ scope, clientRef, canSave, raw, loaded, onLoad }: Omit<Props, "active" | "clientRef"> & { clientRef: string }) {
  const [suites, setSuites] = useState<SuiteSummary[]>();
  const [versions, setVersions] = useState<SuiteSummary[]>();
  const [nextAfter, setNextAfter] = useState<string | null>(null);
  const [nextBefore, setNextBefore] = useState<number | null>(null);
  const [slug, setSlug] = useState(loaded?.slug ?? "");
  const [revision, setRevision] = useState(loaded?.revision);
  const [newSlug, setNewSlug] = useState("");
  const [generation, setGeneration] = useState(0);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState("");
  const [note, setNote] = useState("");
  const operation = useRef<AbortController | null>(null);
  const { account_id, project_id } = scope;
  const suite = suites?.find(item => item.slug === slug);

  useEffect(() => {
    const controller = new AbortController();
    evaluationSuitesApi.list({ account_id, project_id }, clientRef, controller.signal).then(page => {
      if (controller.signal.aborted) return;
      setSuites(current => mergeSuites(current, page.suites));
      setNextAfter(page.next_after);
    }).catch(() => { if (!controller.signal.aborted) setError("Couldn’t list saved suites."); });
    return () => controller.abort();
  }, [account_id, clientRef, project_id, generation]);

  useEffect(() => {
    if (!slug) return;
    const controller = new AbortController();
    evaluationSuitesApi.versions({ account_id, project_id }, clientRef, slug, controller.signal).then(page => {
      if (controller.signal.aborted) return;
      setVersions(page.versions);
      setNextBefore(page.next_before);
    }).catch(() => { if (!controller.signal.aborted) setError("Couldn’t list suite revisions."); });
    return () => controller.abort();
  }, [account_id, clientRef, project_id, slug, generation]);

  useEffect(() => () => operation.current?.abort(), []);

  async function perform<T>(read: (signal: AbortSignal) => Promise<T>, accept: (value: T) => void, message: string) {
    if (operation.current) return;
    const controller = new AbortController();
    operation.current = controller;
    setError("");
    setNote("");
    setLoading(true);
    try {
      const value = await read(controller.signal);
      if (!controller.signal.aborted) accept(value);
    } catch (cause) {
      if (!controller.signal.aborted) {
        setError(cause instanceof ApiError && cause.status === 409
          ? "A newer revision exists. Your edits are still in the case editor. Load the latest revision or save under a new slug."
          : message);
      }
    } finally {
      if (operation.current === controller) operation.current = null;
      if (!controller.signal.aborted) setLoading(false);
    }
  }

  function openVersion() {
    if (!slug || revision === undefined) return;
    void perform(signal => evaluationSuitesApi.load(scope, clientRef, slug, revision, signal), value => {
      onLoad(value, raw);
      setNote(`Loaded ${value.slug} revision ${value.revision}.`);
    }, "Couldn’t open this saved revision.");
  }

  function save(target: string, expected?: number) {
    if (!canSave || !validEvaluationSuiteSlug(target)) return;
    let cases;
    try {
      cases = suiteCases(raw);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Review the cases before saving.");
      return;
    }
    const exact = JSON.stringify(cases);
    void perform(async signal => {
      try {
        return await evaluationSuitesApi.save(scope, clientRef, target, cases, signal, expected);
      } catch (cause) {
        // A lost response can hide a committed revision. Confirm the attempted
        // revision by its exact cases, with no additional write.
        if (signal.aborted || (cause instanceof ApiError && cause.status > 0 && cause.status < 500 && cause.status !== 409)) throw cause;
        const found = await evaluationSuitesApi.load(scope, clientRef, target, (expected ?? 0) + 1, signal).catch(() => undefined);
        if (found && JSON.stringify(found.cases) === exact) return found;
        throw cause;
      }
    }, value => {
      onLoad(value, raw);
      setSlug(value.slug);
      setRevision(value.revision);
      setNewSlug("");
      setVersions(current => [value, ...(current?.filter(item => item.slug === value.slug && item.revision !== value.revision) ?? [])]);
      setSuites(current => mergeSuites(current, [value]));
      setNote(`Saved ${value.slug} revision ${value.revision}.`);
    }, "Couldn’t confirm the saved revision. Your edits are still in the case editor.");
  }

  return <div className="space-y-3 px-3 pb-3">
    <p className="text-xs text-muted">{clientRef ? <>Client namespace <code className="wrap-anywhere">{clientRef}</code>.</> : "Project-wide suite namespace."} Saved cases and expected answers are encrypted.</p>
    {error && <p role="alert" className="text-xs text-muted">{error}</p>}
    {note && <p role="status" className="text-xs text-muted">{note}</p>}
    {!suites && !error && <p role="status" className="text-xs text-muted">Loading saved suites…</p>}
    {suites?.length === 0 && <p className="text-xs text-muted">No suites saved in this namespace.</p>}
    {suites && suites.length > 0 && <div className="flex flex-wrap items-end gap-2">
      <label className="block min-w-44 space-y-1 text-xs font-medium">Suite
        <Select value={slug} disabled={loading} onValueChange={value => {
          setSlug(value);
          setVersions(undefined);
          setNextBefore(null);
          setRevision(suites.find(item => item.slug === value)?.revision);
          setError("");
          setNote("");
        }}>
          <option value="">Choose a suite</option>
          {suites.map(item => <option key={item.slug} value={item.slug}>{item.slug} · {item.case_count} cases</option>)}
        </Select>
      </label>
      {slug && <label className="block min-w-28 space-y-1 text-xs font-medium">Revision
        <Select value={revision?.toString() ?? ""} disabled={loading || !versions?.length}
          onValueChange={value => setRevision(Number(value))}>
          {!versions?.some(item => item.revision === revision) && revision !== undefined && <option value={revision}>{revision}</option>}
          {versions?.map(item => <option key={item.revision} value={item.revision}>{item.revision}{item.revision === suite?.revision ? " · latest" : ""}</option>)}
        </Select>
      </label>}
      <Button type="button" size="sm" variant="outline" disabled={loading || !slug || revision === undefined} onClick={openVersion}>Load revision</Button>
      {nextAfter && <Button type="button" size="sm" variant="ghost" disabled={loading} onClick={() => void perform(
        signal => evaluationSuitesApi.list(scope, clientRef, signal, nextAfter), page => {
          setSuites(current => mergeSuites(current, page.suites));
          setNextAfter(page.next_after);
        }, "Couldn’t load more suites.",
      )}>More suites</Button>}
      {nextBefore && <Button type="button" size="sm" variant="ghost" disabled={loading} onClick={() => void perform(
        signal => evaluationSuitesApi.versions(scope, clientRef, slug, signal, nextBefore), page => {
          setVersions(current => [...(current ?? []), ...page.versions]);
          setNextBefore(page.next_before);
        }, "Couldn’t load older revisions.",
      )}>Older revisions</Button>}
    </div>}
    {error && <Button type="button" size="sm" variant="ghost" disabled={loading} onClick={() => {
      setError("");
      setGeneration(current => current + 1);
    }}>Reload suite metadata</Button>}
    {canSave && <div className="space-y-2 border-t border-border pt-3">
      <p className="text-xs text-muted">Save only cases and expected answers approved for this project. Existing revisions remain readable.</p>
      <div className="flex flex-wrap items-end gap-2">
        <label className="min-w-44 space-y-1 text-xs font-medium">New suite slug
          <Input value={newSlug} onChange={event => setNewSlug(event.target.value)} autoComplete="off" autoCapitalize="none"
            spellCheck={false} maxLength={48} placeholder="support-regression" />
        </label>
        <Button type="button" size="sm" disabled={loading || !raw.trim() || !validEvaluationSuiteSlug(newSlug)} onClick={() => save(newSlug)}>
          Save new suite
        </Button>
        {loaded && <Button type="button" size="sm" variant="outline" disabled={loading || !raw.trim()}
          onClick={() => save(loaded.slug, loaded.revision)}>
          Save new revision of {loaded.slug}
        </Button>}
      </div>
    </div>}
  </div>;
}
