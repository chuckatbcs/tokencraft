use std::{collections::{BTreeMap, BTreeSet}, net::Ipv4Addr, ops::Range, sync::LazyLock};

use axum::{Json, extract::{Query, State}, http::{HeaderMap, HeaderValue, header::CACHE_CONTROL}};
use regex::{Regex, RegexBuilder, RegexSet, RegexSetBuilder};
use serde::{Deserialize, Serialize};
use utoipa::ToSchema;

use super::{access::{self, ScopeQuery}, chat_input::{Message, Role}, routing_settings::{current, managed_target}};
use crate::{error::{ApiError, ApiResult}, middleware::AuthContext, state::AppState};

const MAX_RULES: usize = 8;
const MAX_PATTERN_BYTES: usize = 256;
pub(super) const PREVIEW_BODY_LIMIT: usize = 48 * 1024;
const MAX_SAMPLE_BYTES: usize = 6000;

#[derive(Clone, Deserialize, Serialize, ToSchema)]
#[serde(deny_unknown_fields)]
#[schema(as = ChatContentRule)]
pub(super) struct Rule {
    #[schema(min_length = 1, max_length = 40)]
    id: String,
    #[schema(min_length = 1, max_length = 256)]
    pattern: String,
    /// Omit to block. Redaction masks matched text before dispatch.
    #[serde(default, skip_serializing_if = "SensitiveAction::is_block")]
    action: SensitiveAction,
}

#[derive(Default)]
pub(super) struct Layer<'a> {
    pub rules: &'a [Rule],
    pub sensitive: Option<&'a SensitiveInfo>,
}

pub(super) struct Rules<'a> {
    blocks: Vec<Blocks<'a>>,
    redacted_patterns: Vec<Regex>,
    sensitive: SensitiveInfo,
}

struct Blocks<'a> {
    ids: Vec<&'a str>,
    patterns: RegexSet,
}

impl<'a> Rules<'a> {
    pub(super) fn compile(layers: impl IntoIterator<Item = Layer<'a>>) -> ApiResult<Option<Self>> {
        let mut blocks = Vec::new();
        let mut redacted_patterns = Vec::new();
        let mut sensitive = SensitiveInfo::new();
        for layer in layers {
            Self::validate_rules(layer.rules)?;
            let mut ids = Vec::new();
            let mut blockers = Vec::new();
            for rule in layer.rules {
                match rule.action {
                    SensitiveAction::Block => {
                        ids.push(rule.id.as_str());
                        blockers.push(rule.pattern.as_str());
                    }
                    SensitiveAction::Redact => {
                        let regex = RegexBuilder::new(&rule.pattern)
                            .size_limit(128 * 1024).dfa_size_limit(128 * 1024).nest_limit(16)
                            .build().map_err(|_| invalid_pattern())?;
                        if regex.is_match("") {
                            return Err(invalid_pattern());
                        }
                        redacted_patterns.push(regex);
                    }
                }
            }
            if !blockers.is_empty() {
                let patterns = RegexSetBuilder::new(blockers).size_limit(128 * 1024)
                    .dfa_size_limit(128 * 1024).nest_limit(16).build().map_err(|_| invalid_pattern())?;
                if patterns.is_match("") {
                    return Err(invalid_pattern());
                }
                blocks.push(Blocks { ids, patterns });
            }
            for (&detector, &action) in layer.sensitive.into_iter().flatten() {
                let effective = sensitive.entry(detector).or_insert(action);
                if action.is_block() {
                    *effective = action;
                }
            }
        }
        let enabled = !blocks.is_empty() || !redacted_patterns.is_empty() || !sensitive.is_empty();
        Ok(enabled.then_some(Self { blocks, redacted_patterns, sensitive }))
    }

    fn validate_rules(configured: &[Rule]) -> ApiResult<()> {
        if configured.len() > MAX_RULES {
            return Err(ApiError::BadRequest("each policy supports up to eight chat content rules".into()));
        }
        let mut ids = BTreeSet::new();
        if !configured.iter().all(|rule| valid_id(&rule.id) && ids.insert(rule.id.as_str())) {
            return Err(ApiError::BadRequest(
                "chat content rule IDs must be unique, start with a lowercase letter, and use 1 to 40 lowercase letters, digits, underscores, or hyphens".into(),
            ));
        }
        if configured.iter().any(|rule| rule.pattern.is_empty() || rule.pattern.len() > MAX_PATTERN_BYTES
            || rule.pattern.chars().any(char::is_control))
        {
            return Err(invalid_pattern());
        }
        Ok(())
    }

