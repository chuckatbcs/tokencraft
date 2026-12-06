use db_queries::gateway_requests::{ClaimedProviderRun, RequestScope};
use serde::{Deserialize, Serialize};

use crate::error::{ApiError, ApiResult};

use super::super::{
    capabilities::{Feature, OperationKind},
    catalog::{public_model_id, Catalog},
    chat_input::ChatInput,
    providers::ProviderRuntime,
};

#[derive(Deserialize, Serialize)]
#[serde(transparent)]
pub(in crate::gateway_demo) struct Namespace(String);

pub(in crate::gateway_demo) struct Group {
    pub intent: String,
    pub namespace: Namespace,
}

impl Group {
    pub(in crate::gateway_demo) fn new(
        runtime: &ProviderRuntime,
        scope: RequestScope<'_>,
        app: Option<&str>,
        credential: &str,
        group: &str,
    ) -> ApiResult<Self> {
        let fields = serde_json::to_vec(&(
            "chat-prompt-cache-intent-v1", scope.account, scope.project, scope.client_ref, app, group,
        )).map_err(|_| ApiError::Internal("could not encode prompt cache intent".into()))?;
        let intent = runtime.payloads.fingerprint(&fields);
        let fields = serde_json::to_vec(&("chat-prompt-cache-credential-v1", &intent, credential))
            .map_err(|_| ApiError::Internal("could not encode prompt cache scope".into()))?;
        let namespace = Namespace(runtime.payloads.fingerprint(&fields));
        Ok(Self { intent, namespace })
    }
}

/// The scoped seed belongs only to the encrypted dispatch envelope. Content
/// history stores the ordinary ChatInput for this request.
#[derive(Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub(in crate::gateway_demo) struct Dispatch<T, N> {
    pub chat: T,
    pub prompt_cache_namespace: N,
}

pub(in crate::gateway_demo) fn decode_dispatch(bytes: &[u8]) -> Option<(ChatInput, Namespace)> {
    let Dispatch { chat, prompt_cache_namespace: namespace } =
        serde_json::from_slice::<Dispatch<ChatInput, Namespace>>(bytes).ok()?;
    (namespace.0.len() == 64 && namespace.0.bytes().all(|byte| byte.is_ascii_hexdigit()))
        .then_some((chat, namespace))
}

/// Exclusive to the current authorized offer, upstream model, and binding.
pub(in crate::gateway_demo) fn upstream_key(
    catalog: &Catalog,
    runtime: &ProviderRuntime,
    run: &ClaimedProviderRun,
    namespace: &Namespace,
) -> Option<String> {
    let offer = catalog.offers.iter().find(|offer| offer.id == run.offer_id
        && offer.provider.as_str() == run.provider
        && public_model_id(&offer.model) == public_model_id(&run.model)
        && offer.upstream_model.as_deref() == Some(run.upstream_model.as_str()))?;
    if !offer.capability(OperationKind::Chat).is_some_and(|capability| capability.features.contains(&Feature::PromptCacheKey))
        || runtime.chat_offer(offer).map(|(_, digest)| digest) != Some(run.binding_digest.as_str())
    {
        return None;
    }
    let fields = serde_json::to_vec(&(
        "chat-prompt-cache-upstream-v1", namespace, public_model_id(&offer.model),
        &run.binding_digest, &run.upstream_model, run.credential_version,
    )).ok()?;
    Some(runtime.payloads.fingerprint(&fields))
}
