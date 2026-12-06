use std::{collections::BTreeSet, sync::Arc};

use axum::{extract::{Query, State}, http::HeaderMap, Extension, Json};
use chrono::{Datelike, NaiveDate, Utc};
use db_queries::gateway_requests::RequestScope;
use serde::{Deserialize, Serialize};
use utoipa::{IntoParams, ToSchema};

use super::{
    access::{self, GatewayCaller, Permission, ReadRecheck, ScopeQuery},
    catalog::{public_model_id, reserved_model_id, valid_identifier, Catalog, Offer},
    catalog_refresh::CatalogStore,
    read_capacity::scope_read,
    routing_policy::Policies,
};
use crate::{error::{ApiError, ApiResult}, state::AppState};

const VERSION: u8 = 1;
const MAX_SERIES: usize = 32;
const MAX_SCORES: usize = 512;
const MAX_SELECTED: usize = 8;
const CODING_SCORE_MAX_AGE_DAYS: i64 = 90;

#[derive(Clone, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub(super) struct Snapshot {
    version: u8,
    series: Vec<Series>,
}

#[derive(Clone, Deserialize, Serialize, ToSchema)]
#[serde(deny_unknown_fields)]
#[schema(as = ModelBenchmarkSeries)]
struct Series {
    id: String,
    source: String,
    task: String,
    metric: String,
    unit: Unit,
    direction: Direction,
    as_of: NaiveDate,
    minimum: f64,
    maximum: f64,
    /// The operator reviewed this percentage series as a coding quality measure.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    #[schema(required = false)]
    coding_quality: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    citation_url: Option<String>,
    scores: Vec<Score>,
}

#[derive(Clone, Copy, Deserialize, Serialize, ToSchema)]
#[serde(rename_all = "snake_case")]
#[schema(as = ModelBenchmarkUnit)]
enum Unit {
    Score,
    Percent,
    Ratio,
    Count,
    Seconds,
    Milliseconds,
    TokensPerSecond,
}

#[derive(Clone, Copy, Deserialize, Serialize, ToSchema)]
#[serde(rename_all = "snake_case")]
#[schema(as = ModelBenchmarkDirection)]
enum Direction {
    HigherIsBetter,
    LowerIsBetter,
}

#[derive(Clone, Deserialize, Serialize, ToSchema)]
#[serde(deny_unknown_fields)]
#[schema(as = ModelBenchmarkScore)]
struct Score {
    /// Exact concrete catalog model on which the score was measured.
    model: String,
    value: f64,
}

#[derive(Clone, Debug, Deserialize, Serialize, ToSchema)]
#[serde(deny_unknown_fields)]
#[schema(as = CodingBenchmarkRequirement)]
pub struct CodingBenchmarkRequirement {
    pub series_id: String,
    /// Minimum accepted score as a percentage in basis points.
    #[schema(minimum = 0, maximum = 10000)]
    pub min_score_bps: u16,
}

impl CodingBenchmarkRequirement {
    pub(super) fn valid(&self) -> bool {
        valid_identifier(&self.series_id) && self.min_score_bps <= 10_000
    }
}

#[derive(Clone, Debug, Deserialize, Serialize, ToSchema)]
#[schema(as = CodingBenchmarkEvidence)]
pub struct CodingBenchmarkEvidence {
    pub series_id: String,
    pub score_bps: u16,
    pub as_of: NaiveDate,
}

fn percent_bps(value: f64) -> Option<u16> {
    let scaled = value * 100.0;
    let rounded = scaled.round();
    ((0.0..=10_000.0).contains(&scaled) && (scaled - rounded).abs() < 0.000_000_1)
        .then_some(rounded as u16)
}

pub(super) fn coding_score(
    catalog: &Catalog,
    offer: &Offer,
    requested: &CodingBenchmarkRequirement,
    today: NaiveDate,
) -> Option<CodingBenchmarkEvidence> {
    let snapshot = catalog.benchmark_snapshot.as_ref()?;
    let index = snapshot.series.binary_search_by(|series| series.id.cmp(&requested.series_id)).ok()?;
    let series = &snapshot.series[index];
    let age = (today - series.as_of).num_days();
    if !series.coding_quality || !(0..=CODING_SCORE_MAX_AGE_DAYS).contains(&age) {
        return None;
    }
    let model = public_model_id(&offer.model);
    let index = series.scores.binary_search_by(|score| score.model.as_str().cmp(model)).ok()?;
    Some(CodingBenchmarkEvidence {
        series_id: series.id.clone(),
        score_bps: percent_bps(series.scores[index].value)?,
        as_of: series.as_of,
    })
}

