use serde::{Deserialize, Deserializer, Serialize};
use utoipa::{PartialSchema, ToSchema};

use super::{
    capabilities::{Feature, OperationKind},
    catalog::{Adapter, Offer},
};

const MAX_TEXT_BYTES: usize = 128 * 1024;
const MAX_DURATION_SECONDS: f64 = 86_400.0;
// Providers frequently round duration and individual boundaries at different precisions.
const DURATION_ROUNDING_SECONDS: f64 = 0.05;

#[derive(Clone, Copy, Debug, Deserialize, Serialize, PartialEq, Eq, PartialOrd, Ord, ToSchema)]
#[serde(rename_all = "snake_case")]
pub enum TimestampGranularity {
    Segment,
    Word,
}

impl TimestampGranularity {
    pub(super) fn feature(self) -> Feature {
        match self {
            Self::Segment => Feature::TranscriptionSegmentTimestamps,
            Self::Word => Feature::TranscriptionWordTimestamps,
        }
    }
}

#[derive(Clone, Debug, Serialize, PartialEq, Eq)]
#[serde(transparent)]
pub struct TimestampGranularities(Vec<TimestampGranularity>);

impl PartialSchema for TimestampGranularities {
    fn schema() -> utoipa::openapi::RefOr<utoipa::openapi::schema::Schema> {
        utoipa::openapi::schema::ArrayBuilder::new().items(TimestampGranularity::schema())
            .min_items(Some(1)).max_items(Some(2)).unique_items(true).into()
    }
}

impl ToSchema for TimestampGranularities {}

impl<'de> Deserialize<'de> for TimestampGranularities {
    fn deserialize<D: Deserializer<'de>>(decoder: D) -> Result<Self, D::Error> {
        Vec::deserialize(decoder).and_then(|values| Self::try_from(values).map_err(serde::de::Error::custom))
    }
}

impl TryFrom<Vec<TimestampGranularity>> for TimestampGranularities {
    type Error = &'static str;

    fn try_from(mut values: Vec<TimestampGranularity>) -> Result<Self, Self::Error> {
        values.sort_unstable();
        match values.as_slice() {
            [_] | [TimestampGranularity::Segment, TimestampGranularity::Word] => Ok(Self(values)),
            _ => Err("supply one or two distinct timestamp granularities"),
        }
    }
}

impl TimestampGranularities {
    pub(super) fn segment() -> Self {
        Self(vec![TimestampGranularity::Segment])
    }

    pub(super) fn supported_by(&self, offer: &Offer) -> bool {
        offer.adapter == Adapter::ConnectorQueue
            && offer.capability(OperationKind::Transcription).is_some_and(|capability| {
                self.0.iter().all(|item| capability.features.contains(&item.feature()))
            })
    }

    fn contains(&self, item: TimestampGranularity) -> bool {
        self.0.contains(&item)
    }
}

#[derive(Deserialize, Serialize, ToSchema)]
#[serde(deny_unknown_fields)]
pub(crate) struct Transcript {
    pub(super) text: String,
    /// Provider-reported language, when available in verbose mode.
    #[serde(skip_serializing_if = "Option::is_none")]
    language: Option<String>,
    /// Provider-reported duration in seconds, when available in verbose mode.
    #[serde(default, deserialize_with = "optional_seconds", skip_serializing_if = "Option::is_none")]
    duration: Option<f64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    segments: Option<Vec<TranscriptSegment>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    words: Option<Vec<TranscriptWord>>,
}

#[derive(Deserialize, Serialize, ToSchema)]
#[serde(deny_unknown_fields)]
pub(crate) struct TranscriptSegment {
    #[serde(deserialize_with = "seconds")]
    start: f64,
    #[serde(deserialize_with = "seconds")]
    end: f64,
    text: String,
}

#[derive(Deserialize, Serialize, ToSchema)]
#[serde(deny_unknown_fields)]
pub(crate) struct TranscriptWord {
    #[serde(deserialize_with = "seconds")]
    start: f64,
    #[serde(deserialize_with = "seconds")]
    end: f64,
    word: String,
}

// Internally tagged connector results can buffer decimals as JSON numbers.
fn seconds<'de, D: Deserializer<'de>>(decoder: D) -> Result<f64, D::Error> {
    decode_seconds(serde_json::Number::deserialize(decoder)?)
}

fn optional_seconds<'de, D: Deserializer<'de>>(decoder: D) -> Result<Option<f64>, D::Error> {
    Option::<serde_json::Number>::deserialize(decoder)?.map(decode_seconds).transpose()
}

fn decode_seconds<E: serde::de::Error>(number: serde_json::Number) -> Result<f64, E> {
    number.as_f64().filter(|value| (0.0..=MAX_DURATION_SECONDS).contains(value))
        .ok_or_else(|| E::custom("invalid transcription time"))
}

impl Transcript {
    pub(super) fn validate(&mut self, requested: Option<&TimestampGranularities>) -> bool {
        if self.text.len() > MAX_TEXT_BYTES || self.text.contains('\0') {
            return false;
        }
        let Some(requested) = requested else {
            self.language = None;
            self.duration = None;
            self.segments = None;
            self.words = None;
            return true;
        };
        if self.language.as_ref().is_some_and(|language| !valid_language(language)) {
            return false;
        }
        let mut text_budget = MAX_TEXT_BYTES;
        let present = !self.text.trim().is_empty();
        if requested.contains(TimestampGranularity::Segment) {
            let Some(segments) = &self.segments else { return false };
            if segments.len() > 1024 || (present && segments.is_empty()) || !valid_spans(
                segments.iter().map(|item| (item.start, item.end, item.text.as_str())),
                self.duration, &mut text_budget, 4096,
            ) {
                return false;
            }
        } else {
            self.segments = None;
        }
        if requested.contains(TimestampGranularity::Word) {
            let Some(words) = &self.words else { return false };
            if words.len() > 4096 || (present && words.is_empty()) || !valid_spans(
                words.iter().map(|item| (item.start, item.end, item.word.as_str())),
                self.duration, &mut text_budget, 256,
            ) {
                return false;
            }
        } else {
            self.words = None;
        }
        true
    }
}

fn valid_language(language: &str) -> bool {
    language.len() <= 35 && language.bytes().next().is_some_and(|first| first.is_ascii_alphabetic())
        && language.bytes().all(|byte| byte.is_ascii_alphanumeric() || byte == b'-')
}

fn valid_spans<'a>(
    spans: impl Iterator<Item = (f64, f64, &'a str)>, duration: Option<f64>,
    text_budget: &mut usize, item_limit: usize,
) -> bool {
    let mut previous_start = 0.0;
    for (start, end, text) in spans {
        if start < previous_start || end < start || duration.is_some_and(|duration| end > duration + DURATION_ROUNDING_SECONDS)
            || text.trim().is_empty() || text.len() > item_limit || text.contains('\0') || text.len() > *text_budget
        {
            return false;
        }
        previous_start = start;
        *text_budget -= text.len();
    }
    true
}
