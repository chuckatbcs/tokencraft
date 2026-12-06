use std::sync::Arc;

use axum::{
    Extension, Json,
    extract::{Query, State},
    http::{HeaderMap, HeaderValue, header::CACHE_CONTROL},
};
use chrono::{DateTime, TimeDelta, Utc};
use db_queries::gateway_requests::{RequestScope, routing_impact as samples};
use ids::GatewayRequestId;
use serde::{Deserialize, Serialize};
use utoipa::ToSchema;

use crate::{
    error::{ApiError, ApiResult},
    middleware::AuthContext,
    state::AppState,
};

use super::{
    access::ScopeQuery,
    capabilities::OperationKind,
    catalog::{Adapter, Catalog, Provider},
    catalog_refresh::CatalogStore,
    providers::ProviderRuntime,
    quote::{Candidate, Quote, Reason},
    read_capacity::ReadCapacity,
    route_preview,
    routing_policy::{Policies, Policy, PolicySubject},
    routing_settings::managed_target,
};

const SAMPLE_LIMIT: i64 = 8;

#[derive(Deserialize, ToSchema)]
#[serde(deny_unknown_fields)]
#[schema(as = RoutingImpactDraft)]
pub(super) struct Draft {
    expected_revision: i32,
    #[schema(value_type = Object)]
    policy: Policy,
    /// Use seven or thirty trailing days. Defaults to seven days.
    window_days: Option<u16>,
}

#[derive(Serialize, ToSchema)]
#[schema(as = RoutingImpactReport)]
pub(super) struct Impact {
    account_id: String,
    project_id: String,
    from: DateTime<Utc>,
    to: DateTime<Utc>,
    sample_limit: i64,
    organization_revision: i32,
    project_revision: i32,
    catalog_revision: String,
    summary: Summary,
    paired_estimates: Option<PairedEstimates>,
    requests: Vec<Row>,
}

#[derive(Default, Serialize, ToSchema)]
#[schema(as = RoutingImpactSummary)]
struct Summary {
    sampled: usize,
    comparable: usize,
    changed_routes: usize,
    changed_models: usize,
    changed_outputs: usize,
    newly_rejected: usize,
    current: SideCounts,
    draft: SideCounts,
}

#[derive(Default, Serialize, ToSchema)]
#[schema(as = RoutingImpactSideCounts)]
struct SideCounts {
    selected: usize,
    rejected: usize,
    unknown: usize,
}

#[derive(Default)]
struct EstimateTotals {
    pairs: usize,
    current: i128,
    draft: i128,
}

#[derive(Serialize, ToSchema)]
#[schema(as = RoutingImpactPairedEstimates)]
struct PairedEstimates {
    pairs: usize,
    current_usd_nanos: String,
    draft_usd_nanos: String,
    delta_usd_nanos: String,
}

#[derive(Serialize, ToSchema)]
#[schema(as = RoutingImpactRequest)]
struct Row {
    #[schema(value_type = String)]
    request_id: GatewayRequestId,
    admitted_at: DateTime<Utc>,
    admitted_model: String,
    current: Outcome,
    draft: Outcome,
    route_changed: Option<bool>,
    model_changed: Option<bool>,
    output_changed: Option<bool>,
}

#[derive(Serialize, ToSchema)]
#[serde(tag = "state", rename_all = "snake_case")]
#[schema(as = PolicyImpactOutcome)]
enum Outcome {
    Selected {
        offer_id: String,
        model: String,
        provider: Provider,
        estimated_usd_nanos: Option<String>,
    },
    Rejected {
        requirements_conflict: bool,
        reasons: Vec<Reason>,
    },
    Unknown {
        reason: Unknown,
    },
}

#[derive(Clone, Copy, Serialize, ToSchema)]
#[serde(rename_all = "snake_case")]
#[schema(as = RoutingImpactUnknownReason)]
enum Unknown {
    SavedWorkloadUnavailable,
    SavedWorkloadNeedsAdditionalEvidence,
    CurrentOffersUnavailable,
    PerformanceEvidenceUnavailable,
    RoutingRuntimeUnavailable,
}

enum Evaluated {
    Selected { model: String, candidate: Box<Candidate> },
    Rejected { requirements_conflict: bool, reasons: Vec<Reason> },
    Unknown(Unknown),
}

