use std::collections::BTreeSet;

use reqwest::Url;
use serde::{Deserialize, Serialize};
use serde_json::value::RawValue;
use utoipa::ToSchema;

const MAX_ANNOTATIONS_BYTES: usize = 128 * 1024;
const MAX_ANNOTATIONS: usize = 64;
const MAX_CITATIONS: usize = 16;
const MAX_URL_BYTES: usize = 2048;
const MAX_TITLE_BYTES: usize = 256;

#[derive(Deserialize, Serialize, ToSchema)]
#[schema(as = ChatSourceCitation)]
pub struct Citation {
    /// Provider-reported HTTP(S) source URL.
    url: String,
    title: String,
    /// Zero-based Unicode scalar offset into the original assistant text.
    start_index: u32,
    /// Exclusive Unicode scalar offset into the original assistant text.
    end_index: u32,
}

#[derive(Deserialize, Serialize, ToSchema)]
#[serde(rename_all = "snake_case")]
#[schema(as = ChatCitationAnnotationType)]
enum Kind {
    UrlCitation,
}

#[derive(Deserialize, Serialize, ToSchema)]
#[schema(as = ChatCitationAnnotation)]
pub(super) struct Annotation {
    #[serde(rename = "type")]
    kind: Kind,
    url_citation: Citation,
}

impl From<Citation> for Annotation {
    fn from(url_citation: Citation) -> Self {
        Self { kind: Kind::UrlCitation, url_citation }
    }
}

#[derive(Serialize, ToSchema)]
#[schema(as = ResponsesCitationAnnotation)]
pub(super) struct ResponsesAnnotation {
    #[serde(rename = "type")]
    kind: Kind,
    #[serde(flatten)]
    citation: Citation,
}

impl From<Citation> for ResponsesAnnotation {
    fn from(citation: Citation) -> Self {
        Self { kind: Kind::UrlCitation, citation }
    }
}

/// Use only citations attached by the provider to this exact, unchanged text.
pub(in crate::gateway_demo) fn read(text: &str, raw: Option<&RawValue>) -> Vec<Citation> {
    let Some(raw) = raw.filter(|raw| !text.is_empty() && raw.get().len() <= MAX_ANNOTATIONS_BYTES)
        else { return Vec::new() };
    let Ok(annotations) = serde_json::from_str::<Vec<&RawValue>>(raw.get()) else { return Vec::new() };
    let characters = text.chars().count();
    let mut seen = BTreeSet::new();
    annotations.into_iter().take(MAX_ANNOTATIONS)
        .filter_map(|entry| {
            let mut citation = serde_json::from_str::<Annotation>(entry.get()).ok()?.url_citation;
            if citation.start_index >= citation.end_index || citation.end_index as usize > characters
                || citation.title.len() > MAX_TITLE_BYTES || citation.title.trim().is_empty()
                || citation.title.chars().any(unsafe_display_character)
            {
                return None;
            }
            citation.url = safe_url(&citation.url)?;
            seen.insert((citation.start_index, citation.end_index, citation.url.clone())).then_some(citation)
        })
        .take(MAX_CITATIONS)
        .collect()
}

fn safe_url(value: &str) -> Option<String> {
    let (scheme, address) = value.split_once("://")?;
    let authority = address.split(['/', '?', '#']).next()?;
    if value.len() > MAX_URL_BYTES || authority.is_empty() || authority.contains('@')
        || !(scheme.eq_ignore_ascii_case("http") || scheme.eq_ignore_ascii_case("https"))
        || value.chars().any(|ch| ch.is_whitespace() || unsafe_display_character(ch) || ch == '\\')
    {
        return None;
    }
    let url = Url::parse(value).ok()?;
    if !matches!(url.scheme(), "http" | "https") || !url.has_host()
        || !url.username().is_empty() || url.password().is_some() || url.as_str().len() > MAX_URL_BYTES
    {
        return None;
    }
    Some(url.into())
}

fn unsafe_display_character(ch: char) -> bool {
    ch.is_control() || matches!(ch, '\u{061c}' | '\u{200e}' | '\u{200f}' | '\u{202a}'..='\u{202e}' | '\u{2066}'..='\u{2069}')
}
