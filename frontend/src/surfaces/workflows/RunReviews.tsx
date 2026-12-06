import { useEffect, useRef, useState } from "react";
import { Button } from "@/components/ui";
import { ApiError } from "@/lib/api";
import { errorMessage } from "@/lib/gateway";
import { useDeadlineClock } from "@/surfaces/comparison/QuoteExpiry";
import type { Run } from "./types";

const stepId = /^[a-z][a-z0-9_]{0,47}$/;

export function RunReviews({ run, admin, stale, onDecision }: {
  run: Run; admin: boolean; stale: boolean;
  onDecision: (node: string, approved: boolean, signal: AbortSignal) => Promise<void>;
}) {
  const reviews = Array.isArray(run.reviews) ? run.reviews.filter((review) => review
    && typeof review.node_id === "string" && stepId.test(review.node_id)
    && Number.isFinite(Date.parse(review.requested_at)) && Number.isFinite(Date.parse(review.deadline))
    && (review.approved === undefined ? review.decided_at === undefined
      : typeof review.approved === "boolean" && typeof review.decided_at === "string" && Number.isFinite(Date.parse(review.decided_at)))) : [];
  const waiting = run.status === "awaiting_review";
  const pending = waiting ? reviews.find((review) => review.approved === undefined) : undefined;
  const clock = useDeadlineClock(pending ? [pending.deadline] : []);
  const current = useRef<AbortController | null>(null);
  const [busy, setBusy] = useState(false);
  const [confirmedNode, setConfirmedNode] = useState<string>();
  const [error, setError] = useState("");
  useEffect(() => () => current.current?.abort(), []);

  async function decide(node: string, approved: boolean) {
    if (current.current) return;
    const controller = new AbortController();
    const timeout = AbortSignal.timeout(10_000);
    const signal = AbortSignal.any([controller.signal, timeout]);
    current.current = controller;
    setBusy(true); setError("");
    try {
      await onDecision(node, approved, signal);
      signal.throwIfAborted();
      setConfirmedNode(node);
    } catch (failure) {
      if (!controller.signal.aborted) {
        setError(timeout.aborted || !(failure instanceof ApiError) || failure.status >= 500
          ? "The decision could not be confirmed. You can retry the same decision."
          : errorMessage(failure));
      }
    } finally {
      current.current = null;
      if (!controller.signal.aborted) setBusy(false);
    }
  }

  if (!reviews.length && !waiting) return null;
  const title = (node: string) => run.execution?.nodes.find((step) => step.id === node)?.title ?? node;
  const open = pending && Date.parse(pending.deadline) > clock;
  return <section className="wf-run-output wf-stack" aria-label="Human review">
    <h4>Human review</h4>
    {waiting && !pending && <p className="wf-muted">Review details are unavailable.</p>}
    {pending && <div className="wf-stack">
      <strong>{title(pending.node_id)}</strong>
      <p className="wf-muted">Review deadline <time dateTime={pending.deadline}>{new Date(pending.deadline).toLocaleString()}</time></p>
      {!open ? <p className="wf-muted">The review deadline has passed.</p>
        : pending.node_id === confirmedNode ? <p role="status">Decision recorded. The run is resuming.</p>
        : admin ? <>
          <p className="wf-muted">Either decision resumes this run. Approve passes true to the workflow. Decline passes false.</p>
          <div className="wf-actions">
            <Button type="button" disabled={stale || busy} onClick={() => void decide(pending.node_id, true)}>Approve and resume</Button>
            <Button type="button" variant="secondary" disabled={stale || busy} onClick={() => void decide(pending.node_id, false)}>Decline and resume</Button>
          </div>
        </> : <p className="wf-muted">A project administrator can decide this review.</p>}
    </div>}
    {error && <p role="alert" className="wf-error">{error}</p>}
    {reviews.some((review) => review.node_id !== pending?.node_id) && <ol className="wf-timeline">
      {reviews.filter((review) => review.node_id !== pending?.node_id).map((review) => <li key={review.node_id}>
        <div className="wf-timeline-step"><strong>{title(review.node_id)}</strong>
          {review.decided_at && <time dateTime={review.decided_at}>{new Date(review.decided_at).toLocaleString()}</time>}
        </div>
        <span>{review.approved === undefined ? "Closed without a decision" : review.approved ? "Approved" : "Declined"}</span>
      </li>)}
    </ol>}
  </section>;
}