impl Evaluated {
    fn from_quote(catalog: &Catalog, value: ApiResult<Quote>) -> ApiResult<Self> {
        match value {
            Ok(quote) => {
                if let Some(candidate) = quote.selected_candidate() {
                    if catalog.offers.iter().any(|offer| offer.id == candidate.offer_id && offer.adapter == Adapter::Mock) {
                        return Ok(Self::Unknown(Unknown::CurrentOffersUnavailable));
                    }
                    return Ok(Self::Selected { model: quote.selected_model().to_owned(), candidate: Box::new(candidate.clone()) });
                }
                if quote.candidates.iter().any(|candidate| candidate.reason == Reason::InsufficientOfferEvidence) {
                    return Ok(Self::Unknown(Unknown::PerformanceEvidenceUnavailable));
                }
                let mut reasons = Vec::new();
                for candidate in quote.candidates {
                    if candidate.reason != Reason::Eligible && !reasons.contains(&candidate.reason) {
                        reasons.push(candidate.reason);
                    }
                }
                if reasons.is_empty() {
                    return Ok(Self::Unknown(Unknown::CurrentOffersUnavailable));
                }
                Ok(Self::Rejected { requirements_conflict: false, reasons })
            }
            Err(ApiError::Forbidden(_)) => Ok(Self::Rejected { requirements_conflict: true, reasons: Vec::new() }),
            Err(ApiError::NotFound(_)) => Ok(Self::Unknown(Unknown::CurrentOffersUnavailable)),
            Err(ApiError::BadRequest(_)) => Ok(Self::Unknown(Unknown::SavedWorkloadNeedsAdditionalEvidence)),
            Err(error) => Err(error),
        }
    }

    fn into_outcome(self, counts: &mut SideCounts) -> Outcome {
        match self {
            Self::Selected { model, candidate } => {
                counts.selected += 1;
                Outcome::Selected { model, offer_id: candidate.offer_id, provider: candidate.provider,
                    estimated_usd_nanos: candidate.estimated_usd_nanos.map(|amount| amount.to_string()) }
            }
            Self::Rejected { requirements_conflict, reasons } => {
                counts.rejected += 1;
                Outcome::Rejected { requirements_conflict, reasons }
            }
            Self::Unknown(reason) => {
                counts.unknown += 1;
                Outcome::Unknown { reason }
            }
        }
    }
}

fn can_requote(quote: &Quote) -> bool {
    !quote.image_edit && quote.advisor.is_none() && quote.funding.is_none() && quote.session_affinity.is_none()
        && quote.context_compression.is_none() && quote.decision.is_none() && quote.extraction.is_none()
        && quote.classification.is_none() && !quote.input.operation.as_ref().is_some_and(|operation| {
            !operation.assets.is_empty() || matches!(operation.kind, OperationKind::Chat | OperationKind::ImageEdit
                | OperationKind::ImageToVideo | OperationKind::Transcription)
        }) && quote.profile.is_some()
}

struct Comparison<'a> {
    catalog: &'a Catalog,
    runtime: Option<&'a ProviderRuntime>,
    current: Policies,
    draft: Policies,
    summary: Summary,
    totals: EstimateTotals,
}

impl Comparison<'_> {
    async fn compare(
        &mut self,
        connection: &mut sqlx::PgConnection,
        project: RequestScope<'_>,
        sample: samples::ImpactSample,
    ) -> ApiResult<Row> {
        let scope = RequestScope { client_ref: sample.client_ref.as_deref(), ..project };
        let (current, draft) = if self.runtime.is_none() {
            (Evaluated::Unknown(Unknown::RoutingRuntimeUnavailable), Evaluated::Unknown(Unknown::RoutingRuntimeUnavailable))
        } else {
            match serde_json::from_value::<Quote>(sample.quote) {
                Ok(recorded) if can_requote(&recorded) => {
                    let subject = PolicySubject::recorded(Some(&sample.actor_id), sample.admitting_key_id.as_deref());
                    let input = route_preview::fresh_input(&recorded);
                    let current = route_preview::requote(connection, scope, self.catalog, self.runtime,
                        self.current.clone().with_recorded_subject(subject.clone()), input.clone(), &recorded).await;
                    let current = Evaluated::from_quote(self.catalog, current)?;
                    let draft = route_preview::requote(connection, scope, self.catalog, self.runtime,
                        self.draft.clone().with_recorded_subject(subject), input, &recorded).await;
                    (current, Evaluated::from_quote(self.catalog, draft)?)
                }
                Ok(_) => (Evaluated::Unknown(Unknown::SavedWorkloadNeedsAdditionalEvidence),
                          Evaluated::Unknown(Unknown::SavedWorkloadNeedsAdditionalEvidence)),
                Err(_) => (Evaluated::Unknown(Unknown::SavedWorkloadUnavailable), Evaluated::Unknown(Unknown::SavedWorkloadUnavailable)),
            }
        };
        self.summary.sampled += 1;
        let (route_changed, model_changed, output_changed) = match (&current, &draft) {
            (Evaluated::Selected { model: before, candidate: current }, Evaluated::Selected { model: after, candidate: draft }) => {
                let model = before != after;
                let route = model || current.offer_id != draft.offer_id || current.provider != draft.provider;
                let shape = !current.same_output_shape(draft);
                self.summary.comparable += 1;
                self.summary.changed_routes += usize::from(route);
                self.summary.changed_models += usize::from(model);
                self.summary.changed_outputs += usize::from(shape);
                if let Some((current, draft)) = current.estimated_usd_nanos.zip(draft.estimated_usd_nanos).filter(|_| !shape) {
                    self.totals.pairs += 1;
                    self.totals.current += i128::from(current);
                    self.totals.draft += i128::from(draft);
                }
                (Some(route), Some(model), Some(shape))
            }
            (Evaluated::Selected { .. }, Evaluated::Rejected { .. }) => {
                self.summary.newly_rejected += 1;
                (None, None, None)
            }
            _ => (None, None, None),
        };
        Ok(Row {
            request_id: sample.id, admitted_at: sample.created_at, admitted_model: sample.model,
            current: current.into_outcome(&mut self.summary.current), draft: draft.into_outcome(&mut self.summary.draft),
            route_changed, model_changed, output_changed,
        })
    }
}