impl Snapshot {
    pub(super) fn normalize(&mut self, offers: &[Offer]) -> anyhow::Result<()> {
        use anyhow::ensure;

        ensure!(self.version == VERSION && self.series.len() <= MAX_SERIES,
            "benchmark_snapshot requires version 1 and at most {MAX_SERIES} series");
        ensure!(self.series.iter().map(|series| series.scores.len()).sum::<usize>() <= MAX_SCORES,
            "benchmark_snapshot accepts at most {MAX_SCORES} scores");
        let models: BTreeSet<_> = offers.iter().map(|offer| public_model_id(&offer.model)).collect();
        let mut seen = BTreeSet::new();
        let today = Utc::now().date_naive();
        for series in &mut self.series {
            ensure!(valid_identifier(&series.id) && seen.insert(series.id.clone()),
                "benchmark series require distinct valid identifiers");
            ensure!(valid_label(&series.source, 96) && valid_label(&series.task, 160) && valid_label(&series.metric, 96),
                "benchmark series {} requires source, task, and metric labels", series.id);
            ensure!(series.as_of.year() >= 1970 && series.as_of <= today,
                "benchmark series {} must record a valid observation date through today UTC", series.id);
            ensure!(series.unit.valid_bounds(series.minimum, series.maximum),
                "benchmark series {} has invalid bounds for its unit", series.id);
            if let Some(citation) = &mut series.citation_url {
                *citation = citation_url(citation)
                    .ok_or_else(|| anyhow::anyhow!("benchmark series {} requires a valid HTTPS citation URL", series.id))?;
            }
            let mut scored = BTreeSet::new();
            ensure!(!series.scores.is_empty() && series.scores.iter().all(|score| {
                models.contains(score.model.as_str()) && scored.insert(score.model.as_str())
                    && score.value.is_finite() && (series.minimum..=series.maximum).contains(&score.value)
            }), "benchmark series {} requires distinct concrete catalog models and in-range finite scores", series.id);
            ensure!(!series.coding_quality || (matches!(series.unit, Unit::Percent)
                && matches!(series.direction, Direction::HigherIsBetter)
                && series.minimum == 0.0 && series.maximum == 100.0
                && series.citation_url.is_some()
                && series.scores.iter().all(|score| percent_bps(score.value).is_some())),
                "coding benchmark series {} requires a cited higher-is-better percentage on a 0–100 scale, with at most two decimal places", series.id);
            series.scores.sort_unstable_by(|left, right| left.model.cmp(&right.model));
        }
        self.series.sort_unstable_by(|left, right| left.id.cmp(&right.id));
        Ok(())
    }
}

impl Unit {
    fn valid_bounds(self, minimum: f64, maximum: f64) -> bool {
        let domain = match self {
            Self::Score => -1_000_000_000.0..=1_000_000_000.0,
            Self::Percent => 0.0..=100.0,
            Self::Ratio => 0.0..=1.0,
            Self::Count | Self::Seconds | Self::Milliseconds | Self::TokensPerSecond => 0.0..=1_000_000_000.0,
        };
        minimum < maximum && domain.contains(&minimum) && domain.contains(&maximum)
    }
}

fn valid_label(value: &str, limit: usize) -> bool {
    !value.is_empty() && value.len() <= limit && value.trim() == value
        && !value.chars().any(|c| c.is_control() || matches!(c, '\u{202a}'..='\u{202e}' | '\u{2066}'..='\u{2069}'))
}

fn citation_url(value: &str) -> Option<String> {
    let authority = value.strip_prefix("https://")?.split(['/', '?', '#']).next()?;
    if authority.is_empty() || authority.contains('@') || value.len() > 1024
        || value.chars().any(|c| c.is_control() || c.is_whitespace() || c == '\\')
    {
        return None;
    }
    let url = reqwest::Url::parse(value).ok()?;
    (url.has_host() && url.username().is_empty() && url.password().is_none() && url.as_str().len() <= 1024)
        .then(|| url.into())
}

#[derive(Deserialize, IntoParams)]
#[serde(deny_unknown_fields)]
#[into_params(parameter_in = Query)]
pub(super) struct PublicQuery {
    /// Comma-separated catalog model names or release aliases. Supply one to eight distinct names.
    models: String,
    /// Limit evidence to this benchmark series.
    series: Option<String>,
}

#[derive(Deserialize, IntoParams)]
#[serde(deny_unknown_fields)]
#[into_params(parameter_in = Query)]
pub(super) struct ScopedQuery {
    /// Comma-separated catalog model names or release aliases. Supply one to eight distinct names.
    models: String,
    /// Limit evidence to this benchmark series.
    series: Option<String>,
    account_id: Option<String>,
    project_id: Option<String>,
    client_ref: Option<String>,
}

