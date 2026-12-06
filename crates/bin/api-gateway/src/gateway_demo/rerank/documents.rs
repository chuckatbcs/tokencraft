use base64::{Engine as _, engine::general_purpose::STANDARD};
use db_queries::gateway_requests::RequestScope;
use serde::{Deserialize, Serialize};
use utoipa::ToSchema;

use super::super::{
    capabilities::{AssetReference, AssetSource, Feature, InputConstraint, InputKind, OperationInput, OperationKind, OutputFormat},
    catalog::Offer,
    operation_assets,
    providers::ProviderRuntime,
};
use crate::error::{ApiError, ApiResult};

const MAX_IMAGE_DOCUMENTS: usize = 8;
const MAX_IMAGE_BYTES: u32 = 2 * 1024 * 1024;
const MAX_TOTAL_BYTES: u32 = 4 * 1024 * 1024;

#[derive(Clone, Deserialize, Serialize, ToSchema)]
#[serde(tag = "type", rename_all = "snake_case", deny_unknown_fields)]
#[schema(as = RerankImageSource)]
pub(crate) enum ImageSource {
    /// Reference an active private image upload in the exact project and client scope.
    Upload { id: String },
}

impl ImageSource {
    fn id(&self) -> &str {
        match self { Self::Upload { id } => id }
    }
}

#[derive(Clone, Deserialize, Serialize, ToSchema)]
#[serde(deny_unknown_fields)]
#[schema(as = RerankImageDocument)]
pub(crate) struct ImageDocument {
    pub(super) image: ImageSource,
    /// Optional text to rank as part of the same document.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(super) text: Option<String>,
}

/// The original text representation also preserves old native admission fingerprints.
#[derive(Clone, Deserialize, Serialize, ToSchema)]
#[serde(untagged)]
#[schema(as = NativeRerankDocument)]
pub(crate) enum Document {
    Text(String),
    Image(ImageDocument),
}

impl Document {
    pub(in crate::gateway_demo) fn text(&self) -> Option<&str> {
        match self { Self::Text(text) => Some(text), Self::Image(image) => image.text.as_deref() }
    }

    pub(in crate::gateway_demo) fn is_image(&self) -> bool {
        matches!(self, Self::Image(_))
    }

    pub(in crate::gateway_demo) fn asset(&self) -> Option<AssetReference> {
        let Self::Image(image) = self else { return None };
        Some(AssetReference {
            kind: InputKind::ReferenceImage,
            source: AssetSource::Upload { id: image.image.id().to_owned() },
        })
    }
}

#[derive(Deserialize, Serialize)]
#[serde(untagged)]
pub(in crate::gateway_demo) enum QueueDocument {
    Text(String),
    Image(QueueImageDocument),
}

#[derive(Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub(in crate::gateway_demo) struct QueueImageDocument {
    image: QueueImage,
    #[serde(skip_serializing_if = "Option::is_none")]
    text: Option<String>,
}

#[derive(Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
struct QueueImage {
    media_type: String,
    data_base64: String,
}

pub(in crate::gateway_demo) fn supported_limits(limits: &InputConstraint) -> bool {
    limits.min_count == 0 && (1..=MAX_IMAGE_DOCUMENTS as u8).contains(&limits.max_count)
        && limits.max_bytes <= MAX_IMAGE_BYTES
        && limits.media_types.iter().all(|mime| supported_mime(mime))
}

pub(in crate::gateway_demo) fn declares(offer: &Offer) -> bool {
    offer.capabilities.iter().any(|capability| capability.kind == OperationKind::Rerank
        && capability.features.contains(&Feature::RerankImages))
}

pub(in crate::gateway_demo) fn add_assets(operation: &mut OperationInput, documents: &[Document]) -> ApiResult<()> {
    operation.assets.extend(documents.iter().filter_map(Document::asset));
    if operation.assets.len() > MAX_IMAGE_DOCUMENTS {
        return Err(ApiError::BadRequest("reranking supports at most eight image documents".into()));
    }
    if !operation.assets.is_empty() {
        operation.features.insert(Feature::RerankImages);
    }
    Ok(())
}

pub(in crate::gateway_demo) fn check_inputs(operation: &OperationInput) -> ApiResult<()> {
    if operation.kind != OperationKind::Rerank || operation.verified_inputs.is_empty() {
        return Ok(());
    }
    if operation.verified_inputs.len() > MAX_IMAGE_DOCUMENTS || operation.verified_inputs.iter().any(|input| {
        input.kind != InputKind::ReferenceImage || !supported_mime(&input.media_type) || input.dimensions.is_none()
            || !(1..=MAX_IMAGE_BYTES).contains(&input.byte_length)
    }) || operation.verified_inputs.iter().map(|input| input.byte_length).sum::<u32>() > MAX_TOTAL_BYTES {
        return Err(ApiError::BadRequest("rerank images must be verified PNG or JPEG, within 2 MiB each and 4 MiB in total".into()));
    }
    Ok(())
}

fn supported_mime(mime: &str) -> bool {
    matches!(mime, "image/png" | "image/jpeg")
}

pub(in crate::gateway_demo) struct DispatchImages {
    pub(in crate::gateway_demo) ids: Vec<String>,
    operation: OperationInput,
}

impl DispatchImages {
    pub(in crate::gateway_demo) fn supports(&self, offer: &Offer) -> bool {
        offer.capability(OperationKind::Rerank).is_some_and(|capability|
            capability.supports(&self.operation, &self.operation.output))
    }
}

/// Resolve verified image bytes only at provider send, with the original receipt's scope.
pub(in crate::gateway_demo) async fn prepare(
    pool: &db::PgPool,
    scope: RequestScope<'_>,
    runtime: &ProviderRuntime,
    documents: Vec<Document>,
) -> ApiResult<(Vec<QueueDocument>, DispatchImages)> {
    let mut operation = OperationInput::new(OperationKind::Rerank);
    operation.output.format = Some(OutputFormat::Json);
    add_assets(&mut operation, &documents)?;
    if operation.assets.is_empty() {
        return Err(ApiError::BadRequest("multimodal reranking requires an image document".into()));
    }
    let ids = operation_assets::upload_ids(Some(&operation));
    let mut prepared = Vec::with_capacity(documents.len());
    for document in documents {
        let document = match document {
            Document::Text(text) => QueueDocument::Text(text),
            Document::Image(image) => {
                let (bytes, metadata, _) = operation_assets::read_verified_upload(
                    pool, scope, Some(runtime), image.image.id(), InputKind::ReferenceImage,
                ).await?;
                let media_type = metadata.media_type.clone();
                operation.verified_inputs.push(metadata);
                check_inputs(&operation)?;
                QueueDocument::Image(QueueImageDocument {
                    image: QueueImage {
                        media_type,
                        data_base64: STANDARD.encode(bytes),
                    },
                    text: image.text,
                })
            }
        };
        prepared.push(document);
    }
    Ok((prepared, DispatchImages { ids, operation }))
}
