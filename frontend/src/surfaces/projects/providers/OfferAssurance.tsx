import { Badge } from "@/components/ui";
import {
  assuranceEvidenceUrl, assuranceStatusLabels, reviewedDataFieldLabels, validProviderAssurance,
  type AssuranceStatus, type ProviderAssurance,
} from "@/lib/routing-policy";

export function OfferAssurance({ review, status }: { review?: ProviderAssurance; status?: AssuranceStatus }) {
  const evidence = review && validProviderAssurance(review) ? assuranceEvidenceUrl(review.evidence_url) : undefined;
  if (!review || !evidence) {
    return status === "missing" ? <Badge tone="muted">{assuranceStatusLabels.missing}</Badge> : null;
  }
  const state = status ?? (review.withdrawn ? "withdrawn" : undefined);
  return <div className="space-y-1.5 text-xs font-normal text-muted">
    <div className="flex flex-wrap items-center gap-2">
      <span className="font-medium text-fg">Operator review</span>
      {state && <Badge tone={state === "current" ? "green" : "amber"}>{assuranceStatusLabels[state]}</Badge>}
    </div>
    <p>Reviewed <time dateTime={review.reviewed_on}>{review.reviewed_on}</time>
      {" · "}Expires <time dateTime={review.expires_on}>{review.expires_on}</time> UTC</p>
    <p className="wrap-anywhere">{review.reviewed_fields.map((field) => reviewedDataFieldLabels[field]).join(" · ")}</p>
    <a href={evidence} target="_blank" rel="noopener noreferrer" className="font-medium text-brand hover:underline">Open review evidence</a>
  </div>;
}