#[utoipa::path(
    post, path = "/v1/routing-policy/impact", operation_id = "previewProjectRoutingImpact", tag = "native",
    summary = "Compare current and draft project policy on recent admitted workloads",
    description = "Report on up to eight recent provider-backed project receipts using current offers, availability evidence, and pricing. Uses a read-only snapshot and does not dispatch provider calls or read retained inputs.",
    security(("session_cookie" = [])),
    params(("account_id" = String, Query), ("project_id" = String, Query)),
    request_body = Draft,
    responses(
        (status = 200, description = "Scoped sample, policy outcomes, and paired estimates.", body = Impact),
        (status = 409, description = "Project revision changed.", body = crate::error::GatewayError),
        (status = 503, description = "Routing evidence is busy. Retry the same report.", body = crate::error::GatewayError,
         headers(("Retry-After" = u32, description = "Seconds before retrying the read."))),
        (status = "default", response = super::RequestErrorResponse),
    ),
)]
pub(super) async fn preview(
    State(state): State<AppState>,
    Extension(catalog): Extension<Arc<CatalogStore>>,
    Extension(runtime): Extension<Option<Arc<ProviderRuntime>>>,
    Extension(reads): Extension<ReadCapacity>,
    auth: AuthContext,
    Query(query): Query<ScopeQuery>,
    Json(mut draft): Json<Draft>,
) -> ApiResult<(HeaderMap, Json<Impact>)> {
    let (account, project) = managed_target(&state, &auth, query).await?;
    let project = project.ok_or_else(|| ApiError::BadRequest("project_id is required".into()))?;
    let days = draft.window_days.unwrap_or(7);
    if !matches!(days, 7 | 30) {
        return Err(ApiError::BadRequest("choose a seven- or thirty-day history window".into()));
    }
    let catalog = catalog.current();
    draft.policy.validate(&catalog)?;
    let scope = RequestScope { account: &account, project: &project, client_ref: None };
    let report = reads.routing(&state.pool, async |connection| {
        let current = Policies::load(&mut *connection, scope).await?;
        if current.project.revision != draft.expected_revision {
            return Err(ApiError::Conflict("project routing policy changed; reload the policy before previewing its impact".into()));
        }
        let mut changed = current.clone();
        draft.policy.keep_managed_fields(&changed.project.policy);
        changed.project.policy = draft.policy;
        let organization_revision = current.organization.revision;
        let project_revision = current.project.revision;
        let to = Utc::now();
        let from = to - TimeDelta::days(i64::from(days));
        let samples = samples::recent_samples(&mut *connection, scope, from, to, SAMPLE_LIMIT).await?;
        let mut comparison = Comparison { catalog: &catalog, runtime: runtime.as_deref(), current, draft: changed,
            summary: Summary::default(), totals: EstimateTotals::default() };
        let mut requests = Vec::with_capacity(samples.len());
        for sample in samples {
            requests.push(comparison.compare(&mut *connection, scope, sample).await?);
        }
        let EstimateTotals { pairs, current, draft } = comparison.totals;
        let paired_estimates = (pairs > 0).then(|| PairedEstimates {
            pairs, current_usd_nanos: current.to_string(), draft_usd_nanos: draft.to_string(),
            delta_usd_nanos: (draft - current).to_string(),
        });
        Ok(Impact { account_id: account.to_string(), project_id: project.to_string(), from, to,
            sample_limit: SAMPLE_LIMIT, organization_revision, project_revision, catalog_revision: catalog.revision.clone(),
            summary: comparison.summary, paired_estimates, requests })
    }).await?;
    managed_target(&state, &auth, ScopeQuery {
        account_id: Some(account.to_string()), project_id: Some(project.to_string()),
    }).await?;
    let mut headers = HeaderMap::new();
    headers.insert(CACHE_CONTROL, HeaderValue::from_static("private, no-store"));
    Ok((headers, Json(report)))
}
