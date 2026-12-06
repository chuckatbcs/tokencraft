use db_queries::gateway_requests::ClaimedProviderRun;
use serde::{Deserialize, Serialize};
use utoipa::ToSchema;

use super::{
    super::{catalog::{Catalog, Offer}, chat_input::ChatInput, providers::ProviderRuntime},
    max_price::{self, MaxPrice},
    prompt_cache_key::Namespace,
};

#[derive(Clone, Copy, Debug, PartialEq, Eq, PartialOrd, Ord, Deserialize, Serialize, ToSchema)]
#[serde(rename_all = "lowercase")]
#[schema(as = ChatQuantization)]
pub enum Quantization {
    Int4,
    Int8,
    Fp4,
    Mxfp4,
    Nvfp4,
    Fp6,
    Fp8,
    Mxfp8,
    Fp16,
    Bf16,
    Fp32,
}

pub(super) const MAX_LEVELS: usize = 11;

/// A family accepts either its declared base level or one of its known subformats.
pub(in crate::gateway_demo) fn allows(levels: &[Quantization], declared: Option<Quantization>) -> bool {
    use Quantization::*;
    let Some(declared) = declared else { return false };
    levels.contains(&declared)
        || matches!(declared, Mxfp4 | Nvfp4) && levels.contains(&Fp4)
        || declared == Mxfp8 && levels.contains(&Fp8)
}

/// Preserve the precision-only envelope on the wire. Workers that predate unit
/// prices reject its additional field or the rate-only envelope before sending.
#[derive(Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub(in crate::gateway_demo) struct Dispatch<Chat, Levels, Key> {
    pub chat: Chat,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub requested_quantizations: Option<Levels>,
    #[serde(default, deserialize_with = "max_price::present", skip_serializing_if = "Option::is_none")]
    pub max_price: Option<MaxPrice>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub prompt_cache_namespace: Option<Key>,
}

pub(in crate::gateway_demo) fn decode_dispatch(
    bytes: &[u8],
) -> Option<Dispatch<ChatInput, Vec<Quantization>, Namespace>> {
    let dispatch: Dispatch<_, Vec<Quantization>, _> = serde_json::from_slice(bytes).ok()?;
    ((dispatch.requested_quantizations.is_some() || dispatch.max_price.is_some())
        && dispatch.requested_quantizations.as_ref().is_none_or(|levels| !levels.is_empty()
            && levels.len() <= MAX_LEVELS
            && levels.windows(2).all(|pair| pair[0] < pair[1])))
        .then_some(dispatch)
}

pub(in crate::gateway_demo) fn dispatch_offer<'a>(
    catalog: &'a Catalog,
    runtime: &ProviderRuntime,
    run: &ClaimedProviderRun,
) -> Option<&'a Offer> {
    catalog.offers.iter().find(|offer| {
        offer.id == run.offer_id
            && offer.provider.as_str() == run.provider
            && offer.adapter.as_str() == run.adapter
            && offer.upstream_model.as_deref() == Some(run.upstream_model.as_str())
            && runtime.chat_offer(offer).is_some_and(|(_, digest)| digest == run.binding_digest)
            && offer.local_binding.as_deref().is_some_and(|name| runtime.compute_stack(name).is_none())
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn specific_levels_match_exactly_and_precision_families_include_their_subformats() {
        use Quantization::*;
        assert!(allows(&[Fp4], Some(Mxfp4)));
        assert!(allows(&[Fp4], Some(Nvfp4)));
        assert!(allows(&[Fp8], Some(Mxfp8)));
        assert!(!allows(&[Mxfp8], Some(Fp8)));
        assert!(!allows(&[Fp8, Int4], Some(Int8)));
        assert!(!allows(&[Bf16], Some(Fp16)));
        assert!(!allows(&[Fp32], None));
    }

    #[test]
    fn constrained_dispatch_is_incompatible_with_legacy_chat_decoders() {
        let bytes = br#"{"chat":{"messages":[],"max_tokens":1},"requested_quantizations":["fp8"]}"#;
        assert!(decode_dispatch(bytes).is_some());
        assert!(serde_json::from_slice::<ChatInput>(bytes).is_err());
        assert!(super::super::prompt_cache_key::decode_dispatch(bytes).is_none());
        assert!(decode_dispatch(br#"{"chat":{"messages":[],"max_tokens":1},"requested_quantizations":[]}"#).is_none());
    }

    #[test]
    fn capped_dispatch_is_incompatible_with_workers_that_only_know_precision() {
        #[derive(Deserialize)]
        #[serde(deny_unknown_fields)]
        struct PriorDispatch {
            #[serde(rename = "chat")]
            _chat: ChatInput,
            #[serde(rename = "requested_quantizations")]
            _quantizations: Vec<Quantization>,
            #[serde(rename = "prompt_cache_namespace")]
            _namespace: Option<Namespace>,
        }
        for bytes in [
            br#"{"chat":{"messages":[],"max_tokens":1},"max_price":{"prompt":"0"}}"#.as_slice(),
            br#"{"chat":{"messages":[],"max_tokens":1},"requested_quantizations":["fp8"],"max_price":{"completion":"0.000001"}}"#,
        ] {
            assert!(decode_dispatch(bytes).is_some());
            assert!(serde_json::from_slice::<PriorDispatch>(bytes).is_err());
            assert!(serde_json::from_slice::<ChatInput>(bytes).is_err());
            assert!(super::super::prompt_cache_key::decode_dispatch(bytes).is_none());
        }
    }
}
