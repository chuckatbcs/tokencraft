use axum::{
    extract::{DefaultBodyLimit, Path, Query, State},
    http::StatusCode,
    routing::get as route_get,
    Json, Router,
};
use db_queries::gateway_requests::RequestScope;
use serde::Deserialize;
use utoipa::IntoParams;

use crate::{error::{ApiError, ApiResult}, state::AppState};
use crate::gateway_demo::{
    management_keys::{automation::{ManagementAccess, NoQuery}, ManagementKeyPurpose},
    write_capacity::WriteKind,
};

use super::{append_version, load_page, load_version, load_versions, missing, Author, Config, Create, Preset, PresetPage, Update, VersionPage, MAX_BODY_BYTES};

pub(super) fn router() -> Router<AppState> {
    Router::new()
        .route("/v1/management/presets", route_get(list).post(create)
            .layer(DefaultBodyLimit::max(MAX_BODY_BYTES)))
        .route("/v1/management/presets/:slug", route_get(get).put(update)
            .layer(DefaultBodyLimit::max(MAX_BODY_BYTES)))
        .route("/v1/management/presets/:slug/versions", route_get(versions))
        .route("/v1/management/presets/:slug/versions/:revision", route_get(version))
}

#[derive(Deserialize, IntoParams)]
#[serde(deny_unknown_fields)]
#[into_params(parameter_in = Query)]
pub(in crate::gateway_demo) struct PageQuery {
    /// Continue after the previous page's last slug.
    after: Option<String>,
}

#[derive(Deserialize, IntoParams)]
#[serde(deny_unknown_fields)]
#[into_params(parameter_in = Query)]
pub(in crate::gateway_demo) struct VersionQuery {
    /// Read revisions older than this cursor.
    before: Option<i64>,
}

fn scope(access: &ManagementAccess) -> ApiResult<RequestScope<'_>> {
    access.require_purpose(ManagementKeyPurpose::ChatPresets)?;
    let scope = access.scope();
    if scope.client_ref.is_some() {
        return Err(ApiError::Forbidden("preset management requires a project-wide credential".into()));
    }
    Ok(scope)
}

#[utoipa::path(
    get, path = "/v1/management/presets", operation_id = "listManagedChatPresets", tag = "native",
    summary = "List chat presets within the preset management key's project",
    security(("management_api_key" = [])), params(PageQuery),
    responses((status = 200, description = "Latest scoped chat presets.", body = PresetPage),
        (status = "default", response = crate::gateway_demo::RequestErrorResponse)),
)]
pub(in crate::gateway_demo) async fn list(
    State(state): State<AppState>, access: ManagementAccess, Query(query): Query<PageQuery>,
) -> ApiResult<Json<PresetPage>> {
    let page = load_page(&state, scope(&access)?, query.after.as_deref()).await?;
    access.recheck(&state).await?;
    access.observe_success(&state);
    Ok(Json(page))
}

#[utoipa::path(
    get, path = "/v1/management/presets/{slug}", operation_id = "getManagedChatPreset", tag = "native",
    summary = "Read the latest revision of a managed chat preset",
    security(("management_api_key" = [])), params(("slug" = String, Path)),
    responses((status = 200, description = "Scoped chat preset.", body = Preset),
        (status = "default", response = crate::gateway_demo::RequestErrorResponse)),
)]
pub(in crate::gateway_demo) async fn get(
    State(state): State<AppState>, access: ManagementAccess, Path(slug): Path<String>, Query(_query): Query<NoQuery>,
) -> ApiResult<Json<Preset>> {
    read(&state, &access, &slug, None).await
}

#[utoipa::path(
    get, path = "/v1/management/presets/{slug}/versions", operation_id = "listManagedChatPresetVersions", tag = "native",
    summary = "List immutable revisions of a managed chat preset",
    security(("management_api_key" = [])), params(("slug" = String, Path), VersionQuery),
    responses((status = 200, description = "Scoped revisions in newest-first order.", body = VersionPage),
        (status = "default", response = crate::gateway_demo::RequestErrorResponse)),
)]
pub(in crate::gateway_demo) async fn versions(
    State(state): State<AppState>, access: ManagementAccess, Path(slug): Path<String>, Query(query): Query<VersionQuery>,
) -> ApiResult<Json<VersionPage>> {
    let page = load_versions(&state, scope(&access)?, &slug, query.before).await?;
    access.recheck(&state).await?;
    let page = page.ok_or_else(missing)?;
    access.observe_success(&state);
    Ok(Json(page))
}

