use reqwest::{header::CACHE_CONTROL, Method};
use serde::{Deserialize, Serialize};

use crate::{valid_id, Error, TokenCraftClient};

#[derive(Clone, Debug, Deserialize, Serialize)]
pub struct ChatPresetConfig {
    pub model: String,
    /// Concrete fallback aliases in attempt order after the primary model.
    #[serde(default)]
    pub fallback_models: Vec<String>,
    pub provider: Option<ChatPresetProviderRouting>,
    pub system_message: Option<String>,
    pub temperature: Option<f64>,
    pub top_p: Option<f64>,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
pub struct ChatPresetProviderRouting {
    pub only: Option<Vec<String>>,
    #[serde(default)]
    pub ignore: Vec<String>,
    pub order: Option<Vec<String>>,
    pub sort: Option<ChatPresetProviderSort>,
    pub quantizations: Option<Vec<crate::ChatQuantization>>,
    pub max_price: Option<ChatMaxPrice>,
}

/// Inclusive USD per million tokens, returned as exact decimal strings.
#[derive(Clone, Debug, PartialEq, Eq, Deserialize, serde::Serialize)]
pub struct ChatMaxPrice {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub prompt: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub completion: Option<String>,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Deserialize, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum ChatPresetProviderSort {
    Price,
    Latency,
    Throughput,
    Balanced,
    EffectiveCost,
}

#[derive(Clone, Debug, Deserialize)]
pub struct ChatPreset {
    pub slug: String,
    pub revision: i64,
    pub config: ChatPresetConfig,
    pub created_at: String,
}

#[derive(Clone, Debug, Deserialize)]
pub struct ChatPresetPage {
    pub presets: Vec<ChatPreset>,
    pub next_after: Option<String>,
}

#[derive(Clone, Debug, Deserialize)]
pub struct ChatPresetVersionPage {
    pub versions: Vec<ChatPreset>,
    pub next_before: Option<i64>,
}

impl ChatPreset {
    /// A model reference for replayable requests through the compatible chat routes.
    pub fn pinned_alias(&self) -> Result<String, Error> {
        chat_preset_alias(&self.slug, Some(self.revision))
    }
}

/// Use a specific revision if the request supplies an `Idempotency-Key`.
pub fn chat_preset_alias(slug: &str, revision: Option<i64>) -> Result<String, Error> {
    validate_slug(slug)?;
    validate_revision(revision)?;
    Ok(match revision {
        Some(revision) => format!("@preset/{slug}@{revision}"),
        None => format!("@preset/{slug}"),
    })
}

impl TokenCraftClient {
    pub async fn chat_presets(&self, project_id: &str, after: Option<&str>) -> Result<ChatPresetPage, Error> {
        let path = preset_path(project_id, None)?;
        let mut request = self.request(Method::GET, &path, true)?.header(CACHE_CONTROL, "no-store");
        if let Some(after) = after {
            validate_slug(after)?;
            request = request.query(&[("after", after)]);
        }
        self.send(request, None).await
    }

    pub async fn chat_preset(&self, project_id: &str, slug: &str, revision: Option<i64>) -> Result<ChatPreset, Error> {
        let mut path = preset_path(project_id, Some(slug))?;
        validate_revision(revision)?;
        if let Some(revision) = revision {
            path.push_str(&format!("/versions/{revision}"));
        }
        self.send(self.request(Method::GET, &path, true)?.header(CACHE_CONTROL, "no-store"), None).await
    }

    pub async fn chat_preset_versions(
        &self, project_id: &str, slug: &str, before: Option<i64>,
    ) -> Result<ChatPresetVersionPage, Error> {
        let path = format!("{}/versions", preset_path(project_id, Some(slug))?);
        validate_revision(before)?;
        let mut request = self.request(Method::GET, &path, true)?.header(CACHE_CONTROL, "no-store");
        if let Some(before) = before {
            request = request.query(&[("before", before)]);
        }
        self.send(request, None).await
    }

    /// List presets using a preset-purpose management bearer.
    pub async fn managed_chat_presets(&self, after: Option<&str>) -> Result<ChatPresetPage, Error> {
        let mut request = self.request(Method::GET, "v1/management/presets", true)?.header(CACHE_CONTROL, "no-store");
        if let Some(after) = after {
            validate_slug(after)?;
            request = request.query(&[("after", after)]);
        }
        self.send(request, None).await
    }

