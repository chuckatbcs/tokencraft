use reqwest::header::HeaderMap;
use serde::Deserialize;

use super::{valid_client_ref, verify_signature, VerificationError, WebhookOptions};
use crate::valid_id;

#[derive(Clone, Debug, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct CatalogAliasPromotion {
    pub alias: String,
    pub model: String,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct CatalogReleaseData {
    pub project_id: String,
    pub channel: String,
    pub added_models: Vec<String>,
    pub alias_promotions: Vec<CatalogAliasPromotion>,
    /// Visible entries beyond the per-kind bounds.
    pub omitted_entries: u32,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct VerifiedCatalogWebhook {
    pub id: String,
    pub schema_version: u32,
    #[serde(rename = "type")]
    pub kind: String,
    pub occurred_at: String,
    pub sequence: u32,
    pub data: CatalogReleaseData,
}

/// Verify the original signed bytes of a project catalog release notification.
pub fn verify_catalog_webhook(
    headers: &HeaderMap, body: &[u8], signing_secrets: &[&str], options: WebhookOptions,
) -> Result<VerifiedCatalogWebhook, VerificationError> {
    let id = verify_signature(headers, body, signing_secrets, options)?;
    let event: VerifiedCatalogWebhook = serde_json::from_slice(body).map_err(|_| VerificationError::Payload)?;
    let data = &event.data;
    if event.id != id || event.schema_version != 1 || event.kind != "catalog.release" || event.occurred_at.is_empty()
        || !(1..=i32::MAX as u32).contains(&event.sequence) || body.len() > 16_384
        || !valid_id(&data.project_id, "proj_") || !valid_client_ref(&data.channel)
        || data.added_models.len() > 64 || data.alias_promotions.len() > 64
        || (data.added_models.is_empty() && data.alias_promotions.is_empty())
        || data.added_models.iter().any(|model| !valid_client_ref(model))
        || data.alias_promotions.iter().any(|entry| entry.alias == entry.model
            || !valid_client_ref(&entry.alias) || !valid_client_ref(&entry.model))
    {
        return Err(VerificationError::Payload);
    }
    Ok(event)
}
