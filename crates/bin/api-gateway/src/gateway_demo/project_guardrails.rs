use std::{collections::BTreeMap, sync::Arc};

use axum::{extract::{Extension, Path, Query, State}, http::HeaderMap, Json};
use db_queries::gateway_projects::{credential_budget, principal_budget};
use ids::{AccountId, GatewayPrincipalId, GatewayProjectId, GatewayProjectKeyId};
use serde::{Deserialize, Serialize};
use utoipa::ToSchema;

use super::{
    access::{self, parse_id},
    catalog_refresh::CatalogStore,
    credential_budgets::direct_session,
    data_handling::DataRequirements,
    principal_guardrails::Guardrail,
    projects::{managed_project, OrganizationQuery},
    routing_settings::{current, save_revision, PolicyAuditTarget},
};
use crate::{error::{ApiError, ApiResult}, middleware::AuthContext, state::AppState};

const MAX_GUARDRAILS: usize = 64;
const MAX_ASSIGNMENTS: usize = 256;

#[derive(Clone, Default, Deserialize, Serialize, ToSchema)]
#[serde(deny_unknown_fields)]
pub(super) struct ProjectGuardrails {
    /// Reusable routing rules, keyed by their project-local name.
    definitions: BTreeMap<String, Guardrail>,
    /// One named guardrail per service principal ID.
    #[schema(value_type = BTreeMap<String, String>)]
    assignments: BTreeMap<GatewayPrincipalId, String>,
    /// One named guardrail per exact project inference credential ID.
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    #[schema(value_type = BTreeMap<String, String>)]
    key_assignments: BTreeMap<GatewayProjectKeyId, String>,
}

impl ProjectGuardrails {
    pub(super) fn is_empty(&self) -> bool {
        self.definitions.is_empty() && self.assignments.is_empty() && self.key_assignments.is_empty()
    }

    pub(super) fn is_consistent(&self) -> bool {
        self.assignments.values().chain(self.key_assignments.values()).all(|name| self.definitions.contains_key(name))
    }

    pub(super) fn assignment(&self, principal: &GatewayPrincipalId) -> Option<&str> {
        self.assignments.get(principal).map(String::as_str)
    }

    pub(super) fn guardrail(&self, principal: &GatewayPrincipalId) -> Option<&Guardrail> {
        self.assignment(principal).and_then(|name| self.definitions.get(name))
    }

    pub(super) fn key_guardrail(&self, key: &GatewayProjectKeyId) -> Option<&Guardrail> {
        self.key_assignments.get(key).and_then(|name| self.definitions.get(name))
    }

    fn assign_key(&mut self, key: GatewayProjectKeyId, name: String) -> ApiResult<bool> {
        let previous = self.key_assignments.get(&key);
        if previous == Some(&name) {
            return Ok(false);
        }
        if previous.is_none() && self.key_assignments.len() >= MAX_ASSIGNMENTS {
            return Err(ApiError::BadRequest("this project has 256 exact credential guardrail assignments".into()));
        }
        self.key_assignments.insert(key, name);
        Ok(true)
    }
}

#[derive(Serialize, ToSchema)]
pub(super) struct ProjectGuardrailView {
    /// Current project routing revision, shared with direct guardrail and routing settings updates.
    revision: i32,
    guardrails: ProjectGuardrails,
}

#[derive(Deserialize, ToSchema)]
#[serde(deny_unknown_fields)]
pub(super) struct ProjectGuardrailUpdate {
    expected_revision: i32,
    change: GuardrailChange,
}

#[derive(Deserialize, ToSchema)]
#[serde(tag = "action", rename_all = "snake_case", deny_unknown_fields)]
enum GuardrailChange {
    Save { name: String, guardrail: Guardrail },
    Delete { name: String },
    Assign { principal_id: String, name: String },
    Unassign { principal_id: String },
    AssignKey { key_id: String, name: String },
    UnassignKey { key_id: String },
}

impl GuardrailChange {
    fn validate(&mut self, catalog: &super::catalog::Catalog) -> ApiResult<()> {
        match self {
            Self::Save { name, guardrail } => {
                validate_name(name)?;
                guardrail.normalize(catalog)
            }
            Self::Delete { name } | Self::Assign { name, .. } | Self::AssignKey { name, .. } => validate_name(name),
            Self::Unassign { .. } | Self::UnassignKey { .. } => Ok(()),
        }
    }
}

