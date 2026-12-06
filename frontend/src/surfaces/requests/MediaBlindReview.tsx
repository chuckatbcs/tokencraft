import { useCallback, useEffect, useId, useRef, useState } from "react";
import { ArrowLeft, ArrowUpRight, Download, Maximize2 } from "lucide-react";
import { Link } from "react-router-dom";
import { Badge, Button, Card, inputClass } from "@/components/ui";
import { scheduleDeadline } from "@/lib/deadline";
import { downloadBlob } from "@/lib/download";
import type { ProjectScope } from "@/lib/gateway";
import { formatNanoUsd, providerLabel } from "@/surfaces/comparison/api";
import { BlindMediaError, authorizeBlindOutput, blindMediaIssue, candidateLabel, observeBlindOutput, readBlindImage,
  type BlindMediaOutput } from "./mediaBlindReviewApi";
import { eventAt, mediaMetrics, modelOf, type MediaRun } from "./mediaComparisonApi";
import { durationLabel } from "./traceTiming";

type Observation = { data?: MediaRun; failureStatus?: number };
type Candidate = { output: BlindMediaOutput; source: string };
type Revealed = { at: string; outputs: BlindMediaOutput[] };
type Transfer = { controller: AbortController; sources: Set<string> };
const checkTimeout = 35_000;

function release(transfer?: Transfer) {
  transfer?.controller.abort();
  transfer?.sources.forEach((source) => URL.revokeObjectURL(source));
  transfer?.sources.clear();
}

function containsAllRanks(ranks: number[], count: number) {
  return ranks.length === count && ranks.every((rank) => Number.isInteger(rank) && rank >= 1 && rank <= count) && ranks.includes(1);
}

function scorecard(revealed: Revealed, ranks: readonly number[], scope: ProjectScope) {
  return {
    schema_version: 1,
    project_id: scope.project_id,
    reviewed_at: revealed.at,
    method: "manual_rank_with_ties",
    candidates: revealed.outputs.map(({ receipt, file }, index) => {
      const metric = mediaMetrics(receipt);
      return {
        candidate: candidateLabel(index), rank: ranks[index], request_id: receipt.id, artifact_slot: file.reference.slot,
        model: modelOf(receipt), provider: receipt.provider, accepted_at: eventAt(receipt, "accepted") ?? null,
        acceptance_to_completion_ms: metric.elapsed ?? null, dispatch_to_observed_result_ms: metric.observation ?? null,
        quoted_usd_nanos: metric.estimate ?? null, provider_reported_usd_nanos: metric.reported ?? null,
        supplier_settled_usd_nanos: metric.settled ?? null,
      };
    }),
  };
}

