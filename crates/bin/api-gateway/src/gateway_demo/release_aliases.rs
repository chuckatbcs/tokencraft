use std::{collections::{BTreeMap, BTreeSet}, fmt};

use anyhow::ensure;
use serde::{de::{self, MapAccess, Visitor}, Deserialize, Deserializer, Serialize};

use super::catalog::{alternate_model_id, public_model_id, reserved_model_id, valid_identifier, Offer, MAX_OFFERS};

#[derive(Clone, Default, Serialize)]
#[serde(transparent)]
pub(super) struct ModelAliases(BTreeMap<String, String>);

impl ModelAliases {
    pub(super) fn is_empty(&self) -> bool {
        self.0.is_empty()
    }

    pub(super) fn target(&self, alias: &str) -> Option<&str> {
        self.0.get(alias).map(String::as_str)
    }

    pub(super) fn for_model<'a>(&'a self, model: &'a str) -> impl Iterator<Item = &'a str> {
        self.0.iter().filter_map(move |(alias, target)| (target == model).then_some(alias.as_str()))
    }

    pub(super) fn normalize(&mut self, offers: &[Offer]) -> anyhow::Result<()> {
        ensure!(self.0.len() <= MAX_OFFERS, "model_aliases accepts up to {MAX_OFFERS} names");
        let models: BTreeSet<_> = offers.iter().map(|offer| public_model_id(&offer.model)).collect();
        for (alias, target) in &mut self.0 {
            ensure!(valid_identifier(alias) && !reserved_model_id(alias)
                && alternate_model_id(alias).is_none() && !models.contains(alias.as_str()),
                "model_aliases key {alias} must be a distinct, non-reserved model name");
            let concrete = public_model_id(target);
            ensure!(models.contains(concrete), "model_aliases target for {alias} must name a concrete catalog model");
            if concrete != target {
                *target = concrete.to_owned();
            }
        }
        Ok(())
    }
}

impl<'de> Deserialize<'de> for ModelAliases {
    fn deserialize<D: Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        struct AliasMap;

        impl<'de> Visitor<'de> for AliasMap {
            type Value = ModelAliases;

            fn expecting(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
                formatter.write_str("release aliases keyed by distinct model names")
            }

            fn visit_map<M: MapAccess<'de>>(self, mut map: M) -> Result<Self::Value, M::Error> {
                let mut aliases = BTreeMap::new();
                while let Some((alias, model)) = map.next_entry()? {
                    if aliases.insert(alias, model).is_some() {
                        return Err(de::Error::custom("duplicate release alias"));
                    }
                }
                Ok(ModelAliases(aliases))
            }
        }

        deserializer.deserialize_map(AliasMap)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::gateway_demo::catalog::Catalog;
    use serde_json::{json, Value};

    fn catalog(alias_names: Value) -> anyhow::Result<Catalog> {
        Catalog::parse(&serde_json::to_vec(&json!({
            "version": 1,
            "offers": [{"id":"stable", "model":"release-v1", "provider":"fixture",
                "adapter":"mock", "mock_latency_ms":100,
                "pricing":{"kind":"text","usd_nanos_per_1000_input_tokens":0,"usd_nanos_per_1000_output_tokens":0}}],
            "model_aliases": alias_names,
        }))?)
    }

    #[test]
    fn release_aliases_require_distinct_names_and_concrete_targets() {
        let available = catalog(json!({"release-latest":"release-v1"})).unwrap();
        assert_eq!(available.resolve_model("release-latest"), "release-v1");
        assert_eq!(available.resolve_model("release-v1"), "release-v1");
        for invalid in [json!({"release-v1":"release-v1"}), json!({"auto":"release-v1"}),
                        json!({"latest":"unknown"}), json!({"latest":"rolling","rolling":"release-v1"})] {
            assert!(catalog(invalid).is_err());
        }
        assert!(serde_json::from_str::<ModelAliases>(r#"{"latest":"release-v1","latest":"release-v2"}"#).is_err());
    }
}
