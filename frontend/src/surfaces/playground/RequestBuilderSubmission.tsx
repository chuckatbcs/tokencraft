import { useEffect, useRef, useState } from "react";
import { ArrowUpRight } from "lucide-react";
import { Link } from "react-router-dom";
import { Button, Card } from "@/components/ui";
import { ApiError, isDefiniteClientRejection } from "@/lib/api";
import { scheduleDeadline } from "@/lib/deadline";
import { withProject, type ProjectScope } from "@/lib/gateway";
import { batchIdPattern, chatBatchesApi, type ChatBatch } from "@/surfaces/requests/chatBatchesApi";
import { batchIssue, type BuilderDraft } from "./builderDraft";

type Reviewed = { key: string; draft: BuilderDraft };

export function RequestBuilderSubmission({ scope, clientRef, draft }: {
  scope: ProjectScope; clientRef: string; draft?: BuilderDraft;
}) {
  const [review, setReview] = useState<Reviewed>();
  const [receipt, setReceipt] = useState<ChatBatch>();
  const [sent, setSent] = useState(false);
  const [reviewVisible, setReviewVisible] = useState(true);
  const [busy, setBusy] = useState(false);
  const [retryAt, setRetryAt] = useState(0);
  const [error, setError] = useState("");
  const request = useRef<AbortController | null>(null);
  const issue = draft && batchIssue(draft);

  useEffect(() => () => request.current?.abort(), []);
  useEffect(() => {
    if (retryAt) return scheduleDeadline(retryAt, () => setRetryAt(0));
  }, [retryAt]);

  async function submit(reviewed: Reviewed) {
    if (request.current || retryAt > Date.now()) return;
    const controller = new AbortController();
    const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(20_000)]);
    request.current = controller;
    setBusy(true);
    setSent(true);
    setError("");
    try {
      const result = await chatBatchesApi.create(scope, clientRef, reviewed.draft, reviewed.key, signal, { appRef: "playground-builder" });
      signal.throwIfAborted();
      const expected = `/v1/chat/batches/${result.id}?${new URLSearchParams(scope)}`;
      if (!batchIdPattern.test(result.id) || result.status_url !== expected || result.item_count !== reviewed.draft.requests.length
          || !Array.isArray(result.items) || result.items.length !== reviewed.draft.requests.length
          || result.items.some((item, index) => item.ordinal !== index || item.custom_id !== reviewed.draft.requests[index].custom_id)) {
        throw new Error("Incomplete batch receipt.");
      }
      setReceipt(result);
      if (result.status !== "submitting") setReview(undefined);
    } catch (failure) {
      if (controller.signal.aborted) return;
      if (isDefiniteClientRejection(failure, signal) && failure.status !== 429
          && !["quote_stale", "managed_credits_paused"].includes(failure.code)) {
        setReview(undefined);
        setError(failure.message);
      } else {
        if (failure instanceof ApiError && failure.retryAfterMs) {
          setRetryAt(Math.min(Date.now() + failure.retryAfterMs, Number.MAX_SAFE_INTEGER));
        }
        setError("The batch receipt could not be confirmed. Retry to recover the same batch and requests.");
      }
    } finally {
      request.current = null;
      if (!controller.signal.aborted) setBusy(false);
    }
  }

  if (!draft && !review && !receipt && !error) return null;
  const batchHistory = withProject(`/dashboard/${scope.account_id}/requests/batches`, scope.project_id);

  return <Card className="space-y-3 p-4 sm:p-5">
    <h3 className="font-semibold">Submit a chat batch</h3>
    {error && <p role="alert" className="text-sm text-rose-600 dark:text-rose-300">{error}</p>}
    {receipt && <p className="flex flex-wrap items-center gap-2 text-sm text-muted">
      {receipt.status === "submitting" ? "Batch admission is pending." : "Batch receipt confirmed."}
      <Link className="inline-flex items-center gap-1 font-medium text-brand hover:underline" to={`${batchHistory}&batch_id=${receipt.id}`}>
        Open batch <ArrowUpRight className="size-3.5" aria-hidden />
      </Link>
    </p>}
    {review ? !reviewVisible ? <Button type="button" variant="outline" onClick={() => setReviewVisible(true)}>Resume batch review</Button>
      : <section className="space-y-3" aria-label="Review batch submission">
      <p className="text-sm text-muted">Review these {review.draft.requests.length} requests. Each runs independently under the project’s normal provider rates and budget.</p>
      <ul className="max-h-44 divide-y divide-border overflow-auto border border-border px-3 text-sm" aria-label="Reviewed requests">
        {review.draft.requests.map(({ custom_id, body }) => <li key={custom_id} className="flex flex-wrap justify-between gap-x-2 py-2">
          <span className="wrap-anywhere font-medium">{custom_id}</span><span className="wrap-anywhere text-muted">{body.model}</span>
        </li>)}
      </ul>
      <details className="text-sm">
        <summary className="cursor-pointer font-medium">Exact reviewed batch JSON</summary>
        <pre className="mt-2 max-h-52 overflow-auto whitespace-pre-wrap wrap-anywhere rounded-sm bg-surface2 p-3 text-xs">{JSON.stringify(review.draft, null, 2)}</pre>
      </details>
      {sent && <p className="wrap-anywhere text-xs text-muted">Idempotency key · <span className="font-mono">{review.key}</span></p>}
      <div className="flex flex-wrap items-center gap-2">
        <Button type="button" disabled={busy || Boolean(retryAt)} onClick={() => void submit(review)}>
          {busy ? "Submitting…" : sent ? "Retry original batch" : "Confirm batch submission"}
        </Button>
        <Button type="button" variant="ghost" disabled={busy} onClick={() => {
          if (sent) setReviewVisible(false);
          else setReview(undefined);
        }}>
          {sent ? "Hide review" : "Back to draft"}
        </Button>
      </div>
    </section> : draft && (issue ? <p className="text-sm text-muted">{issue}</p> : <Button type="button" variant="outline" onClick={() => {
      setError("");
      setSent(false);
      setRetryAt(0);
      setReviewVisible(true);
      setReview({ key: crypto.randomUUID(), draft });
    }}>Review batch</Button>)}
  </Card>;
}