#[utoipa::path(
    get, path = "/v1/management/presets/{slug}/versions/{revision}", operation_id = "getManagedChatPresetVersion", tag = "native",
    summary = "Read an exact managed chat preset revision",
    security(("management_api_key" = [])), params(("slug" = String, Path), ("revision" = i64, Path)),
    responses((status = 200, description = "Exact scoped revision.", body = Preset),
        (status = "default", response = crate::gateway_demo::RequestErrorResponse)),
)]
pub(in crate::gateway_demo) async fn version(
    State(state): State<AppState>, access: ManagementAccess, Path((slug, revision)): Path<(String, i64)>, Query(_query): Query<NoQuery>,
) -> ApiResult<Json<Preset>> {
    read(&state, &access, &slug, Some(revision)).await
}

async fn read(state: &AppState, access: &ManagementAccess, slug: &str, revision: Option<i64>) -> ApiResult<Json<Preset>> {
    let row = load_version(state, scope(access)?, slug, revision).await?;
    access.recheck(state).await?;
    let row = row.ok_or_else(missing)?;
    access.observe_success(state);
    Ok(Json(row))
}

#[utoipa::path(
    post, path = "/v1/management/presets", operation_id = "createManagedChatPreset", tag = "native",
    summary = "Create a chat preset in the preset management key's project",
    security(("management_api_key" = [])), request_body = Create,
    responses((status = 201, description = "Created preset revision 1.", body = Preset),
        (status = 409, description = "This preset slug already exists."),
        (status = "default", response = crate::gateway_demo::RequestErrorResponse)),
)]
pub(in crate::gateway_demo) async fn create(
    State(state): State<AppState>, access: ManagementAccess, Query(_query): Query<NoQuery>, Json(input): Json<Create>,
) -> ApiResult<(StatusCode, Json<Preset>)> {
    let preset = save(&state, &access, &input.slug, 0, input.config).await?;
    Ok((StatusCode::CREATED, Json(preset)))
}

#[utoipa::path(
    put, path = "/v1/management/presets/{slug}", operation_id = "updateManagedChatPreset", tag = "native",
    summary = "Append an exact successor revision using the current revision",
    security(("management_api_key" = [])), params(("slug" = String, Path)), request_body = Update,
    responses((status = 200, description = "New scoped revision.", body = Preset),
        (status = 409, description = "The current preset revision changed."),
        (status = "default", response = crate::gateway_demo::RequestErrorResponse)),
)]
pub(in crate::gateway_demo) async fn update(
    State(state): State<AppState>, access: ManagementAccess, Path(slug): Path<String>,
    Query(_query): Query<NoQuery>, Json(input): Json<Update>,
) -> ApiResult<Json<Preset>> {
    if !(1..i64::MAX).contains(&input.expected_revision) {
        return Err(ApiError::BadRequest("invalid expected chat preset revision".into()));
    }
    Ok(Json(save(&state, &access, &slug, input.expected_revision, input.config).await?))
}

async fn save(
    state: &AppState, access: &ManagementAccess, slug: &str, expected: i64, config: Config,
) -> ApiResult<Preset> {
    let scope = scope(access)?;
    access.require_write()?;
    let kind = WriteKind::Admission;
    let mut write = kind.begin(&state.pool, scope.account).await?;
    let tx = write.transaction();
    let preset = async {
        access.lock(tx).await?;
        let saved = append_version(tx, scope, Author::ManagementKey(access.id()), slug, expected, config).await?;
        access.confirm(tx).await?;
        Ok(saved)
    }.await.map_err(|error| kind.backpressure(error))?;
    write.commit().await?;
    access.observe_success(state);
    Ok(preset)
}