export function MediaBlindReview({ scope, client, order, observations, history, onClose }: {
  scope: ProjectScope; client: string | null; order: readonly string[];
  observations: Readonly<Record<string, Observation>>; history: string; onClose: () => void;
}) {
  const heading = useId();
  const [candidates, setCandidates] = useState<Candidate[]>();
  const [ranks, setRanks] = useState<number[]>(() => order.map(() => 0));
  const [revealed, setRevealed] = useState<Revealed>();
  const [deadlineOverride, setDeadlineOverride] = useState<number>();
  const [revision, setRevision] = useState(0);
  const [loaded, setLoaded] = useState(0);
  const [issue, setIssue] = useState("");
  const [action, setAction] = useState<"reveal" | "export">();
  const [inspect, setInspect] = useState<number>();
  const transfer = useRef<Transfer | undefined>(undefined);
  const recheck = useRef<AbortController | undefined>(undefined);
  const dialog = useRef<HTMLDialogElement>(null);
  const start = useRef<HTMLHeadingElement>(null);
  const { account_id, project_id } = scope;
  const cutoff = candidates && Math.min(deadlineOverride ?? Infinity, ...candidates.map(({ output }) => output.deadline));

  const discard = useCallback((message: string) => {
    recheck.current?.abort();
    release(transfer.current);
    setCandidates(undefined);
    setRevealed(undefined);
    setRanks(order.map(() => 0));
    setInspect(undefined);
    setAction(undefined);
    setIssue(message);
  }, [order]);

  useEffect(() => { start.current?.focus(); }, []);
  useEffect(() => {
    if (!candidates || cutoff === undefined) return;
    return scheduleDeadline(cutoff, () => discard("A retained image expired. Start a new round with available images."));
  }, [candidates, cutoff, discard]);
  useEffect(() => {
    if (!candidates) return;
    const unavailable = candidates.findIndex(({ output }) => {
      const observation = observations[output.receipt.id];
      return Boolean(observation?.failureStatus && [401, 403, 404, 410].includes(observation.failureStatus))
        || Boolean(observation?.data && !observeBlindOutput(output, observation.data));
    });
    if (unavailable >= 0) discard(`${candidateLabel(unavailable)} is no longer available in this scope.`);
  }, [candidates, discard, observations]);
  useEffect(() => () => recheck.current?.abort(), []);

  useEffect(() => {
    const resource = { controller: new AbortController(), sources: new Set<string>() };
    const timeout = AbortSignal.timeout(checkTimeout);
    const signal = AbortSignal.any([resource.controller.signal, timeout]);
    const target = { account_id, project_id };
    transfer.current = resource;
    setCandidates(undefined);
    setDeadlineOverride(undefined);
    setLoaded(0);
    setIssue("");
    async function prepare() {
      const ready: Candidate[] = [];
      try {
        for (const id of order) {
          const output = await authorizeBlindOutput(target, client, id, signal);
          const file = await readBlindImage(target, output, signal);
          signal.throwIfAborted();
          const source = URL.createObjectURL(file);
          resource.sources.add(source);
          const proof = new Image();
          proof.src = source;
          await proof.decode();
          signal.throwIfAborted();
          ready.push({ output, source });
          setLoaded(ready.length);
        }
        if (ready.some(({ output }) => output.deadline <= Date.now())) {
          throw new BlindMediaError("A retained image expired while the round was loading.");
        }
        setCandidates(ready);
      } catch (cause) {
        if (!resource.controller.signal.aborted) {
          const prefix = ready.length < order.length ? `${candidateLabel(ready.length)}. ` : "";
          setIssue(timeout.aborted ? "Timed out verifying the retained round." : `${prefix}${blindMediaIssue(cause)}`);
        }
        release(resource);
      }
    }
    void prepare();
    return () => release(resource);
  }, [account_id, project_id, client, order, revision]);

  useEffect(() => {
    if (inspect !== undefined && candidates && !dialog.current?.open) dialog.current?.showModal();
  }, [candidates, inspect]);

  async function checkCurrent(next: "reveal" | "export") {
    if (!candidates || recheck.current || cutoff === undefined || cutoff <= Date.now()) return;
    if (next === "export" ? !revealed : !containsAllRanks(ranks, candidates.length)) return;
    const controller = new AbortController();
    const timeout = AbortSignal.timeout(checkTimeout);
    const signal = AbortSignal.any([controller.signal, timeout]);
    recheck.current = controller;
    setAction(next);
    setIssue("");
    const verified: BlindMediaOutput[] = [];
    try {
      for (const { output } of candidates) {
        verified.push(await authorizeBlindOutput(scope, client, output.receipt.id, signal, output));
      }
      signal.throwIfAborted();
      const deadline = Math.min(cutoff, ...verified.map((output) => output.deadline));
      if (deadline <= Date.now()) throw new BlindMediaError("A retained image expired while checking the round.");
      setDeadlineOverride(deadline);
      if (next === "reveal") {
        setRevealed({ at: new Date().toISOString(), outputs: verified });
      } else if (revealed) {
        const json = JSON.stringify(scorecard(revealed, ranks, scope), null, 2);
        downloadBlob(new Blob([`${json}\n`], { type: "application/json" }), "tokencraft-blind-image-review.json");
      }
    } catch (cause) {
      if (!controller.signal.aborted) {
        const prefix = verified.length < order.length ? `${candidateLabel(verified.length)}. ` : "";
        discard(timeout.aborted ? "Timed out confirming the retained round." : `${prefix}${blindMediaIssue(cause)}`);
      }
    } finally {
      recheck.current = undefined;
      if (!controller.signal.aborted) setAction(undefined);
    }
  }

  const inspected = inspect === undefined || !candidates ? undefined : candidates[inspect];
  const visible = candidates && cutoff !== undefined && cutoff > Date.now();
  return <section aria-labelledby={heading} className="min-w-0 space-y-4">
    <div className="flex flex-wrap items-start justify-between gap-3">
      <div className="space-y-1">
        <h2 id={heading} ref={start} tabIndex={-1} className="font-display text-xl font-semibold">Blind image review</h2>
        <p className="text-sm text-muted">{revealed ? "Review the ranks alongside receipt provenance." : "Rank the anonymous images. Assign the same rank to record a tie."}</p>
      </div>
      <Button type="button" size="sm" variant="outline" onClick={onClose}><ArrowLeft className="size-4" aria-hidden /> Return to comparison</Button>
    </div>
    {issue && <Card className="space-y-2 p-4">
      <p role="alert" className="text-sm text-rose-600 dark:text-rose-300">{issue}</p>
      <Button type="button" size="sm" variant="outline" onClick={() => setRevision((value) => value + 1)}>Verify round again</Button>
    </Card>}
    {!visible && !issue && <p role="status" className="text-sm text-muted">Verified {loaded} of {order.length} retained images…</p>}
    {visible && <div className="grid min-w-0 gap-3 md:grid-cols-2">
      {candidates.map(({ source }, index) => {
        const label = candidateLabel(index);
        return <Card key={index} className="min-w-0 overflow-hidden">
          <article aria-label={label} className="space-y-3 p-3 sm:p-4">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <h3 className="font-semibold">{label}</h3>
              {revealed && <Badge>Rank {ranks[index]}</Badge>}
            </div>
            <div className="grid aspect-[4/3] w-full place-items-center overflow-hidden rounded-lg border border-border bg-surface2">
              <img src={source} alt={`${label} image`} className="h-full max-h-full w-full object-contain" />
            </div>
            <div className="flex flex-wrap items-end justify-between gap-2">
              <Button type="button" size="sm" variant="outline" aria-label={`Inspect ${label}`} onClick={() => setInspect(index)}>
                <Maximize2 className="size-4" aria-hidden /> Inspect image
              </Button>
              {!revealed && <label className="min-w-32 space-y-1 text-xs font-medium">Rank
                <select className={inputClass} aria-label={`Rank ${label}`} value={ranks[index]} disabled={Boolean(action)} onChange={(event) => {
                  const value = Number(event.currentTarget.value);
                  setRanks((current) => current.map((rank, ordinal) => ordinal === index ? value : rank));
                }}>
                  <option value="0">Select rank</option>
                  {order.map((_, rank) => <option key={rank} value={rank + 1}>{rank + 1}</option>)}
                </select>
              </label>}
            </div>
            {revealed && <Provenance output={revealed.outputs[index]} history={history} />}
          </article>
        </Card>;
      })}
    </div>}
    {visible && <div className="flex flex-wrap items-center justify-between gap-2 border-t border-border pt-3">
      {revealed ? <>
        <p role="status" className="text-xs text-muted">The scorecard contains ranks, receipt provenance, and recorded metrics.</p>
        <Button type="button" variant="outline" disabled={Boolean(action)} onClick={() => void checkCurrent("export")}>
          <Download className="size-4" aria-hidden /> {action === "export" ? "Checking authorization…" : "Download scorecard"}
        </Button>
      </> : <>
        <p className="text-xs text-muted">Assign every candidate a rank, including first place, to reveal the receipts.</p>
        <Button type="button" disabled={Boolean(action) || !containsAllRanks(ranks, order.length)} onClick={() => void checkCurrent("reveal")}>
          {action === "reveal" ? "Checking authorization…" : "Reveal provenance"}
        </Button>
      </>}
    </div>}
    {visible && <dialog ref={dialog} aria-label={inspect === undefined ? "Image inspection" : `Inspect ${candidateLabel(inspect)}`}
      className="m-auto w-[min(95vw,64rem)] rounded-xl border border-border bg-surface p-4 text-fg backdrop:bg-black/70"
      onClose={() => setInspect(undefined)}>
      {inspected && <img src={inspected.source} alt={`Enlarged ${candidateLabel(inspect ?? 0)}`}
        className="mb-3 max-h-[74vh] w-full object-contain" />}
      <form method="dialog"><Button type="submit" variant="outline" autoFocus>Close image</Button></form>
    </dialog>}
  </section>;
}

