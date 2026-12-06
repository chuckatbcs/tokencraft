use std::net::IpAddr;

use axum::{extract::{Path, State}, http::HeaderMap, Json};
use db_queries::{account_audit_logs::{self, NewAccountAuditLog}, gateway_key_networks as db};
use enums::{AuditEvent, MemberRole};
use ids::AccountId;
use serde::{Deserialize, Serialize};
use utoipa::ToSchema;

use super::{
    access::{lock_browser_account_admin, lock_browser_account_write, parse_id, recheck_browser_account_admin},
    credential_budgets::direct_session, read_capacity::scope_read, write_capacity::WriteKind, RequestErrorResponse,
};
use crate::{
    authz::{require_account_role, require_account_role_on}, error::{ApiError, ApiResult},
    middleware::{key_network, AuthContext}, state::AppState,
};

#[derive(Deserialize, ToSchema)]
#[serde(deny_unknown_fields)]
#[schema(as = OrganizationKeyNetworksUpdate)]
pub(super) struct Update {
    expected_revision: i32,
    /// Up to 32 IPv4 or IPv6 addresses or CIDRs. An empty list disables the policy.
    #[schema(max_items = 32)]
    networks: Vec<String>,
}

#[derive(Serialize, ToSchema)]
#[schema(as = OrganizationKeyNetworksPolicy)]
pub(super) struct PolicyView {
    #[schema(value_type = String)]
    account_id: AccountId,
    revision: i32,
    networks: Vec<String>,
    /// The verified source for this dashboard request.
    #[schema(required = true)]
    source_ip: Option<String>,
    /// Whether a key using the current source would pass the network policy.
    source_allowed: bool,
}

impl PolicyView {
    fn new(account_id: AccountId, policy: db::Policy, source: Option<IpAddr>) -> Self {
        Self { account_id, revision: policy.revision, networks: policy.networks,
            source_ip: source.map(|ip| ip.to_string()), source_allowed: policy.source_allowed }
    }
}

#[utoipa::path(
    get, path = "/v1/organizations/{account}/key-networks", operation_id = "getOrganizationKeyNetworks", tag = "api-keys",
    security(("session_cookie" = [])), params(("account" = String, Path)),
    responses((status = 200, description = "Current organization API key allowlist and verified source.", body = PolicyView),
        (status = "default", response = RequestErrorResponse)),
)]
pub(super) async fn get(
    State(state): State<AppState>, auth: AuthContext, headers: HeaderMap, Path(account): Path<String>,
) -> ApiResult<Json<PolicyView>> {
    direct_session(&auth, &headers)?;
    let account = parse_id(&account, "account")?;
    let source = key_network::source();
    let policy = scope_read(&state.pool, async |conn| {
        require_account_role_on(&mut *conn, &auth.user.id, &account, MemberRole::ADMINS).await?;
        db::get(conn, &account, source).await?.ok_or_else(missing)
    }).await?;
    recheck_browser_account_admin(&state.pool, &auth, &account).await?;
    Ok(Json(PolicyView::new(account, policy, source)))
}