    pub(super) fn enforce(&self, messages: &mut [Message]) -> Result<(), &'a str> {
        for message in messages {
            let mut offset = 0;
            let mut redactions = Vec::new();
            for text in message.user_text_parts() {
                self.inspect(text, offset, &mut redactions)?;
                offset += text.len();
            }
            if message.user_text_parts().nth(1).is_some() {
                let joined: String = message.user_text_parts().collect();
                self.inspect(&joined, 0, &mut redactions)?;
            }
            if !redactions.is_empty() {
                mask(message, redactions);
            }
        }
        Ok(())
    }

    fn inspect(&self, text: &str, offset: usize, redactions: &mut Vec<Range<usize>>) -> Result<(), &'a str> {
        for layer in &self.blocks {
            if let Some(index) = layer.patterns.matches(text).iter().next() {
                return Err(layer.ids[index]);
            }
        }
        for (&detector, &action) in &self.sensitive {
            for found in detector.regex().find_iter(text).filter(|found| detector.accepts(found.as_str())) {
                match action {
                    SensitiveAction::Block => return Err(detector.rule_id()),
                    SensitiveAction::Redact => redactions.push(offset + found.start()..offset + found.end()),
                }
            }
        }
        for regex in &self.redacted_patterns {
            redactions.extend(regex.find_iter(text).filter(|found| !found.is_empty())
                .map(|found| offset + found.start()..offset + found.end()));
        }
        Ok(())
    }
}

fn invalid_pattern() -> ApiError {
    ApiError::BadRequest(
        "chat content patterns must be bounded Rust regular expressions, use 1 to 256 UTF-8 bytes without literal control characters, and never match empty text".into(),
    )
}

pub(super) type SensitiveInfo = BTreeMap<SensitiveDetector, SensitiveAction>;

#[derive(Clone, Copy, Deserialize, Serialize, PartialEq, Eq, PartialOrd, Ord)]
#[serde(rename_all = "snake_case")]
pub(super) enum SensitiveDetector {
    Email,
    Ipv4,
    PaymentCard,
    UsPhone,
    UsSsn,
}

#[derive(Clone, Copy, Default, Deserialize, Serialize, ToSchema)]
#[serde(rename_all = "snake_case")]
pub(super) enum SensitiveAction {
    #[default]
    Block,
    Redact,
}

impl SensitiveAction {
    fn is_block(&self) -> bool {
        matches!(self, Self::Block)
    }
}
impl SensitiveDetector {
    fn regex(self) -> &'static Regex {
        static EMAIL: LazyLock<Regex> = LazyLock::new(|| {
            Regex::new(r"\b[a-zA-Z0-9_+%.-]{1,64}@[a-zA-Z0-9-]{1,63}(?:\.[a-zA-Z0-9-]{1,63}){0,5}\.[a-zA-Z]{2,63}\b")
                .expect("valid email detector")
        });
        static IPV4: LazyLock<Regex> = LazyLock::new(|| {
            Regex::new(r"\b[0-9]{1,3}(?:\.[0-9]{1,3}){3}\b").expect("valid IPv4 detector")
        });
        static PAYMENT_CARD: LazyLock<Regex> = LazyLock::new(|| {
            Regex::new(r"\b(?:[0-9]{4}[ -][0-9]{6}[ -][0-9]{5}|[0-9]{4}(?:[ -][0-9]{4}){3}(?:[ -][0-9]{3})?|[0-9]{13,19})\b")
                .expect("valid payment card detector")
        });
        static US_PHONE: LazyLock<Regex> = LazyLock::new(|| {
            Regex::new(r"(?:\+1[ .-]?)?(?:\([2-9][0-9]{2}\)[ .-]?|\b[2-9][0-9]{2}[ .-])[2-9][0-9]{2}[ .-][0-9]{4}\b")
                .expect("valid US phone detector")
        });
        static US_SSN: LazyLock<Regex> = LazyLock::new(|| {
            Regex::new(r"\b[0-9]{3}-[0-9]{2}-[0-9]{4}\b").expect("valid SSN detector")
        });
        match self {
            Self::Email => &EMAIL,
            Self::Ipv4 => &IPV4,
            Self::PaymentCard => &PAYMENT_CARD,
            Self::UsPhone => &US_PHONE,
            Self::UsSsn => &US_SSN,
        }
    }

    fn rule_id(self) -> &'static str {
        match self {
            Self::Email => "sensitive_info_email",
            Self::Ipv4 => "sensitive_info_ipv4",
            Self::PaymentCard => "sensitive_info_payment_card",
            Self::UsPhone => "sensitive_info_us_phone",
            Self::UsSsn => "sensitive_info_us_ssn",
        }
    }

    fn accepts(self, sample: &str) -> bool {
        match self {
            Self::Email | Self::UsPhone => true,
            Self::Ipv4 => sample.parse::<Ipv4Addr>().is_ok(),
            Self::PaymentCard => {
                // Four groups followed by three digits can be a 19-digit card
                // or a 16-digit card followed by its security code.
                luhn_valid(sample) || (sample.len() == 23 && luhn_valid(&sample[..19]))
            }
            Self::UsSsn => {
                let area = &sample[..3];
                area != "000" && area != "666" && !area.starts_with('9')
                    && &sample[4..6] != "00" && &sample[7..] != "0000"
            }
        }
    }
}

