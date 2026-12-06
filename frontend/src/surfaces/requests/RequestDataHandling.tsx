import { useEffect, useId, useState } from "react";
import { Link } from "react-router-dom";
import { Button } from "@/components/ui";
import { withProject, type ProjectScope } from "@/lib/gateway";
import { assetLabels } from "@/surfaces/comparison/CapabilityDetails";
import { comparisonApi, providerLabel, type Quote } from "@/surfaces/comparison/api";
import { batchIdPattern } from "./chatBatchesApi";
import { catalogModelName } from "./modelOptions";

export function RequestDataHandling({ scope: { account_id, project_id }, requestId }: {
  scope: ProjectScope;
  requestId: string;
}) {
  const heading = useId();
  const key = `${account_id}/${project_id}/${requestId}`;
  const [observed, setObserved] = useState<{ key: string; quote?: Quote }>();
  const quote = observed?.key === key ? observed.quote : undefined;
  const failed = observed?.key === key && !quote;
  const [retry, setRetry] = useState(0);
  useEffect(() => {
    const controller = new AbortController();
    comparisonApi.requestQuote({ account_id, project_id }, requestId, controller.signal).then((request) => {
      if (controller.signal.aborted) return;
      setObserved({ key, quote: request.id === requestId ? request.quote : undefined });
    }).catch(() => {
      if (!controller.signal.aborted) setObserved({ key });
    });
    return () => controller.abort();
  }, [account_id, project_id, requestId, key, retry]);

  const offer = quote?.candidates.find((candidate) => candidate.offer_id === quote.selected_offer_id);
  const { processing_regions, retention_seconds } = offer?.data_handling ?? {};
  const inputKinds = new Set(quote?.input.operation?.assets?.map(({ kind }) => assetLabels[kind]));
  if (quote?.image_edit) {
    inputKinds.add("text prompt");
    inputKinds.add(assetLabels.source_image);
  } else if (quote?.input.workload.kind === "text") {
    inputKinds.add("chat messages");
  } else if (quote?.profile === "queue_media" || quote?.funding) {
    inputKinds.add("text prompt");
  }

  return (
    <section aria-labelledby={heading} className="mt-3 rounded-xl border border-border p-3">
      <h3 id={heading} className="text-sm font-semibold">Provider data handling</h3>
      {failed ? (
        <div className="mt-2 flex flex-wrap items-center gap-2 text-xs text-muted" role="status">
          Could not read the saved route.
          <Button type="button" variant="outline" size="sm" onClick={() => { setObserved(undefined); setRetry((value) => value + 1); }}>
            Retry
          </Button>
        </div>
      ) : !quote ? <p role="status" className="mt-2 text-xs text-muted">Reading the saved route…</p>
        : !offer ? <p className="mt-2 text-xs text-muted">No admitted offer was recorded.</p> : (
          <dl className="mt-2 grid gap-3 text-xs sm:grid-cols-2">
            {quote.chat_preset && <div><dt className="text-muted">Chat preset</dt>
              <dd className="mt-1 wrap-break-word font-mono">@preset/{quote.chat_preset.slug}@{quote.chat_preset.revision}</dd></div>}
            <div><dt className="text-muted">Admitted provider</dt><dd className="mt-1 wrap-break-word">{providerLabel(offer.provider)}</dd></div>
            <div><dt className="text-muted">Recorded input types</dt><dd className="mt-1 wrap-break-word">{[...inputKinds].join(", ") || "Unavailable"}</dd></div>
            <div><dt className="text-muted">Declared processing regions</dt><dd className="mt-1 wrap-break-word">{processing_regions?.join(", ") || "Undeclared"}</dd></div>
            <div><dt className="text-muted">Declared maximum upstream retention</dt><dd className="mt-1">
              {retention_seconds === undefined ? "Undeclared" : `${retention_seconds.toLocaleString()} s`}
            </dd></div>
          </dl>
        )}
      {quote?.synthesis && batchIdPattern.test(quote.synthesis.batch_id) && Array.isArray(quote.synthesis.sources) && (
        <div className="mt-3 space-y-2 border-t border-border pt-3 text-xs">
          <h4 className="font-medium">Synthesis evidence</h4>
          <ul className="flex flex-wrap gap-x-3 gap-y-1">
            {quote.synthesis.sources.filter(({ request_id }) => /^req_[0-9a-hjkmnp-tv-z]{26}$/.test(request_id))
              .map(({ ordinal, model, request_id }) => <li key={ordinal}>
                <Link className="text-brand hover:underline" to={`${withProject(`/dashboard/${account_id}/requests`, project_id)}&request_id=${request_id}`}>
                  Candidate {ordinal + 1} · {catalogModelName(model) ?? model}
                </Link>
              </li>)}
          </ul>
          <Link className="inline-block text-brand hover:underline"
            to={`${withProject(`/dashboard/${account_id}/requests/batches`, project_id)}&batch_id=${quote.synthesis.batch_id}`}>
            Open source chat batch
          </Link>
        </div>
      )}
    </section>
  );
}
