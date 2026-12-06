use std::collections::BTreeSet;

use reqwest::StatusCode;
use serde::{Deserialize, Serialize};

use crate::{CompatibleInferenceOptions, CompatibleInferenceReceipt, Error, InferenceProviderSelection};

#[derive(Clone, Debug, Serialize)]
#[serde(untagged)]
pub enum RerankDocument {
    Text(String),
    Structured { text: String },
}

impl RerankDocument {
    fn text(&self) -> &str {
        match self {
            Self::Text(text) | Self::Structured { text } => text,
        }
    }
}

#[derive(Clone, Debug, Serialize)]
pub struct RerankInput {
    pub model: String,
    pub query: String,
    pub documents: Vec<RerankDocument>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub top_n: Option<u16>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub provider: Option<InferenceProviderSelection>,
}

pub type RerankOptions<'a> = CompatibleInferenceOptions<'a>;

#[derive(Clone, Debug, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct RerankTextDocument {
    pub text: String,
}

#[derive(Clone, Debug, Deserialize)]
pub struct RankedDocument<Document = RerankTextDocument> {
    pub index: u16,
    pub relevance_score: f64,
    pub document: Document,
}

#[derive(Clone, Debug, Deserialize)]
pub struct RerankResponse<Document = RerankTextDocument> {
    pub id: String,
    pub model: String,
    pub results: Vec<RankedDocument<Document>>,
}

#[derive(Clone, Debug)]
pub struct RerankResult<Document = RerankTextDocument> {
    pub ranking: RerankResponse<Document>,
    pub receipt: CompatibleInferenceReceipt,
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(tag = "type", rename_all = "snake_case", deny_unknown_fields)]
pub enum RerankImageSource {
    /// Active private PNG or JPEG upload in the request's scope.
    Upload { id: String },
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(deny_unknown_fields)]
pub struct RerankImageDocument {
    pub image: RerankImageSource,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub text: Option<String>,
}

#[derive(Clone, Debug, Serialize)]
#[serde(untagged)]
pub enum RerankMultimodalDocument {
    Text(String),
    Image(RerankImageDocument),
}

#[derive(Clone, Debug, Serialize)]
pub struct RerankMultimodalInput {
    pub model: String,
    pub query: String,
    pub documents: Vec<RerankMultimodalDocument>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub top_n: Option<u16>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub provider: Option<InferenceProviderSelection>,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(untagged)]
pub enum RankedMultimodalSource {
    Text(RerankTextDocument),
    Image(RerankImageDocument),
}

pub type RerankMultimodalResult = RerankResult<RankedMultimodalSource>;

impl RerankResponse {
    pub(super) fn checked(self, input: &RerankInput, receipt: CompatibleInferenceReceipt) -> Result<RerankResult, Error> {
        let size = input.top_n.map_or(input.documents.len(), usize::from);
        self.validate(size, receipt, |index, ranked| input.documents.get(index)
            .is_some_and(|document| document.text() == ranked.text))
    }
}

impl RerankResponse<RankedMultimodalSource> {
    pub(super) fn checked_multimodal(
        self, input: &RerankMultimodalInput, receipt: CompatibleInferenceReceipt,
    ) -> Result<RerankMultimodalResult, Error> {
        let size = input.top_n.map_or(input.documents.len(), usize::from);
        self.validate(size, receipt, |index, ranked| match (input.documents.get(index), ranked) {
            (Some(RerankMultimodalDocument::Text(original)), RankedMultimodalSource::Text(result)) => *original == result.text,
            (Some(RerankMultimodalDocument::Image(original)), RankedMultimodalSource::Image(result)) => original == result,
            _ => false,
        })
    }
}

impl<Document> RerankResponse<Document> {
    fn validate(self, size: usize, receipt: CompatibleInferenceReceipt, matches: impl Fn(usize, &Document) -> bool)
        -> Result<RerankResult<Document>, Error>
    {
        let mut indices = BTreeSet::new();
        let mut previous = 1.0;
        if self.id != receipt.request_id || self.model.is_empty() || self.results.len() != size
            || !self.results.iter().all(|item| {
                let valid = (0.0..=previous).contains(&item.relevance_score)
                    && indices.insert(item.index)
                    && matches(usize::from(item.index), &item.document);
                previous = item.relevance_score;
                valid
            })
        {
            return Err(Error::Gateway {
                status: StatusCode::OK,
                code: "invalid_response".into(),
                message: "the ranking does not match the submitted documents".into(),
                request_id: Some(receipt.request_id),
            });
        }
        Ok(RerankResult { ranking: self, receipt })
    }
}