fn luhn_valid(sample: &str) -> bool {
    let sum: u32 = sample.bytes().rev().filter(u8::is_ascii_digit).enumerate().map(|(index, digit)| {
        let value = u32::from(digit - b'0');
        let weighted = if index % 2 == 0 { value } else { 2 * value };
        weighted / 10 + weighted % 10
    }).sum();
    sum != 0 && sum.is_multiple_of(10)
}

fn mask(message: &mut Message, mut ranges: Vec<Range<usize>>) {
    ranges.sort_unstable_by_key(|range| range.start);
    let mut merged: Vec<Range<usize>> = Vec::new();
    for range in ranges {
        match merged.last_mut() {
            Some(previous) if range.start <= previous.end => previous.end = previous.end.max(range.end),
            _ => merged.push(range),
        }
    }
    let mut remaining = merged.iter().peekable();
    let mut offset = 0;
    for part in message.user_text_parts_mut() {
        let end = offset + part.len();
        if remaining.peek().is_some_and(|first| first.start < end) && offset != end {
            let mut cursor = 0;
            let mut masked = String::with_capacity(part.len());
            while let Some(range) = remaining.peek().filter(|range| range.start < end) {
                let start = range.start.saturating_sub(offset);
                let stop = range.end.min(end) - offset;
                masked.push_str(&part[cursor..start]);
                masked.push_str(&"***"[..(stop - start).min(3)]);
                cursor = stop;
                if range.end > end {
                    break;
                }
                remaining.next();
            }
            masked.push_str(&part[cursor..]);
            *part = masked;
        }
        offset = end;
    }
}

fn valid_id(text: &str) -> bool {
    text.len() <= 40 && text.as_bytes().first().is_some_and(u8::is_ascii_lowercase)
        && text.bytes().all(|byte| byte.is_ascii_lowercase() || byte.is_ascii_digit() || matches!(byte, b'_' | b'-'))
}

#[derive(Deserialize, ToSchema)]
#[serde(deny_unknown_fields)]
#[schema(as = ChatContentPreviewInput)]
pub(super) struct Sample {
    /// A single sample user message, up to 6,000 UTF-8 bytes.
    #[schema(min_length = 1, max_length = 6000)]
    text: String,
    #[serde(default)]
    #[schema(max_items = 8)]
    chat_content_rules: Vec<Rule>,
    /// Detector names mapped to `block` or `redact`. Missing detectors are off.
    #[schema(value_type = Object, example = json!({"email": "redact", "payment_card": "block"}))]
    chat_sensitive_info: Option<SensitiveInfo>,
}

#[derive(Serialize, ToSchema)]
#[serde(tag = "outcome", rename_all = "snake_case")]
#[schema(as = ChatContentPreview)]
pub(super) enum Preview {
    Clear,
    Blocked { rule_id: String },
    Redacted { text: String },
}

