use std::{collections::BTreeSet, sync::Arc};

use axum::{extract::{Path, Query, State}, http::HeaderMap, Extension, Json};
use chrono::{DateTime, Utc};
use db_queries::{gateway_catalog_watch::{self as db, Watch, WatchScope}, gateway_requests::RequestScope};
use ids::{AccountId, GatewayProjectId};
use serde::{Deserialize, Serialize};
use utoipa::{IntoParams, ToSchema};

use super::{Adapter, Catalog, CatalogStore, Changes, Declaration, ReadCapacity, Snapshot, public_model_id};
use crate::{
    error::{ApiError, ApiResult},
    gateway_demo::{
        CLIENT_REF, RequestErrorResponse,
        access::{self, Access, GatewayCaller, Permission, ReadRecheck, ScopeQuery},
        credential_budgets::direct_session,
        read_capacity::scope_read,
        routing_policy::Policies,
        write_capacity::WriteKind,
    },
    middleware::{AuthContext, Caller},
    state::AppState,
};

const PAGE_SIZE: usize = 12;
const PERMISSION: Permission = Permission::SubmitRequests;

#[derive(Deserialize, IntoParams)]
#[serde(deny_unknown_fields)]
#[into_params(parameter_in = Query)]
pub(in crate::gateway_demo) struct PageQuery {
    account_id: Option<String>,
    /// Continue from the previous page's exclusive release sequence.
    before: Option<i32>,
}

#[derive(Deserialize, IntoParams)]
#[serde(deny_unknown_fields)]
#[into_params(parameter_in = Query)]
pub(in crate::gateway_demo) struct WriteQuery {
    account_id: Option<String>,
}

#[derive(Clone, Copy, Deserialize, PartialEq, Eq, Serialize, ToSchema)]
#[serde(deny_unknown_fields)]
#[schema(as = CatalogWatchPreferences)]
struct Preferences {
    added_models: bool,
    alias_promotions: bool,
}

#[derive(Serialize, ToSchema)]
#[schema(as = CatalogWatchSettings)]
pub(in crate::gateway_demo) struct Settings {
    revision: i32,
    preferences: Preferences,
    read_through: Option<i32>,
}

impl Default for Settings {
    fn default() -> Self {
        Self { revision: 0, preferences: Preferences { added_models: true, alias_promotions: true }, read_through: None }
    }
}

impl From<Watch> for Settings {
    fn from(row: Watch) -> Self {
        Self { revision: row.revision, preferences: Preferences {
            added_models: row.added_models, alias_promotions: row.alias_promotions,
        }, read_through: row.read_through }
    }
}

#[derive(Deserialize, ToSchema)]
#[serde(deny_unknown_fields)]
#[schema(as = CatalogWatchUpdate)]
pub(in crate::gateway_demo) struct Update {
    /// The exact publication channel returned by the active catalog watch.
    channel: String,
    expected_revision: i32,
    preferences: Preferences,
    /// Optional observed sequence to acknowledge, inclusive.
    mark_read_through: Option<i32>,
}

#[derive(Serialize, ToSchema)]
#[serde(rename_all = "snake_case")]
#[schema(as = CatalogWatchState)]
enum Status {
    Unconfigured,
    AwaitingPublication,
    PublicationMismatch,
    Ready,
}

#[derive(Serialize, ToSchema)]
#[schema(as = CatalogWatchHead)]
struct Head {
    sequence: i32,
    observed_at: DateTime<Utc>,
    baseline: bool,
}

#[derive(Serialize, ToSchema)]
#[schema(as = CatalogWatchAlias)]
struct Alias {
    alias: String,
    model: String,
}

#[derive(Serialize, ToSchema)]
#[schema(as = CatalogWatchRelease)]
struct Release {
    sequence: i32,
    previous_sequence: i32,
    observed_at: DateTime<Utc>,
    added_models: Vec<String>,
    alias_promotions: Vec<Alias>,
    unread: bool,
}

#[derive(Serialize, ToSchema)]
#[schema(as = CatalogWatchPage)]
pub(in crate::gateway_demo) struct WatchPage {
    #[schema(value_type = String)]
    account_id: AccountId,
    #[schema(value_type = String)]
    project_id: GatewayProjectId,
    status: Status,
    channel: Option<String>,
    latest: Option<Head>,
    settings: Settings,
    releases: Vec<Release>,
    next_before: Option<i32>,
}

#[derive(Serialize, ToSchema)]
#[schema(as = CatalogWatchAcknowledgement)]
pub(in crate::gateway_demo) struct Acknowledgement {
    #[schema(value_type = String)]
    account_id: AccountId,
    #[schema(value_type = String)]
    project_id: GatewayProjectId,
    channel: String,
    settings: Settings,
}

