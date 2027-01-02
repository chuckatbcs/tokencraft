//! Request identity before admission. Tuple order and domain tags are persisted
//! through the digest. Keep changes compatible with already accepted operations.
use super::{
    digest, AdmissionInput, ApiError, ApiResult, GatewayWebhookSubscriptionId, ProviderRuntime,
    QuoteSelection, WorkflowFrame,
};
use crate::gateway_demo::operation_assets::WorkflowAsset;

/// Bind the original input before clipping, routing, or opening the admission transaction.
pub(super) fn payload_fingerprint(
    request: &AdmissionInput,
    providers: Option<&ProviderRuntime>,
    first_frame: Option<&[u8]>,
    workflow_assets: &[WorkflowAsset],
) -> ApiResult<Option<String>> {
    let mut fingerprint = request
        .messages
        .as_ref()
        .map(|messages| {
            let runtime = providers
                .ok_or_else(|| ApiError::BadRequest("chat execution is not enabled".into()))?;
            let bytes = if !request.chat_parameters.is_empty() {
                serde_json::to_vec(&(
                    "chat_parameters_v1",
                    request.stream,
                    messages,
                    request.chat_options,
                    &request.chat_parameters,
                ))
            } else if request.stream {
                serde_json::to_vec(&("openrouter_stream_v1", messages, request.chat_options))
            } else if request.chat_options.is_empty() {
                serde_json::to_vec(messages)
            } else {
                serde_json::to_vec(&(messages, request.chat_options))
            }
            .map_err(|_| ApiError::Internal("could not encode chat intent".into()))?;
            Ok::<_, ApiError>(runtime.payloads.fingerprint(&bytes))
        })
        .transpose()?;
    for (kind, domain, prompt) in [
        ("image", "fal_image_v1", &request.image_prompt),
        ("video", "fal_video_v1", &request.video_prompt),
        ("audio", "fal_audio_v1", &request.audio_prompt),
        ("mesh", "fal_mesh_v1", &request.mesh_prompt),
    ] {
        if let Some(prompt) = prompt {
            let runtime = providers
                .ok_or_else(|| ApiError::BadRequest(format!("{kind} execution is not enabled")))?;
            let encoded = serde_json::to_vec(&(domain, prompt))
                .map_err(|_| ApiError::Internal(format!("could not encode {kind} intent")))?;
            fingerprint = Some(runtime.payloads.fingerprint(&encoded));
        }
    }
    if let Some(inference) = &request.inference {
        let runtime = providers
            .ok_or_else(|| ApiError::BadRequest("connector inference is not enabled".into()))?;
        let bytes = inference
            .intent()
            .map_err(|_| ApiError::Internal("could not encode inference intent".into()))?;
        fingerprint = Some(runtime.payloads.fingerprint(&bytes));
    }
    if let Some(frame) = first_frame {
        let runtime = providers
            .ok_or_else(|| ApiError::BadRequest("workflow frames require a connector".into()))?;
        let identity = serde_json::to_vec(&(fingerprint.as_deref(), WorkflowFrame::png(frame)))
            .map_err(|_| ApiError::Internal("could not encode workflow frame intent".into()))?;
        fingerprint = Some(runtime.payloads.fingerprint(&identity));
    }
    if !workflow_assets.is_empty() {
        let runtime = providers
            .ok_or_else(|| ApiError::BadRequest("workflow inputs require a connector".into()))?;
        let asset_identities: Vec<_> = workflow_assets
            .iter()
            .map(|asset| (asset.role, &asset.sha256))
            .collect();
        let encoded = serde_json::to_vec(&("workflow-media-v1", &fingerprint, asset_identities))
            .map_err(|_| ApiError::Internal("could not encode workflow media intent".into()))?;
        fingerprint = Some(runtime.payloads.fingerprint(&encoded));
    }
    if let QuoteSelection::ImageEdit { source, .. } = &request.selection {
        if source.png.is_none() || request.image_prompt.is_none() {
            return Err(ApiError::BadRequest(
                "image edit admission requires a prompt and source PNG".into(),
            ));
        }
        fingerprint = Some(digest(format!(
            "image-edit-v1/{}/{}",
            fingerprint.as_deref().unwrap_or_default(),
            source.sha256
        )));
    }
    Ok(fingerprint)
}

