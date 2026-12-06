use std::{collections::{BTreeMap, BTreeSet}, sync::Arc, time::Duration};

use axum::{extract::{Query, State}, Extension, Json};
use chrono::{DateTime, Utc};
use db_queries::gateway_catalog_releases as releases;
use serde::{Deserialize, Serialize};
use tokio::time::{interval, timeout, MissedTickBehavior};
use utoipa::{IntoParams, ToSchema};

use super::{
    catalog::{public_model_id, valid_identifier, Adapter, Catalog},
    catalog_refresh::CatalogStore,
    read_capacity::ReadCapacity,
    readiness::Readiness,
};
use crate::{error::{ApiError, ApiResult}, state::AppState};

pub(super) mod rss;
pub(super) mod watch;
pub(super) mod delivery;

const DEFAULT_LIMIT: u8 = 8;
const MAX_LIMIT: u8 = 20;

#[derive(Clone, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub(super) struct Declaration {
    channel: String,
    sequence: i32,
}

impl Declaration {
    pub(super) fn validate(&self) -> anyhow::Result<()> {
        anyhow::ensure!(valid_identifier(&self.channel) && self.sequence > 0,
            "public_release requires a catalog channel identifier and a positive sequence");
        Ok(())
    }
}

#[derive(Debug, Deserialize, PartialEq, Eq, Serialize)]
struct Snapshot {
    models: BTreeSet<String>,
    aliases: BTreeMap<String, String>,
}

impl Snapshot {
    fn from_catalog(catalog: &Catalog) -> Self {
        let models: BTreeSet<String> = catalog.offers.iter()
            .filter(|offer| offer.adapter != Adapter::Mock
                && catalog.inside_cell(offer)
                && catalog.visible_to(offer, None)
                && !super::consumer_funding::is_reserved_offer(catalog, offer))
            .map(|offer| public_model_id(&offer.model).to_owned())
            .collect();
        let aliases = models.iter().flat_map(|model| {
            catalog.model_aliases.for_model(model).map(move |alias| (alias.to_owned(), model.clone()))
        }).collect();
        Self { models, aliases }
    }

    fn changes_since(&self, prior: &Self) -> Changes {
        let alias_promotions = self.aliases.iter().filter_map(|(alias, model)| {
            let previous_model = prior.aliases.get(alias)?;
            (previous_model != model).then(|| AliasPromotion {
                alias: alias.clone(), previous_model: previous_model.clone(), model: model.clone(),
            })
        }).collect();
        Changes {
            added_models: self.models.difference(&prior.models).cloned().collect(),
            retired_models: prior.models.difference(&self.models).cloned().collect(),
            alias_promotions,
        }
    }
}

#[derive(Deserialize, Serialize, ToSchema)]
struct AliasPromotion {
    alias: String,
    previous_model: String,
    model: String,
}

#[derive(Deserialize, Serialize, ToSchema)]
struct Changes {
    added_models: Vec<String>,
    retired_models: Vec<String>,
    alias_promotions: Vec<AliasPromotion>,
}

impl Changes {
    fn is_empty(&self) -> bool {
        self.added_models.is_empty() && self.retired_models.is_empty() && self.alias_promotions.is_empty()
    }
}

#[derive(PartialEq, Eq)]
enum Publication {
    Recorded,
    Unchanged,
    OlderSequence,
    ReusedSequence,
}

async fn observe(pool: &db::PgPool, declaration: &Declaration, snapshot: &Snapshot) -> anyhow::Result<Publication> {
    let encoded = serde_json::to_value(snapshot)?;
    let mut tx = pool.begin().await?;
    releases::lock(&mut tx, &declaration.channel).await?;
    let latest = releases::latest(&mut tx, &declaration.channel).await?;
    if let Some(current) = &latest {
        if current.sequence >= declaration.sequence {
            return Ok(if current.sequence > declaration.sequence {
                Publication::OlderSequence
            } else if current.snapshot == encoded {
                Publication::Unchanged
            } else {
                Publication::ReusedSequence
            });
        }
    }
    let changes = latest.as_ref().map(|row| {
        let prior: Snapshot = serde_json::from_value(row.snapshot.clone())?;
        let changes = snapshot.changes_since(&prior);
        (!changes.is_empty()).then(|| serde_json::to_value(changes)).transpose()
    }).transpose()?.flatten();
    releases::append(&mut tx, releases::NewObservation {
        channel: &declaration.channel, sequence: declaration.sequence,
        previous_sequence: latest.map(|row| row.sequence), snapshot: &encoded, changes: changes.as_ref(),
    }).await?;
    tx.commit().await?;
    Ok(Publication::Recorded)
}

