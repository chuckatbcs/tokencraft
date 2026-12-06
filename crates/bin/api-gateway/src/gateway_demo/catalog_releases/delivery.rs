use std::{sync::Arc, time::Duration};

use chrono::{DateTime, Utc};
use db_queries::{gateway_catalog_releases, gateway_requests::RequestScope, gateway_webhooks::{catalog_delivery, Claim}};
use ids::GatewayWebhookDeliveryId;
use serde::{Deserialize, Serialize};
use sqlx::PgConnection;

use super::{watch, Catalog, CatalogStore, Changes, Declaration, Readiness, Snapshot};
use crate::{
    error::{ApiError, ApiResult},
    gateway_demo::{access::parse_id, routing_policy::Policies},
};

const ENTRY_LIMIT: usize = 64;
const TICK: Duration = Duration::from_secs(1);
const QUERY_TIMEOUT: Duration = Duration::from_secs(3);

#[derive(Deserialize, Serialize)]
struct Alias {
    alias: String,
    model: String,
}

#[derive(Deserialize, Serialize)]
struct Data {
    project_id: String,
    channel: String,
    added_models: Vec<String>,
    alias_promotions: Vec<Alias>,
    omitted_entries: usize,
}

#[derive(Deserialize, Serialize)]
struct Event {
    id: String,
    #[serde(rename = "type")]
    event_type: String,
    schema_version: u8,
    sequence: i32,
    occurred_at: DateTime<Utc>,
    data: Data,
}

pub(in crate::gateway_demo) async fn publication<'a>(
    conn: &mut PgConnection, catalog: &'a Catalog,
) -> ApiResult<(&'a str, i32)> {
    let declaration = catalog.public_release.as_ref()
        .ok_or_else(|| ApiError::Conflict("this gateway has no reviewed catalog publication".into()))?;
    let snapshot = serde_json::to_value(Snapshot::from_catalog(catalog))
        .map_err(|_| ApiError::Internal("could not encode the reviewed catalog snapshot".into()))?;
    if !matches_head(conn, declaration, &snapshot).await? {
        return Err(ApiError::Conflict("the active catalog must match the latest observed publication".into()));
    }
    Ok((&declaration.channel, declaration.sequence))
}

pub(in crate::gateway_demo) fn add_claim_publication(catalog: &Catalog, registry: &mut serde_json::Value) {
    if let (Some(declaration), Some(entries)) = (&catalog.public_release, registry.as_object_mut()) {
        entries.insert("_catalog-release-channel".into(), serde_json::Value::from(declaration.channel.as_str()));
        entries.insert("_catalog-release-sequence".into(), serde_json::Value::from(declaration.sequence.to_string()));
    }
}

async fn matches_head(
    conn: &mut PgConnection, declaration: &Declaration, snapshot: &serde_json::Value,
) -> sqlx::Result<bool> {
    Ok(gateway_catalog_releases::latest(conn, &declaration.channel).await?
        .is_some_and(|head| head.sequence == declaration.sequence && &head.snapshot == snapshot))
}

pub(in crate::gateway_demo) fn spawn(
    pool: db::PgPool, store: Arc<CatalogStore>, registry: serde_json::Value, readiness: Arc<Readiness>,
) {
    let Some(declaration) = store.reviewed().public_release.clone() else { return };
    let snapshot = serde_json::to_value(Snapshot::from_catalog(store.reviewed())).expect("catalog snapshot serializes");
    readiness.tasks().spawn(async move {
        let mut tick = tokio::time::interval(TICK);
        tick.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
        while readiness.tick_until_shutdown(&mut tick).await {
            for _ in 0..8 {
                if !readiness.accepts_work() { break; }
                let result = tokio::time::timeout(
                    QUERY_TIMEOUT, reconcile(&pool, &store, &registry, &declaration, &snapshot),
                ).await;
                match result {
                    Ok(Ok(true)) => (),
                    Ok(Ok(false)) => break,
                    _ => {
                        tracing::warn!("catalog release webhook reconciliation unavailable");
                        break;
                    }
                }
            }
        }
    });
}