#[derive(Serialize, ToSchema)]
pub(super) struct ModelBenchmarkReport {
    version: u8,
    models: Vec<Model>,
    series: Vec<Series>,
}

#[derive(Serialize, ToSchema)]
#[schema(as = ModelBenchmarkSelection)]
struct Model {
    requested_model: String,
    /// Current concrete model selected by this catalog name or release alias.
    resolved_model: String,
}

#[utoipa::path(
    get, path = "/v1/catalog/benchmarks", operation_id = "listPublicModelBenchmarks", tag = "catalog",
    summary = "Compare reviewed benchmarks for public models",
    params(PublicQuery),
    responses((status = 200, body = ModelBenchmarkReport), (status = "default", response = super::RequestErrorResponse)),
)]
pub(super) async fn public(
    Extension(store): Extension<Arc<CatalogStore>>,
    Query(query): Query<PublicQuery>,
) -> ApiResult<Json<ModelBenchmarkReport>> {
    let requested = requested_models(&query.models, query.series.as_deref())?;
    Ok(Json(report(&store.current(), None, requested, query.series.as_deref())))
}

#[utoipa::path(
    get, path = "/v1/catalog/benchmarks/scoped", operation_id = "listProjectModelBenchmarks", tag = "catalog",
    summary = "Compare reviewed benchmarks for project-visible models",
    description = "Applies the same visibility and submission permission as scoped model discovery. Unavailable names are omitted.",
    security(("project_api_key" = []), ("session_cookie" = []), ("api_key" = [])),
    params(ScopedQuery),
    responses((status = 200, body = ModelBenchmarkReport), (status = "default", response = super::RequestErrorResponse)),
)]
pub(super) async fn scoped(
    State(state): State<AppState>,
    Extension(store): Extension<Arc<CatalogStore>>,
    caller: GatewayCaller,
    headers: HeaderMap,
    Query(query): Query<ScopedQuery>,
) -> ApiResult<Json<ModelBenchmarkReport>> {
    let requested = requested_models(&query.models, query.series.as_deref())?;
    let access = access::resolve(&state, caller, ScopeQuery { account_id: query.account_id, project_id: query.project_id },
        Permission::SubmitRequests).await?;
    let scope = access.for_client(query.client_ref.as_deref())?;
    let evidence = scope_read(&state.pool, async |connection| {
        let policies = Policies::load_for(connection, scope, &access).await?;
        Ok(report(&store.current(), Some((&policies, scope)), requested, query.series.as_deref()))
    }).await?;
    ReadRecheck { state: &state, headers }.confirm(scope, Permission::SubmitRequests).await?;
    Ok(Json(evidence))
}

fn requested_models<'a>(models: &'a str, series: Option<&str>) -> ApiResult<Vec<&'a str>> {
    if series.is_some_and(|id| !valid_identifier(id)) {
        return Err(ApiError::BadRequest("supply a valid benchmark series identifier".into()));
    }
    let model_names: Vec<_> = models.split(',').map(str::trim).take(MAX_SELECTED + 1).collect();
    let mut seen = BTreeSet::new();
    if model_names.len() > MAX_SELECTED || !model_names.iter().all(|model| valid_identifier(model) && seen.insert(*model)) {
        return Err(ApiError::BadRequest("supply one to eight distinct catalog model names".into()));
    }
    Ok(model_names)
}

fn report(
    catalog: &Catalog, scope: Option<(&Policies, RequestScope<'_>)>, requested: Vec<&str>, series_filter: Option<&str>,
) -> ModelBenchmarkReport {
    let visible: BTreeSet<_> = catalog.offers.iter()
        .filter(|offer| catalog.model_offer_visible(offer, scope))
        .map(|offer| public_model_id(&offer.model))
        .collect();
    let models: Vec<_> = requested.into_iter().filter_map(|name| {
        let resolved = catalog.resolve_model(name);
        (!reserved_model_id(name) && visible.contains(resolved))
            .then(|| Model { requested_model: name.to_owned(), resolved_model: resolved.to_owned() })
    }).collect();
    let selected: BTreeSet<_> = models.iter().map(|model| model.resolved_model.as_str()).collect();
    let series = catalog.benchmark_snapshot.iter().flat_map(|snapshot| &snapshot.series)
        .filter(|series| series_filter.is_none_or(|id| id == series.id))
        .filter_map(|series| {
            let mut series = series.clone();
            series.scores.retain(|score| selected.contains(score.model.as_str()));
            (!series.scores.is_empty()).then_some(series)
        }).collect();
    ModelBenchmarkReport { version: VERSION, models, series }
}