function Provenance({ output, history }: { output: BlindMediaOutput; history: string }) {
  const { receipt } = output;
  const metric = mediaMetrics(receipt);
  return <div className="space-y-2 border-t border-border pt-3 text-xs">
    <dl className="grid min-w-0 gap-2 sm:grid-cols-2">
      <div><dt className="text-muted">Model</dt><dd className="wrap-anywhere font-medium">{modelOf(receipt)}</dd></div>
      <div><dt className="text-muted">Provider</dt><dd className="wrap-anywhere">{providerLabel(receipt.provider)}</dd></div>
      <div><dt className="text-muted">Acceptance to completion</dt><dd>{metric.elapsed === undefined ? "Unavailable" : durationLabel(metric.elapsed)}</dd></div>
      {metric.observation !== undefined && <div><dt className="text-muted">Dispatch to observed result</dt><dd>{durationLabel(metric.observation)}</dd></div>}
      <div><dt className="text-muted">Quoted receipt estimate</dt><dd>{formatNanoUsd(metric.estimate ?? null)}</dd></div>
      <div><dt className="text-muted">Provider-reported receipt cost</dt><dd>{formatNanoUsd(metric.reported ?? null)}</dd></div>
      <div><dt className="text-muted">Supplier-settled receipt cost</dt><dd>{formatNanoUsd(metric.settled ?? null)}</dd></div>
    </dl>
    <Link to={`${history}&request_id=${receipt.id}`} className="inline-flex items-center gap-1 font-medium text-brand hover:underline">
      Open request receipt <ArrowUpRight className="size-4" aria-hidden />
    </Link>
  </div>;
}