async fn reconcile(
    pool: &db::PgPool, store: &CatalogStore, registry: &serde_json::Value,
    declaration: &Declaration, snapshot: &serde_json::Value,
) -> ApiResult<bool> {
    let mut tx = pool.begin().await?;
    let Some(release) = catalog_delivery::next(&mut tx, &declaration.channel, declaration.sequence, registry).await? else {
        return Ok(false);
    };
    if !matches_head(&mut tx, declaration, snapshot).await? { return Ok(false); }
    if let Some(changes) = &release.changes {
        let account = parse_id(&release.account_id, "account ID")?;
        let project = parse_id(&release.project_id, "project ID")?;
        let scope = RequestScope { account: &account, project: &project, client_ref: None };
        let policies = Policies::load(&mut *tx, scope).await?;
        let catalog = store.current();
        let visible = watch::visible_models(&catalog, &policies, scope);
        let changes: Changes = serde_json::from_value(changes.clone())
            .map_err(|_| ApiError::Internal("invalid catalog release changes".into()))?;
        let mut added_models: Vec<_> = changes.added_models.into_iter()
            .filter(|model| visible.contains(model.as_str())).collect();
        let mut alias_promotions: Vec<_> = changes.alias_promotions.into_iter()
            .filter(|entry| visible.contains(entry.model.as_str()) && live_alias(&catalog, &entry.alias, &entry.model))
            .map(|entry| Alias { alias: entry.alias, model: entry.model }).collect();
        if !added_models.is_empty() || !alias_promotions.is_empty() {
            let omitted_entries = added_models.len().saturating_sub(ENTRY_LIMIT)
                + alias_promotions.len().saturating_sub(ENTRY_LIMIT);
            added_models.truncate(ENTRY_LIMIT);
            alias_promotions.truncate(ENTRY_LIMIT);
            let id = GatewayWebhookDeliveryId::generate().to_string();
            let event = Event { id: id.clone(), event_type: "catalog.release".into(), schema_version: 1,
                sequence: release.sequence, occurred_at: release.observed_at,
                data: Data { channel: declaration.channel.clone(), project_id: release.project_id.clone(),
                    added_models, alias_promotions, omitted_entries } };
            let payload = serde_json::to_string(&event)
                .map_err(|_| ApiError::Internal("could not encode a catalog release notification".into()))?;
            catalog_delivery::enqueue(&mut tx, &release, &declaration.channel, &id, &payload).await?;
        }
    }
    catalog_delivery::advance(&mut tx, &release, &declaration.channel).await?;
    tx.commit().await?;
    Ok(true)
}

fn live_alias(catalog: &Catalog, alias: &str, model: &str) -> bool {
    alias != model && catalog.resolve_model(alias) == model
}

/// Freeze the signed body at enqueue time. Withdraw the delivery if any included entry loses visibility.
pub(in crate::gateway_demo) async fn still_visible(
    pool: &db::PgPool, store: &CatalogStore, claim: &Claim,
) -> ApiResult<bool> {
    let event: Event = serde_json::from_str(&claim.payload)
        .map_err(|_| ApiError::Internal("invalid catalog release notification".into()))?;
    let account = parse_id(&claim.account_id, "account ID")?;
    let project = parse_id(&claim.project_id, "project ID")?;
    let scope = RequestScope { account: &account, project: &project, client_ref: None };
    let mut conn = pool.acquire().await?;
    let (channel, sequence) = publication(&mut conn, store.reviewed()).await?;
    if event.data.channel != channel || event.sequence > sequence {
        return Err(ApiError::Conflict("the queued catalog release is unavailable in this publication".into()));
    }
    let policies = Policies::load(&mut *conn, scope).await?;
    let catalog = store.current();
    let visible = watch::visible_models(&catalog, &policies, scope);
    Ok(event.data.project_id == claim.project_id
        && event.data.added_models.iter().all(|model| visible.contains(model.as_str()))
        && event.data.alias_promotions.iter().all(|entry| visible.contains(entry.model.as_str())
            && live_alias(&catalog, &entry.alias, &entry.model)))
}