pub(super) fn spawn(pool: db::PgPool, store: &CatalogStore, readiness: Arc<Readiness>) {
    let Some(declaration) = store.reviewed().public_release.clone() else { return };
    let snapshot = Snapshot::from_catalog(store.reviewed());
    readiness.tasks().spawn(async move {
        let mut timer = interval(Duration::from_secs(2));
        timer.set_missed_tick_behavior(MissedTickBehavior::Skip);
        let mut reported_unavailable = false;
        while readiness.work_tick(&mut timer).await {
            if !readiness.traffic_ready() {
                continue;
            }
            match timeout(Duration::from_secs(2), observe(&pool, &declaration, &snapshot)).await {
                Ok(Ok(Publication::ReusedSequence)) => {
                    tracing::warn!(channel = %declaration.channel, sequence = declaration.sequence,
                        "catalog release sequence reused with different public models or aliases");
                    return;
                }
                Ok(Ok(_)) => return,
                _ if !reported_unavailable => {
                    tracing::warn!(channel = %declaration.channel, sequence = declaration.sequence,
                        "catalog release observation unavailable; will retry");
                    reported_unavailable = true;
                }
                _ => {}
            }
        }
    });
}

#[derive(Deserialize, IntoParams)]
#[serde(deny_unknown_fields)]
#[into_params(parameter_in = Query)]
pub(super) struct PageParams {
    /// An exclusive release sequence from next_before.
    before: Option<i32>,
    /// Maximum changed releases per page. Defaults to 8.
    #[param(minimum = 1, maximum = 20)]
    limit: Option<u8>,
}

#[derive(Serialize, ToSchema)]
struct ObservedRelease {
    sequence: i32,
    observed_at: DateTime<Utc>,
}

#[derive(Serialize, ToSchema)]
struct CatalogRelease {
    sequence: i32,
    previous_sequence: i32,
    observed_at: DateTime<Utc>,
    #[serde(flatten)]
    changes: Changes,
}

#[derive(Serialize, ToSchema)]
pub(super) struct CatalogReleaseFeed {
    enabled: bool,
    latest: Option<ObservedRelease>,
    releases: Vec<CatalogRelease>,
    next_before: Option<i32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    rss_path: Option<&'static str>,
}

#[utoipa::path(
    get, path = "/v1/catalog/releases", operation_id = "listCatalogReleases", tag = "catalog",
    summary = "Read observed model changes across public catalog releases",
    description = "Lists additions, retirements, and alias promotions for the public catalog publication channel configured on this API. The first observed release establishes the baseline.",
    params(PageParams),
    responses(
        (status = 200, description = "Latest observed publication and paginated public model changes.", body = CatalogReleaseFeed),
        (status = 503, description = "Catalog history is temporarily busy.", body = crate::error::GatewayError),
        (status = "default", response = super::RequestErrorResponse),
    ),
)]
pub(super) async fn list(
    State(state): State<AppState>,
    Extension(store): Extension<Arc<CatalogStore>>,
    Extension(reads): Extension<ReadCapacity>,
    Query(query): Query<PageParams>,
) -> ApiResult<Json<CatalogReleaseFeed>> {
    read(&state, &store, &reads, query).await.map(Json)
}

async fn read(
    state: &AppState,
    store: &CatalogStore,
    reads: &ReadCapacity,
    query: PageParams,
) -> ApiResult<CatalogReleaseFeed> {
    let limit = query.limit.unwrap_or(DEFAULT_LIMIT);
    if !(1..=MAX_LIMIT).contains(&limit) || query.before.is_some_and(|before| before <= 0) {
        return Err(ApiError::BadRequest("invalid catalog release page".into()));
    }
    let Some(declaration) = &store.reviewed().public_release else {
        return Ok(CatalogReleaseFeed {
            enabled: false, latest: None, releases: Vec::new(), next_before: None, rss_path: None,
        });
    };
    let rows = reads.history(&state.pool, false, async |connection| {
        releases::page(connection, &declaration.channel, query.before, i64::from(limit) + 1).await
    }).await?;
    let latest = rows.first().map(|row| ObservedRelease {
        sequence: row.latest_sequence, observed_at: row.latest_observed_at,
    });
    let mut releases = Vec::new();
    for row in rows {
        let Some(changes) = row.changes else { continue };
        let (Some(sequence), Some(previous_sequence), Some(observed_at)) =
            (row.sequence, row.previous_sequence, row.observed_at)
        else {
            return Err(ApiError::Internal("invalid catalog release history".into()));
        };
        let changes = serde_json::from_value(changes)
            .map_err(|_| ApiError::Internal("invalid catalog release changes".into()))?;
        releases.push(CatalogRelease { sequence, previous_sequence, observed_at, changes });
    }
    let next_before = if releases.len() > usize::from(limit) {
        releases.pop();
        releases.last().map(|release| release.sequence)
    } else {
        None
    };
    Ok(CatalogReleaseFeed {
        enabled: true, latest, releases, next_before,
        rss_path: rss::console_url(&state.app_base_url).map(|_| rss::PATH),
    })
}