#[utoipa::path(
    get, path = "/v1/projects/{project}/catalog-watch", operation_id = "getProjectCatalogWatch", tag = "catalog",
    security(("session_cookie" = [])), params(("project" = String, Path), PageQuery),
    responses((status = 200, description = "Private catalog changes visible to the current project and this member's read position.", body = WatchPage),
        (status = "default", response = RequestErrorResponse)),
)]
pub(in crate::gateway_demo) async fn get(
    State(state): State<AppState>, auth: AuthContext, headers: HeaderMap,
    Extension(store): Extension<Arc<CatalogStore>>, Extension(reads): Extension<ReadCapacity>,
    Path(project): Path<String>, Query(query): Query<PageQuery>,
) -> ApiResult<Json<WatchPage>> {
    if query.before.is_some_and(|value| value <= 0) {
        return Err(ApiError::BadRequest("invalid catalog watch cursor".into()));
    }
    let access = session_access(&state, &auth, &headers, query.account_id, project).await?;
    let scope = access.scope();
    let mut result = WatchPage {
        account_id: scope.account.clone(), project_id: scope.project.clone(), status: Status::Unconfigured,
        channel: None, latest: None, settings: Settings::default(), releases: Vec::new(), next_before: None,
    };
    if let Some(declaration) = &store.reviewed().public_release {
        let target = WatchScope { project: scope, user: &auth.user.id, channel: &declaration.channel };
        let (settings, policies) = scope_read(&state.pool, async |conn| {
            let settings = db::get(&mut *conn, &target).await?.map(Settings::from).unwrap_or_default();
            let policies = Policies::load_for(conn, scope, &access).await?;
            Ok((settings, policies))
        }).await?;
        result.channel = Some(declaration.channel.clone());
        result.settings = settings;
        let expected = reviewed_snapshot(store.reviewed())?;
        let (published, mut rows) = reads.history(&state.pool, false, async |conn| {
            let published = db::publication(&mut *conn, &declaration.channel, declaration.sequence).await?;
            let rows = match &published {
                Some(head) if head.snapshot == expected => db::page(conn, &declaration.channel, declaration.sequence,
                    query.before, (PAGE_SIZE + 1) as i64).await?,
                _ => Vec::new(),
            };
            Ok((published, rows))
        }).await?;
        result.status = match published {
            None => Status::AwaitingPublication,
            Some(head) if head.snapshot != expected => Status::PublicationMismatch,
            Some(head) => {
                result.latest = Some(Head { sequence: declaration.sequence, observed_at: head.observed_at,
                    baseline: head.previous_sequence.is_none() });
                let has_more = rows.len() > PAGE_SIZE;
                rows.truncate(PAGE_SIZE);
                result.next_before = has_more.then(|| rows[PAGE_SIZE - 1].sequence);
                let catalog = store.current();
                result.releases = scoped_releases(&catalog, &policies, scope, &result.settings, rows)?;
                Status::Ready
            }
        };
    }
    ReadRecheck { state: &state, headers }.confirm(scope, PERMISSION).await?;
    Ok(Json(result))
}

#[utoipa::path(
    put, path = "/v1/projects/{project}/catalog-watch", operation_id = "updateProjectCatalogWatch", tag = "catalog",
    security(("session_cookie" = [])), params(("project" = String, Path), WriteQuery), request_body = Update,
    responses((status = 200, description = "Current per-user watch preferences and read position.", body = Acknowledgement),
        (status = 409, description = "Watch preferences changed or the publication channel switched."),
        (status = "default", response = RequestErrorResponse)),
)]
pub(in crate::gateway_demo) async fn update(
    State(state): State<AppState>, auth: AuthContext, headers: HeaderMap, Extension(store): Extension<Arc<CatalogStore>>,
    Path(project): Path<String>, Query(query): Query<WriteQuery>, Json(input): Json<Update>,
) -> ApiResult<Json<Acknowledgement>> {
    if !(0..i32::MAX).contains(&input.expected_revision) || input.mark_read_through.is_some_and(|value| value <= 0) {
        return Err(ApiError::BadRequest("invalid catalog watch revision or read position".into()));
    }
    let access = session_access(&state, &auth, &headers, query.account_id, project).await?;
    let scope = access.scope();
    let declaration = store.reviewed().public_release.as_ref().filter(|declaration| declaration.channel == input.channel)
        .ok_or_else(|| ApiError::Conflict("catalog watch publication channel changed".into()))?;
    let expected = reviewed_snapshot(store.reviewed())?;
    let target = WatchScope { project: scope, user: &auth.user.id, channel: &declaration.channel };
    let kind = WriteKind::ContentMutation;
    let mut write = kind.begin(&state.pool, scope.account).await?;
    let tx = write.transaction();
    let saved = async {
        access::lock_browser_subject(tx, &auth, scope.account).await?;
        let role = access::lock_browser_project(tx, &auth, scope).await?;
        if role.client_ref.is_some() || !access::role_allows(&role.role, PERMISSION) {
            return Err(ApiError::Forbidden("project catalog access is required for this watch".into()));
        }
        check_publication(tx, declaration, &expected, input.mark_read_through).await?;
        let before = db::get(&mut **tx, &target).await?.map(Settings::from).unwrap_or_default();
        if already_applied(&before, &input) {
            return Ok(before);
        }
        if before.revision != input.expected_revision {
            return Err(changed());
        }
        let requested = Watch {
            revision: input.expected_revision, added_models: input.preferences.added_models,
            alias_promotions: input.preferences.alias_promotions, read_through: input.mark_read_through,
        };
        if let Some(saved) = db::update(tx, &target, &requested).await? {
            return Ok(saved.into());
        }
        let current = db::get(&mut **tx, &target).await?.map(Settings::from).ok_or_else(changed)?;
        if already_applied(&current, &input) {
            Ok(current)
        } else {
            Err(changed())
        }
    }.await.map_err(|error| kind.backpressure(error))?;
    write.commit().await?;
    Ok(Json(Acknowledgement {
        account_id: scope.account.clone(), project_id: scope.project.clone(), channel: input.channel, settings: saved,
    }))
}