#[utoipa::path(
    put, path = "/v1/organizations/{account}/key-networks", operation_id = "updateOrganizationKeyNetworks", tag = "api-keys",
    security(("session_cookie" = [])), params(("account" = String, Path)), request_body = Update,
    responses((status = 200, description = "Saved organization API key network policy.", body = PolicyView),
        (status = 409, description = "The policy revision changed."), (status = "default", response = RequestErrorResponse)),
)]
pub(super) async fn update(
    State(state): State<AppState>, auth: AuthContext, headers: HeaderMap,
    Path(account): Path<String>, Json(input): Json<Update>,
) -> ApiResult<Json<PolicyView>> {
    direct_session(&auth, &headers)?;
    let account = parse_id(&account, "account")?;
    if !(0..i32::MAX).contains(&input.expected_revision) {
        return Err(ApiError::BadRequest("invalid key network policy revision".into()));
    }
    let networks = normalize(input.networks)?;
    let source = key_network::source();
    require_account_role(&state.pool, &auth.user.id, &account, MemberRole::ADMINS).await?;
    let kind = WriteKind::ContentMutation;
    let mut write = kind.begin(&state.pool, &account).await?;
    let tx = write.transaction();
    let saved = async {
        lock_browser_account_write(tx, &auth, &account).await?;
        lock_browser_account_admin(tx, &auth, &account).await?;
        let mut current = db::get(&mut **tx, &account, source).await?.ok_or_else(missing)?;
        current.networks = normalize(current.networks)?;
        if current.networks == networks {
            return Ok(current);
        }
        if current.revision != input.expected_revision {
            return Err(changed());
        }
        let saved = db::update(&mut **tx, &account, input.expected_revision, &networks, source)
            .await?.ok_or_else(changed)?;
        account_audit_logs::create_account_audit_log(&mut **tx, NewAccountAuditLog {
            account_id: &account, event: AuditEvent::GatewayKeyNetworksChanged, actor_user_id: Some(&auth.user.id),
            user_id: None, target_type: Some("gateway_key_networks"), target_id: Some(account.as_str()),
            data: Some(serde_json::json!({
                "revision": saved.revision, "previous_network_count": current.networks.len(), "network_count": saved.networks.len(),
            })), ip: None,
        }).await?;
        Ok(saved)
    }.await.map_err(|error| kind.backpressure(error))?;
    write.commit().await?;
    Ok(Json(PolicyView::new(account, saved, source)))
}

fn normalize(values: Vec<String>) -> ApiResult<Vec<String>> {
    if values.len() > 32 {
        return Err(ApiError::BadRequest("supply at most 32 approved networks".into()));
    }
    let mut networks: Vec<String> = values.into_iter().map(|value| parse_network(value.trim())).collect::<ApiResult<_>>()?;
    networks.sort_unstable();
    networks.dedup();
    Ok(networks)
}

fn parse_network(value: &str) -> ApiResult<String> {
    let invalid = || ApiError::BadRequest("supply IPv4 or IPv6 addresses or CIDRs with zero host bits".into());
    let (address, prefix) = value.split_once('/').map_or((value, None), |(address, prefix)| (address, Some(prefix)));
    let address: IpAddr = address.parse().map_err(|_| invalid())?;
    let prefix = prefix.map(str::parse::<u8>).transpose().map_err(|_| invalid())?;
    match address {
        IpAddr::V4(ip) => {
            let bits = prefix.unwrap_or(32);
            if bits > 32 || u32::from(ip) & u32::MAX.checked_shr(u32::from(bits)).unwrap_or(0) != 0 {
                return Err(invalid());
            }
            Ok(format!("{ip}/{bits}"))
        }
        IpAddr::V6(ip) => {
            let bits = prefix.unwrap_or(128);
            if ip.to_ipv4_mapped().is_some() || bits > 128
                || u128::from(ip) & u128::MAX.checked_shr(u32::from(bits)).unwrap_or(0) != 0 {
                return Err(invalid());
            }
            Ok(format!("{ip}/{bits}"))
        }
    }
}

fn missing() -> ApiError {
    ApiError::NotFound("account not found".into())
}

fn changed() -> ApiError {
    ApiError::Conflict("the key network policy changed; reload before saving".into())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn network_values_canonicalize_without_widening_host_addresses() {
        assert_eq!(parse_network("2001:DB8::1").unwrap(), "2001:db8::1/128");
        assert_eq!(parse_network("192.0.2.4").unwrap(), "192.0.2.4/32");
        assert_eq!(parse_network("192.0.2.0/24").unwrap(), "192.0.2.0/24");
        assert_eq!(parse_network("::/0").unwrap(), "::/0");
        for invalid in ["192.0.2.4/24", "2001:db8::1/64", "::ffff:192.0.2.4",
            "192.0.2.4/33", "2001:db8::/129", "example.com"] {
            assert!(parse_network(invalid).is_err(), "{invalid}");
        }
    }
}