    pub async fn managed_chat_preset(&self, slug: &str, revision: Option<i64>) -> Result<ChatPreset, Error> {
        let mut path = managed_preset_path(slug)?;
        validate_revision(revision)?;
        if let Some(revision) = revision { path.push_str(&format!("/versions/{revision}")); }
        self.send(self.request(Method::GET, &path, true)?.header(CACHE_CONTROL, "no-store"), None).await
    }

    pub async fn managed_chat_preset_versions(&self, slug: &str, before: Option<i64>) -> Result<ChatPresetVersionPage, Error> {
        let path = format!("{}/versions", managed_preset_path(slug)?);
        validate_revision(before)?;
        let mut request = self.request(Method::GET, &path, true)?.header(CACHE_CONTROL, "no-store");
        if let Some(before) = before { request = request.query(&[("before", before)]); }
        self.send(request, None).await
    }

    pub async fn create_managed_chat_preset(&self, slug: &str, config: &ChatPresetConfig) -> Result<ChatPreset, Error> {
        validate_slug(slug)?;
        let request = self.request(Method::POST, "v1/management/presets", true)?.header(CACHE_CONTROL, "no-store")
            .json(&serde_json::json!({ "slug": slug, "config": config }));
        self.send(request, None).await
    }

    pub async fn update_managed_chat_preset(&self, slug: &str, expected_revision: i64, config: &ChatPresetConfig) -> Result<ChatPreset, Error> {
        let path = managed_preset_path(slug)?;
        validate_revision(Some(expected_revision))?;
        let request = self.request(Method::PUT, &path, true)?.header(CACHE_CONTROL, "no-store")
            .json(&serde_json::json!({ "expected_revision": expected_revision, "config": config }));
        self.send(request, None).await
    }
}

fn managed_preset_path(slug: &str) -> Result<String, Error> {
    validate_slug(slug)?;
    Ok(format!("v1/management/presets/{slug}"))
}

fn preset_path(project_id: &str, slug: Option<&str>) -> Result<String, Error> {
    if !valid_id(project_id, "proj_") {
        return Err(Error::InvalidInput("supply a valid TokenCraft project ID"));
    }
    let path = format!("v1/projects/{project_id}/presets");
    if let Some(slug) = slug {
        validate_slug(slug)?;
        Ok(format!("{path}/{slug}"))
    } else {
        Ok(path)
    }
}

fn validate_slug(slug: &str) -> Result<(), Error> {
    if slug.len() > 48 || !slug.split('-').all(|part| {
        !part.is_empty() && part.bytes().all(|byte| byte.is_ascii_lowercase() || byte.is_ascii_digit())
    }) {
        return Err(Error::InvalidInput("supply a valid chat preset slug"));
    }
    Ok(())
}

fn validate_revision(revision: Option<i64>) -> Result<(), Error> {
    if revision.is_some_and(|revision| revision <= 0) {
        return Err(Error::InvalidInput("supply a positive chat preset revision"));
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn builds_canonical_preset_aliases() {
        assert_eq!(chat_preset_alias("support-2", Some(1)).unwrap(), "@preset/support-2@1");
        assert!(chat_preset_alias("support/2", None).is_err());
        assert!(chat_preset_alias("support", Some(0)).is_err());
    }

    #[test]
    fn reads_legacy_and_routed_configurations() {
        let legacy: ChatPresetConfig = serde_json::from_value(serde_json::json!({"model": "fixture"})).unwrap();
        assert!(legacy.fallback_models.is_empty() && legacy.provider.is_none());
        let routed: ChatPresetConfig = serde_json::from_value(serde_json::json!({
            "model": "primary", "fallback_models": ["second", "third"],
            "provider": {"only": ["self_hosted"], "sort": "balanced"},
        })).unwrap();
        assert_eq!(routed.fallback_models, ["second", "third"]);
        let provider = routed.provider.unwrap();
        assert_eq!(provider.only.unwrap(), ["self_hosted"]);
        assert!(provider.ignore.is_empty());
        assert_eq!(provider.sort, Some(ChatPresetProviderSort::Balanced));
    }
}
