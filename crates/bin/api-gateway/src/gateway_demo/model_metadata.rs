use std::{collections::{BTreeMap, BTreeSet}, fmt};

use anyhow::ensure;
use serde::{de::{self, MapAccess, Visitor}, Deserialize, Deserializer, Serialize};
use utoipa::ToSchema;

use super::catalog::{public_model_id, Offer, MAX_OFFERS};

#[derive(Clone, Debug, Deserialize, Serialize, ToSchema)]
#[serde(deny_unknown_fields)]
pub(super) struct ModelMetadata {
    /// Reviewed author identifier for the concrete model.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(super) author: Option<String>,
    /// Reviewed model family identifier.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(super) family: Option<String>,
}

#[derive(Clone, Default, Serialize)]
#[serde(transparent)]
pub(super) struct ModelMetadataMap(BTreeMap<String, ModelMetadata>);

impl ModelMetadataMap {
    pub(super) fn is_empty(&self) -> bool {
        self.0.is_empty()
    }

    pub(super) fn get(&self, concrete_model: &str) -> Option<&ModelMetadata> {
        self.0.get(concrete_model)
    }

    pub(super) fn validate(&self, offers: &[Offer]) -> anyhow::Result<()> {
        let models: BTreeSet<_> = offers.iter().map(|offer| public_model_id(&offer.model)).collect();
        for (model, metadata) in &self.0 {
            ensure!(models.contains(model.as_str()), "model_metadata keys must name concrete catalog models");
            ensure!(metadata.author.is_some() || metadata.family.is_some(),
                "model_metadata entries require an author or model family");
            ensure!(metadata.author.iter().chain(metadata.family.iter()).all(|id| valid_id(id)),
                "model_metadata author and family require lowercase identifiers up to 64 bytes");
        }
        Ok(())
    }
}

impl<'de> Deserialize<'de> for ModelMetadataMap {
    fn deserialize<D: Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        struct Entries;

        impl<'de> Visitor<'de> for Entries {
            type Value = ModelMetadataMap;

            fn expecting(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
                formatter.write_str("model metadata keyed by distinct concrete catalog models")
            }

            fn visit_map<M: MapAccess<'de>>(self, mut map: M) -> Result<Self::Value, M::Error> {
                let mut entries = BTreeMap::new();
                while let Some((model, metadata)) = map.next_entry()? {
                    if entries.insert(model, metadata).is_some() {
                        return Err(de::Error::custom("duplicate model_metadata key"));
                    }
                    if entries.len() > MAX_OFFERS {
                        return Err(de::Error::custom("too many model_metadata entries"));
                    }
                }
                Ok(ModelMetadataMap(entries))
            }
        }

        deserializer.deserialize_map(Entries)
    }
}

pub(super) fn valid_id(value: &str) -> bool {
    !value.is_empty() && value.len() <= 64 && value.split('-').all(|part| {
        !part.is_empty() && part.bytes().all(|byte| byte.is_ascii_lowercase() || byte.is_ascii_digit())
    })
}