async fn session_access(
    state: &AppState, auth: &AuthContext, headers: &HeaderMap, account_id: Option<String>, project: String,
) -> ApiResult<Access> {
    direct_session(auth, headers)?;
    if headers.contains_key(CLIENT_REF) {
        return Err(ApiError::BadRequest("catalog watch scope comes from the project and current session".into()));
    }
    let access = access::resolve(state, GatewayCaller::Account(Caller::Session(auth.clone())),
        ScopeQuery { account_id, project_id: Some(project) }, PERMISSION).await?;
    if access.scope().client_ref.is_some() {
        return Err(ApiError::Forbidden("catalog watch requires project-wide catalog access".into()));
    }
    Ok(access)
}

fn reviewed_snapshot(catalog: &Catalog) -> ApiResult<serde_json::Value> {
    serde_json::to_value(Snapshot::from_catalog(catalog))
        .map_err(|_| ApiError::Internal("could not encode the reviewed catalog snapshot".into()))
}

async fn check_publication(
    conn: &mut sqlx::PgConnection, declaration: &Declaration, expected: &serde_json::Value, mark: Option<i32>,
) -> ApiResult<()> {
    let Some(current) = db::publication(&mut *conn, &declaration.channel, declaration.sequence).await? else {
        return Err(ApiError::Conflict("the active catalog release has not been observed".into()));
    };
    if &current.snapshot != expected {
        return Err(ApiError::Conflict("the active catalog and observed publication disagree".into()));
    }
    if let Some(sequence) = mark {
        if sequence > declaration.sequence
            || (sequence != declaration.sequence && db::publication(conn, &declaration.channel, sequence).await?.is_none())
        {
            return Err(ApiError::BadRequest("mark read through an observed release in this catalog channel".into()));
        }
    }
    Ok(())
}

fn already_applied(settings: &Settings, input: &Update) -> bool {
    settings.preferences == input.preferences && input.mark_read_through.is_none_or(|mark| {
        settings.read_through.is_some_and(|current| current >= mark)
    })
}

fn changed() -> ApiError {
    ApiError::Conflict("catalog watch settings changed; reload before editing".into())
}

fn scoped_releases(
    catalog: &Catalog, policies: &Policies, scope: RequestScope<'_>, settings: &Settings, rows: Vec<db::Release>,
) -> ApiResult<Vec<Release>> {
    let visible = visible_models(catalog, policies, scope);
    let mut releases = Vec::new();
    for row in rows {
        let changes: Changes = serde_json::from_value(row.changes)
            .map_err(|_| ApiError::Internal("invalid catalog release changes".into()))?;
        let added_models: Vec<_> = changes.added_models.into_iter()
            .filter(|model| settings.preferences.added_models && visible.contains(model.as_str())).collect();
        let alias_promotions: Vec<_> = changes.alias_promotions.into_iter()
            .filter(|promotion| settings.preferences.alias_promotions && visible.contains(promotion.model.as_str())
                && catalog.resolve_model(&promotion.alias) == promotion.model
                && promotion.alias != promotion.model)
            .map(|promotion| Alias { alias: promotion.alias, model: promotion.model }).collect();
        if added_models.is_empty() && alias_promotions.is_empty() {
            continue;
        }
        releases.push(Release { sequence: row.sequence, previous_sequence: row.previous_sequence, observed_at: row.observed_at,
            added_models, alias_promotions, unread: settings.read_through.is_none_or(|mark| row.sequence > mark) });
    }
    Ok(releases)
}

pub(super) fn visible_models<'a>(
    catalog: &'a Catalog, policies: &Policies, scope: RequestScope<'_>,
) -> BTreeSet<&'a str> {
    let now = Utc::now();
    let requirements = policies.data_requirements(None);
    catalog.offers.iter().filter(|offer| {
        offer.adapter != Adapter::Mock && catalog.visible_to(offer, None)
            && catalog.model_offer_visible(offer, Some((policies, scope)))
            && !catalog.model_retired(&offer.model, now) && !catalog.expired_offer(&offer.id, now)
            && !super::super::consumer_funding::is_reserved_offer(catalog, offer)
            && requirements.mismatch(offer.data_handling.as_ref()).is_none()
    }).map(|offer| public_model_id(&offer.model)).collect()
}