#[utoipa::path(
    post, path = "/v1/routing-policy/chat-content/preview", operation_id = "previewProjectChatContent", tag = "native",
    summary = "Test an outbound chat policy on a sample message",
    description = "Apply draft outbound chat filters to one user message. A project draft is evaluated alongside the organization policy. Omit project_id to test an organization draft. The preview requires an organization administrator session and makes no policy change or provider request.",
    security(("session_cookie" = [])),
    params(("account_id" = String, Query), ("project_id" = Option<String>, Query)),
    request_body = Sample,
    responses((status = 200, description = "Draft policy outcome and masked text when redacted.", body = Preview),
        (status = "default", response = super::RequestErrorResponse)),
)]
pub(super) async fn preview(
    State(state): State<AppState>,
    auth: AuthContext,
    Query(query): Query<ScopeQuery>,
    Json(sample): Json<Sample>,
) -> ApiResult<(HeaderMap, Json<Preview>)> {
    let (account, project) = managed_target(&state, &auth, query).await?;
    if sample.text.trim().is_empty() || sample.text.len() > MAX_SAMPLE_BYTES {
        return Err(ApiError::BadRequest("supply non-empty sample text of up to 6000 UTF-8 bytes".into()));
    }
    let parent = if project.is_some() {
        Some(current(&state.pool, &account, None).await?)
    } else {
        None
    };
    let draft = Layer { rules: &sample.chat_content_rules, sensitive: sample.chat_sensitive_info.as_ref() };
    let layers = parent.iter().map(|revision| revision.policy.chat_content()).chain([draft]);
    let mut messages = [Message::plain(Role::User, sample.text.clone())];
    let outcome = match Rules::compile(layers)? {
        Some(rules) => match rules.enforce(&mut messages) {
            Err(rule_id) => Preview::Blocked { rule_id: rule_id.to_owned() },
            Ok(()) => match messages[0].user_text_parts().next() {
                Some(text) if text != sample.text => Preview::Redacted { text: text.to_owned() },
                _ => Preview::Clear,
            },
        },
        None => Preview::Clear,
    };
    access::recheck_browser_account_admin(&state.pool, &auth, &account).await?;
    let mut headers = HeaderMap::new();
    headers.insert(CACHE_CONTROL, HeaderValue::from_static("private, no-store"));
    Ok((headers, Json(outcome)))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::gateway_demo::chat_input::ContentPart;

    #[test]
    fn redaction_preserves_utf8_parts_and_non_user_content() {
        let filters = SensitiveInfo::from([
            (SensitiveDetector::Email, SensitiveAction::Redact),
            (SensitiveDetector::Ipv4, SensitiveAction::Redact),
        ]);
        let rules = Rules::compile([Layer { sensitive: Some(&filters), ..Default::default() }]).unwrap().unwrap();
        let mut messages = [
            Message::parts(Role::User, vec![
                ContentPart::Text { text: "Écrire à a".into() },
                ContentPart::Text { text: String::new() },
                ContentPart::Text { text: "@example.test ou 192.0.2.10.".into() },
            ]),
            Message::plain(Role::Assistant, "b@example.test".into()),
        ];
        rules.enforce(&mut messages).unwrap();
        assert_eq!(messages[0].user_text_parts().collect::<Vec<_>>(), ["Écrire à *", "", "*** ou ***."]);
        assert_eq!(serde_json::to_value(&messages[1]).unwrap()["content"], "b@example.test");
    }

    #[test]
    fn block_overrides_redaction_and_numeric_detectors_validate_candidates() {
        let filters = SensitiveInfo::from([
            (SensitiveDetector::Email, SensitiveAction::Redact),
            (SensitiveDetector::PaymentCard, SensitiveAction::Block),
            (SensitiveDetector::UsPhone, SensitiveAction::Redact),
            (SensitiveDetector::UsSsn, SensitiveAction::Block),
        ]);
        let rules = Rules::compile([Layer { sensitive: Some(&filters), ..Default::default() }]).unwrap().unwrap();
        let mut blocked = [Message::plain(Role::User, "4111-1111-1111-1111@example.test".into())];
        assert_eq!(rules.enforce(&mut blocked), Err("sensitive_info_payment_card"));
        let mut with_security_code = [Message::plain(Role::User, "4111 1111 1111 1111 123".into())];
        assert_eq!(rules.enforce(&mut with_security_code), Err("sensitive_info_payment_card"));
        let mut other = [Message::plain(Role::User, "4111-1111-1111-1112 000-12-3456 +1 (202) 555-0142".into())];
        rules.enforce(&mut other).unwrap();
        assert_eq!(other[0].user_text_parts().next(), Some("4111-1111-1111-1112 000-12-3456 ***"));
        assert!(!SensitiveDetector::Ipv4.accepts("999.0.2.10"));
        assert!(SensitiveDetector::UsSsn.accepts("123-45-6789"));
    }
}
