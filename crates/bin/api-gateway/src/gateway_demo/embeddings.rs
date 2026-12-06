use axum::{Json, extract::rejection::JsonRejection, response::Response};
use base64::{Engine, engine::general_purpose::STANDARD};
use serde::{Deserialize, Serialize};
use utoipa::ToSchema;

use crate::error::ApiError;

use super::{
    compatible_inference::{ChatError, ChatErrorResponse, Context, ProviderSelection, Request, json_body},
    plugin_inference::{EmbeddingUsage, PluginInput, StructuredResult},
};

#[derive(Deserialize, ToSchema)]
#[serde(deny_unknown_fields)]
pub(super) struct CreateEmbedding {
    /// A project-visible model with a configured embeddings offer.
    model: String,
    input: EmbeddingInput,
    /// Requested vector dimension. Omission uses the upstream's dimensions.
    #[schema(minimum = 1, maximum = 4096)]
    dimensions: Option<u16>,
    #[serde(default)]
    encoding_format: Encoding,
    provider: Option<ProviderSelection>,
}

#[derive(Deserialize, ToSchema)]
#[serde(untagged)]
enum EmbeddingInput {
    Text(String),
    /// An ordered batch of one to 64 text inputs.
    Texts(Vec<String>),
}

#[derive(Default, Deserialize, ToSchema)]
#[serde(rename_all = "snake_case")]
enum Encoding {
    #[default]
    Float,
    Base64,
}

#[derive(Serialize, ToSchema)]
struct EmbeddingList {
    object: &'static str,
    model: String,
    data: Vec<Embedding>,
    #[serde(skip_serializing_if = "Option::is_none")]
    usage: Option<EmbeddingUsage>,
}

#[derive(Serialize, ToSchema)]
struct Embedding {
    object: &'static str,
    index: usize,
    embedding: Vector,
}

#[derive(Serialize, ToSchema)]
#[serde(untagged)]
enum Vector {
    Float(Vec<f32>),
    /// Standard base64 applied to contiguous little-endian float32 values.
    Base64(String),
}

#[utoipa::path(
    post, path = "/v1/embeddings", operation_id = "createEmbeddings", tag = "inference",
    summary = "Embed text using an eligible project model",
    description = "Submits through durable connector inference. A project key needs requests:submit and requests:read. Replay the same inputs and idempotency key to continue waiting without a second provider job.",
    request_body = CreateEmbedding,
    security(("project_api_key" = []), ("api_key" = [])),
    params(
        ("Idempotency-Key" = Option<String>, Header, description = "Stable key for this inference intent. Supply it to recover the compatible result by replay."),
        ("X-TokenCraft-Client-Ref" = Option<String>, Header, description = "Authorized client reference."),
        ("X-TokenCraft-App-Ref" = Option<String>, Header, description = "Opaque application reference for usage and history."),
        ("X-TokenCraft-Max-Cost-Nanos" = Option<i64>, Header, description = "Estimated price cap in nano-USD."),
        ("X-TokenCraft-Provider" = Option<String>, Header, description = "Require one eligible TokenCraft provider."),
        ("X-TokenCraft-Preferred-Providers" = Option<String>, Header, description = "Comma-separated provider order or cheapest."),
        ("X-TokenCraft-Webhook-Subscription-Id" = Option<String>, Header, description = "Authorized terminal delivery subscription."),
    ),
    responses(
        (status = 200, description = "Embedding vectors in input order with optional provider-reported token usage.", body = EmbeddingList,
            headers(("Location" = String, description = "Native request status URL."), ("TokenCraft-Request-Id" = String, description = "Durable request identifier."))),
        (status = 410, description = "The durable result has expired or was removed.", body = ChatErrorResponse),
        (status = 502, description = "The connector failed or its outcome is unconfirmed.", body = ChatErrorResponse),
        (status = 504, description = "Inference is still in progress. Use Location to inspect status and replay the same intent and key.", body = ChatErrorResponse,
            headers(("Location" = String, description = "Native request status URL."), ("TokenCraft-Request-Id" = String, description = "Durable request identifier."))),
        (status = "default", description = "Compatible inference error.", body = ChatErrorResponse),
    ),
)]
pub(super) async fn create(
    context: Context, body: Result<Json<CreateEmbedding>, JsonRejection>,
) -> Result<Response, ChatError> {
    let CreateEmbedding { model, input, dimensions, encoding_format, provider } = json_body(body)?;
    let input = match input {
        EmbeddingInput::Text(text) => vec![text],
        EmbeddingInput::Texts(texts) => texts,
    };
    let request = Request { model, provider, input: PluginInput::Embeddings { input, dimensions } };
    context.execute(request, |_, model, result| {
        let StructuredResult::Embeddings { embeddings, usage } = result else {
            return Err(ApiError::Internal("stored embeddings have an unexpected result type".into()).into());
        };
        let data = embeddings.into_iter().enumerate().map(|(index, embedding)| {
            let embedding = match encoding_format {
                Encoding::Float => Vector::Float(embedding),
                Encoding::Base64 => Vector::Base64(STANDARD.encode(
                    embedding.into_iter().flat_map(f32::to_le_bytes).collect::<Vec<_>>(),
                )),
            };
            Embedding { object: "embedding", index, embedding }
        }).collect();
        Ok(EmbeddingList { object: "list", model, data, usage })
    }).await
}