pub(super) fn quote_digest(
    request: &AdmissionInput,
    providers: Option<&ProviderRuntime>,
    client: Option<&str>,
    subscription: &Option<GatewayWebhookSubscriptionId>,
    fingerprint: Option<String>,
    workflow_decision: bool,
) -> ApiResult<String> {
    let pinned_offer = request.pinned_offer_id.as_deref();
    let intent = digest(
        match &request.selection {
            QuoteSelection::WorkflowPinned | QuoteSelection::WorkflowFrame => {
                // First-frame admissions used the pinned marker before selecting eligible routes at admission.
                serde_json::to_vec(&("workflow_pinned", &request.input, &fingerprint))
            }
            QuoteSelection::Declared(quote_id)
            | QuoteSelection::DeclaredMedia(quote_id)
            | QuoteSelection::ImageEdit {
                quote_id: Some(quote_id),
                ..
            } => match (subscription, &fingerprint) {
                (_, Some(fingerprint)) => serde_json::to_vec(&(
                    quote_id,
                    &request.input,
                    &client,
                    subscription,
                    fingerprint,
                )),
                (Some(id), None) => serde_json::to_vec(&(quote_id, &request.input, &client, id)),
                (None, None) => serde_json::to_vec(&(quote_id, &request.input, &client)),
            },
            QuoteSelection::Consumer { quote_id, funding } => serde_json::to_vec(&(
                "consumer_funding_v1",
                quote_id,
                funding,
                &request.input,
                &client,
                &fingerprint,
            )),
            QuoteSelection::ImageEdit { quote_id: None, .. } => {
                return Err(ApiError::BadRequest(
                    "image edit admission requires a quote".into(),
                ));
            }
            QuoteSelection::Chat => serde_json::to_vec(&(
                "chat_completions_v1",
                &request.input,
                &client,
                subscription,
                &fingerprint,
            )),
            QuoteSelection::Decision(spec) if workflow_decision => serde_json::to_vec(&(
                "workflow_decision_v1",
                &request.input,
                &client,
                pinned_offer,
                spec,
                &fingerprint,
            )),
            QuoteSelection::Decision(spec) => {
                serde_json::to_vec(&("decision_v1", &request.input, &client, spec, &fingerprint))
            }
            QuoteSelection::Extraction(extraction) => serde_json::to_vec(&(
                if extraction.source_evidence {
                    "extraction_evidence_v1"
                } else {
                    "extraction_v1"
                },
                &request.input,
                &client,
                &extraction.fields,
                &fingerprint,
            )),
            QuoteSelection::Classification(classifier) => serde_json::to_vec(&(
                "classification_v1",
                classifier.provenance(),
                &request.input,
                &client,
                &fingerprint,
            )),
            QuoteSelection::Synthesis(synthesis) => {
                let runtime = providers.ok_or_else(|| {
                    ApiError::ServiceUnavailable("chat execution is unavailable".into())
                })?;
                serde_json::to_vec(&("chat-synthesis-v1", synthesis.intent(runtime)?, &client))
            }
            QuoteSelection::ConfiguredChat {
                provider,
                preset,
                model_fallbacks,
                ..
            } if model_fallbacks.is_empty() => serde_json::to_vec(&(
                "configured_chat_v1",
                &request.input,
                provider,
                preset,
                &client,
                subscription,
                &fingerprint,
            )),
            QuoteSelection::ConfiguredChat {
                provider,
                preset,
                model_fallbacks,
                ..
            } => serde_json::to_vec(&(
                "chat_model_fallback_v1",
                &request.input,
                model_fallbacks,
                provider,
                preset,
                &client,
                subscription,
                &fingerprint,
            )),
            QuoteSelection::Advised(selection) => serde_json::to_vec(&(
                "advisor_media_v1",
                selection.source,
                &request.input,
                &client,
                subscription,
                &fingerprint,
            )),
            QuoteSelection::Automatic => serde_json::to_vec(&(
                "automatic_media_v1",
                &request.input,
                &client,
                subscription,
                &fingerprint,
            )),
        }
        .map_err(|_| ApiError::Internal("could not encode request intent".into()))?,
    );
    Ok(intent)
}
