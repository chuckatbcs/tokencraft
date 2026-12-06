pub(super) mod documents;

use axum::{extract::rejection::JsonRejection, http::StatusCode, response::Response, Json};
use serde::{Deserialize, Serialize};
use utoipa::ToSchema;

use super::{
    compatible_inference::{json_body, ChatError, ChatErrorResponse, Context, ProviderSelection, Request},
    plugin_inference::{PluginInput, StructuredResult},
    quote::Workload,
};
use documents::{Document as NativeDocument, ImageDocument};

#[derive(Deserialize, ToSchema)]
#[serde(deny_unknown_fields)]
pub(super) struct RerankRequest {
    /// TokenCraft rerank model or configured release alias.
    model: String,
    query: String,
    #[schema(min_items = 1, max_items = 64)]
    documents: Vec<Document>,
    /// Number of ranked documents. Defaults to all supplied documents.
    #[schema(minimum = 1, maximum = 64)]
    top_n: Option<u16>,
    provider: Option<ProviderSelection>,
}

#[derive(Deserialize, ToSchema)]
#[serde(untagged)]
#[schema(as = RerankDocument)]
enum Document {
    Text(String),
    Structured(TextDocument),
    Image(ImageDocument),
}

impl From<Document> for NativeDocument {
    fn from(document: Document) -> Self {
        match document {
            Document::Text(text) | Document::Structured(TextDocument { text }) => Self::Text(text),
            Document::Image(image) => Self::Image(image),
        }
    }
}

#[derive(Deserialize, Serialize, ToSchema)]
#[serde(deny_unknown_fields)]
#[schema(as = RerankTextDocument)]
struct TextDocument {
    text: String,
}

#[derive(Serialize, ToSchema)]
#[serde(untagged)]
#[schema(as = RerankRankedDocumentSource)]
enum RankedDocumentSource {
    Text(TextDocument),
    Image(ImageDocument),
}

#[derive(Serialize, ToSchema)]
#[schema(as = RerankResponse)]
struct RankedDocuments {
    id: String,
    model: String,
    results: Vec<RankedDocument>,
}

#[derive(Serialize, ToSchema)]
#[schema(as = RerankResult)]
struct RankedDocument {
    /// Zero-based position in the submitted documents.
    index: u16,
    #[schema(minimum = 0.0, maximum = 1.0)]
    relevance_score: f64,
    document: RankedDocumentSource,
}

#[utoipa::path(
    post, path = "/v1/rerank", operation_id = "createRerank", tag = "inference",
    summary = "Rerank documents against a query",
    description = "Submits through durable connector inference. An image document needs an active scoped PNG or JPEG upload and a reviewed multimodal offer. A project key needs requests:submit and requests:read. Replay the same inputs and idempotency key to continue waiting without a second provider job.",
    security(("api_key" = []), ("project_api_key" = [])),
    params(
        ("Idempotency-Key" = Option<String>, Header, description = "Stable key for recovering the same inference receipt."),
        ("X-TokenCraft-Client-Ref" = Option<String>, Header, description = "Authorized client attribution."),
        ("X-TokenCraft-App-Ref" = Option<String>, Header, description = "Application attribution for history and usage."),
        ("X-TokenCraft-Max-Cost-Nanos" = Option<i64>, Header, description = "Maximum estimated cost in nano-USD."),
        ("X-TokenCraft-Provider" = Option<String>, Header, description = "Require one eligible TokenCraft provider."),
        ("X-TokenCraft-Preferred-Providers" = Option<String>, Header, description = "Comma-separated provider order or cheapest."),
        ("X-TokenCraft-Webhook-Subscription-Id" = Option<String>, Header, description = "Authorized terminal delivery subscription."),
    ),
    request_body = RerankRequest,
    responses(
        (status = 200, description = "Documents in descending relevance order, indexed by their original positions.", body = RankedDocuments,
            headers(("Location" = String, description = "Native request receipt URL."),
                    ("TokenCraft-Request-Id" = String, description = "Canonical request receipt ID."))),
        (status = 410, description = "The result expired or was removed from the existing receipt.", body = ChatErrorResponse,
            headers(("Location" = String, description = "Native request receipt URL."))),
        (status = 502, description = "The provider outcome failed, is unconfirmed, or cannot be represented as a compatible ranking.", body = ChatErrorResponse,
            headers(("Location" = String, description = "Native request receipt URL."))),
        (status = 504, description = "The durable request is still pending. Follow Location or replay the same key.", body = ChatErrorResponse,
            headers(("Location" = String, description = "Native request receipt URL."),
                    ("TokenCraft-Request-Id" = String, description = "Canonical request receipt ID."))),
        (status = "default", description = "Request error.", body = ChatErrorResponse),
    ),
)]
pub(super) async fn create(context: Context, body: Result<Json<RerankRequest>, JsonRejection>) -> Result<Response, ChatError> {
    let RerankRequest { model, query, documents, top_n, provider } = json_body(body)?;
    let documents: Vec<NativeDocument> = documents.into_iter().map(Into::into).collect();
    if !(1..=64).contains(&documents.len()) {
        return Err(ChatError::parameter("invalid_value", "Supply 1 to 64 text or scoped image documents.", "documents"));
    }
    let top_n = top_n.unwrap_or(documents.len() as u16);
    let input = PluginInput::Rerank { query, documents: documents.clone(), top_n: Some(top_n) };
    let terms = input.terms().map_err(ChatError::from)?;
    context.execute(Request { model, input, provider }, move |id, model, result| {
        project(id, model, result, &terms.workload, &documents)
    }).await
}

fn project(
    id: &str,
    model: String,
    mut result: StructuredResult,
    workload: &Workload,
    documents: &[NativeDocument],
) -> Result<RankedDocuments, ChatError> {
    let invalid = || ChatError::new(StatusCode::BAD_GATEWAY, "invalid_rerank_result",
        "The provider did not return a compatible ranking. Follow Location to inspect the request.");
    if !result.validate(workload) {
        return Err(invalid());
    }
    let StructuredResult::Rerank { ranking } = result else { return Err(invalid()) };
    let results = ranking.into_iter().map(|item| {
        if !(0.0..=1.0).contains(&item.score) {
            return Err(invalid());
        }
        let document = match documents.get(usize::from(item.index)).ok_or_else(invalid)?.clone() {
            NativeDocument::Text(text) => RankedDocumentSource::Text(TextDocument { text }),
            NativeDocument::Image(image) => RankedDocumentSource::Image(image),
        };
        Ok(RankedDocument { index: item.index, relevance_score: item.score, document })
    }).collect::<Result<_, _>>()?;
    Ok(RankedDocuments { id: id.to_owned(), model, results })
}