#[utoipa::path(
    get, path = "/v1/projects/{project}/routing-guardrails",
    operation_id = "getProjectRoutingGuardrails", tag = "native",
    summary = "Read named project routing guardrails and their principal and exact credential assignments",
    security(("session_cookie" = [])),
    params(("project" = String, Path), ("account_id" = String, Query)),
    responses((status = 200, body = ProjectGuardrailView, description = "Current definitions and explicit assignments, including retained assignments to revoked or expired project credentials and revoked principals."),
              (status = "default", response = super::RequestErrorResponse)),
)]
pub(super) async fn get(
    State(state): State<AppState>,
    auth: AuthContext,
    headers: HeaderMap,
    Path(project): Path<String>,
    Query(query): Query<OrganizationQuery>,
) -> ApiResult<Json<ProjectGuardrailView>> {
    direct_session(&auth, &headers)?;
    let (account, project) = managed_project(&state, &auth, &query, &project).await?;
    let revision = current(&state.pool, &account, Some(&project.id)).await?;
    access::recheck_browser_account_admin(&state.pool, &auth, &account).await?;
    Ok(Json(ProjectGuardrailView { revision: revision.revision, guardrails: revision.policy.project_guardrails }))
}

#[utoipa::path(
    put, path = "/v1/projects/{project}/routing-guardrails",
    operation_id = "updateProjectRoutingGuardrails", tag = "native",
    summary = "Manage named guardrails and assign them to principals or exact project credentials",
    description = "A request must satisfy organization, project, principal and exact credential rules together. Updating a named guardrail applies the new revision to its assignments atomically.",
    security(("session_cookie" = [])),
    params(("project" = String, Path), ("account_id" = String, Query)),
    request_body = ProjectGuardrailUpdate,
    responses((status = 200, body = ProjectGuardrailView, description = "Current definitions and assignments after the update."),
              (status = 409, description = "The routing revision changed or the named guardrail is still assigned."),
              (status = "default", response = super::RequestErrorResponse)),
)]
pub(super) async fn update(
    State(state): State<AppState>,
    Extension(catalog): Extension<Arc<CatalogStore>>,
    auth: AuthContext,
    headers: HeaderMap,
    Path(project): Path<String>,
    Query(query): Query<OrganizationQuery>,
    Json(mut input): Json<ProjectGuardrailUpdate>,
) -> ApiResult<Json<ProjectGuardrailView>> {
    direct_session(&auth, &headers)?;
    let (account, project) = managed_project(&state, &auth, &query, &project).await?;
    input.change.validate(&catalog.current())?;
    let mut tx = state.pool.begin_with("BEGIN ISOLATION LEVEL READ COMMITTED").await?;
    access::lock_browser_account_write(&mut tx, &auth, &account).await?;
    let mut prior = current(&mut *tx, &account, Some(&project.id)).await?;
    if input.expected_revision != prior.revision {
        return Err(ApiError::Conflict("routing policy changed; reload guardrails".into()));
    }
    let guardrails = &mut prior.policy.project_guardrails;
    let mut changed_principal = None;
    let mut changed_key = None;
    let changed = match input.change {
        GuardrailChange::Save { name, mut guardrail } => {
            let previous = guardrails.definitions.get(&name);
            DataRequirements::retain_privacy_requirements(&mut guardrail.data_requirements,
                previous.and_then(|item| item.data_requirements.as_ref()));
            if guardrail.is_empty() {
                return Err(ApiError::BadRequest("a named guardrail needs at least one restriction".into()));
            }
            if previous.is_none() && guardrails.definitions.len() >= MAX_GUARDRAILS {
                return Err(ApiError::BadRequest("this project has 64 named guardrails".into()));
            }
            let changed = previous != Some(&guardrail);
            if changed {
                guardrails.definitions.insert(name, guardrail);
            }
            changed
        }
        GuardrailChange::Delete { name } => {
            if guardrails.assignments.values().chain(guardrails.key_assignments.values()).any(|assigned| assigned == &name) {
                return Err(ApiError::Conflict("unassign this guardrail before deleting it".into()));
            }
            guardrails.definitions.remove(&name).is_some()
        }
        GuardrailChange::Assign { principal_id, name } => {
            let principal = parse_id(&principal_id, "principal_id")?;
            if principal_budget::find(&mut *tx, &account, &project.id, &principal).await?.is_none() {
                return Err(ApiError::NotFound("active service principal not found".into()));
            }
            if !guardrails.definitions.contains_key(&name) {
                return Err(ApiError::NotFound("named guardrail not found".into()));
            }
            let previous = guardrails.assignment(&principal);
            let changed = previous != Some(name.as_str());
            if changed {
                if previous.is_none() && guardrails.assignments.len() >= MAX_ASSIGNMENTS {
                    return Err(ApiError::BadRequest("this project has 256 guardrail assignments".into()));
                }
                guardrails.assignments.insert(principal.clone(), name);
                changed_principal = Some(principal);
            }
            changed
        }
        GuardrailChange::Unassign { principal_id } => {
            let principal = parse_id(&principal_id, "principal_id")?;
            let changed = guardrails.assignments.remove(&principal).is_some();
            if changed {
                changed_principal = Some(principal);
            } else if principal_budget::find(&mut *tx, &account, &project.id, &principal).await?.is_none() {
                return Err(ApiError::NotFound("service principal or retained assignment not found".into()));
            }
            changed
        }
        GuardrailChange::AssignKey { key_id, name } => {
            let key = parse_id(&key_id, "key_id")?;
            if !active_key(&mut tx, &account, &project.id, &key).await? {
                return Err(ApiError::NotFound("active project inference credential not found".into()));
            }
            if !guardrails.definitions.contains_key(&name) {
                return Err(ApiError::NotFound("named guardrail not found".into()));
            }
            let changed = guardrails.assign_key(key.clone(), name)?;
            if changed {
                changed_key = Some(key);
            }
            changed
        }
        GuardrailChange::UnassignKey { key_id } => {
            let key = parse_id(&key_id, "key_id")?;
            let changed = guardrails.key_assignments.remove(&key).is_some();
            if changed {
                changed_key = Some(key);
            } else if !active_key(&mut tx, &account, &project.id, &key).await? {
                return Err(ApiError::NotFound("project inference credential or retained assignment not found".into()));
            }
            changed
        }
    };
    if changed {
        let policy = std::mem::take(&mut prior.policy);
        prior = prior.next(policy)?;
        let target = changed_principal.as_ref().map(PolicyAuditTarget::Principal)
            .or_else(|| changed_key.as_ref().map(PolicyAuditTarget::Credential));
        save_revision(&mut tx, &auth, &account, Some(&project.id), &prior, target).await?;
    }
    access::lock_browser_account_admin(&mut tx, &auth, &account).await?;
    tx.commit().await?;
    Ok(Json(ProjectGuardrailView { revision: prior.revision, guardrails: prior.policy.project_guardrails }))
}

async fn active_key(
    conn: &mut sqlx::PgConnection, account: &AccountId, project: &GatewayProjectId, key: &GatewayProjectKeyId,
) -> ApiResult<bool> {
    // This lookup joins the exact key to its active principal in the same project.
    let credential = credential_budget::Credential::Project(project, key);
    Ok(credential_budget::find(conn, account, credential).await?.is_some())
}

/// The caller has verified both keys share an account, project and principal
/// and holds the account write lock through issuance.
pub(super) async fn inherit_key_assignment(
    tx: &mut sqlx::Transaction<'_, sqlx::Postgres>, auth: &AuthContext,
    account: &AccountId, project: &GatewayProjectId,
    source: &GatewayProjectKeyId, issued: &GatewayProjectKeyId,
) -> ApiResult<()> {
    let mut prior = current(&mut **tx, account, Some(project)).await?;
    if let Some(name) = prior.policy.project_guardrails.key_assignments.get(source).cloned() {
        prior.policy.project_guardrails.assign_key(issued.clone(), name)?;
        let policy = std::mem::take(&mut prior.policy);
        let next = prior.next(policy)?;
        save_revision(tx, auth, account, Some(project), &next, Some(PolicyAuditTarget::Credential(issued))).await?;
    }
    Ok(())
}

fn validate_name(name: &str) -> ApiResult<()> {
    if name.len() > 48 || name.split('-').any(|part| part.is_empty()
        || !part.bytes().all(|byte| byte.is_ascii_lowercase() || byte.is_ascii_digit()))
    {
        return Err(ApiError::BadRequest("use a guardrail name of 1 to 48 lowercase letters, digits, and single hyphens".into()));
    }
    Ok(())
}
