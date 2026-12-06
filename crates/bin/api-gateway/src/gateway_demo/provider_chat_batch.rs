//! The provider-native batch input and result use one durable inference receipt.

use std::collections::BTreeSet;

use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use utoipa::ToSchema;

use super::{chat_batches::valid_custom_id, chat_input::{Message, Role}, outbound_chat_policy::Rules};
use crate::error::{ApiError, ApiResult};

pub(super) const MAX_ROWS: usize = 32;
pub(super) const MAX_UNITS: u32 = 128 * 1024;
const MAX_PROMPT_BYTES: usize = 4096;
const MAX_OUTPUT_TOKENS: u32 = 4096;
const MAX_ROW_RESULT_BYTES: usize = 32 * 1024;

#[derive(Clone, Deserialize, Serialize, ToSchema)]
#[serde(deny_unknown_fields)]
#[schema(as = ProviderChatBatchRow)]
pub(crate) struct Row {
    #[schema(min_length = 1, max_length = 64)]
    pub(super) custom_id: String,
    #[schema(min_length = 1, max_length = 4096)]
    prompt: String,
    #[schema(minimum = 1, maximum = 4096)]
    max_output_tokens: u32,
}

pub(super) fn terms(rows: &[Row]) -> ApiResult<(u32, u16, String)> {
    let invalid = || ApiError::BadRequest(
        "supply 1 to 32 distinct provider batch rows with nonempty text and 1 to 4096 output tokens, within 131072 total budget units".into(),
    );
    if !(1..=MAX_ROWS).contains(&rows.len()) {
        return Err(invalid());
    }
    let mut seen = BTreeSet::new();
    let units = rows.iter().try_fold(0u32, |sum, row| {
        if !valid_custom_id(&row.custom_id) || !seen.insert(row.custom_id.as_str())
            || row.prompt.len() > MAX_PROMPT_BYTES || row.prompt.trim().is_empty() || row.prompt.contains('\0')
            || !(1..=MAX_OUTPUT_TOKENS).contains(&row.max_output_tokens)
        {
            return Err(invalid());
        }
        // Match the ordinary chat upper bound for a single user message.
        Ok(sum + super::chat_input::input_bound_from_message_lengths([row.prompt.len()]).ok_or_else(invalid)?
            + row.max_output_tokens)
    })?;
    if units > MAX_UNITS { return Err(invalid()); }
    Ok((units, rows.len() as u16, order_digest(rows.iter().map(|row| row.custom_id.as_str()))))
}

fn order_digest<'a>(ids: impl Iterator<Item = &'a str>) -> String {
    let mut sum = Sha256::new();
    for id in ids {
        sum.update([id.len() as u8]);
        sum.update(id.as_bytes());
    }
    hex::encode(sum.finalize())
}

pub(super) fn valid_digest(digest: &str) -> bool {
    digest.len() == 64 && digest.bytes().all(|byte| byte.is_ascii_hexdigit() && !byte.is_ascii_uppercase())
}

pub(super) fn enforce_outbound<'a>(rows: &mut [Row], rules: &Rules<'a>) -> Result<(), &'a str> {
    for row in rows {
        let mut message = Message::plain(Role::User, std::mem::take(&mut row.prompt));
        rules.enforce(std::slice::from_mut(&mut message))?;
        row.prompt = message.user_text_parts_mut().next().map(std::mem::take).unwrap_or_default();
    }
    Ok(())
}

#[derive(Deserialize, Serialize, ToSchema)]
#[schema(as = ProviderChatBatchRowResult)]
pub(crate) struct RowResult {
    pub(super) custom_id: String,
    #[serde(flatten)]
    outcome: Outcome,
}

#[derive(Deserialize, Serialize, ToSchema)]
#[serde(tag = "status", rename_all = "snake_case", deny_unknown_fields)]
#[schema(as = ProviderChatBatchOutcome)]
enum Outcome {
    Succeeded { text: String, finish_reason: FinishReason },
    Failed { code: RowFailure },
    Canceled,
    Expired,
}

#[derive(Deserialize, Serialize, ToSchema)]
#[serde(rename_all = "snake_case")]
#[schema(as = ProviderChatBatchFinishReason)]
enum FinishReason { Stop, Length, ContentFilter }

#[derive(Deserialize, Serialize, ToSchema)]
#[serde(rename_all = "snake_case")]
#[schema(as = ProviderChatBatchRowFailure)]
enum RowFailure { ProviderRejected, ProviderFailed, ResultUnavailable }

pub(super) fn valid_results(rows: &[RowResult], count: u16, digest: &str) -> bool {
    (1..=MAX_ROWS).contains(&rows.len()) && rows.len() == usize::from(count)
        && rows.iter().all(|row| valid_custom_id(&row.custom_id)
            && match &row.outcome {
                Outcome::Succeeded { text, .. } => text.len() <= MAX_ROW_RESULT_BYTES && !text.contains('\0'),
                _ => true,
            })
        && order_digest(rows.iter().map(|row| row.custom_id.as_str())) == digest
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn results_are_bound_to_exact_input_order_and_ids() {
        let input = [
            Row { custom_id: "one".into(), prompt: "Café".into(), max_output_tokens: 12 },
            Row { custom_id: "two".into(), prompt: "ok".into(), max_output_tokens: 10 },
        ];
        let (units, count, digest) = terms(&input).unwrap();
        assert_eq!((units, count), (45, 2));
        let mut results = [
            RowResult { custom_id: "one".into(), outcome: Outcome::Failed { code: RowFailure::ProviderRejected } },
            RowResult { custom_id: "two".into(), outcome: Outcome::Succeeded { text: "OK".into(), finish_reason: FinishReason::Stop } },
        ];
        assert!(valid_results(&results, count, &digest));
        results.swap(0, 1);
        assert!(!valid_results(&results, count, &digest));
        let unknown: serde_json::Result<RowResult> =
            serde_json::from_str(r#"{"custom_id":"one","status":"failed","code":"arbitrary_error"}"#);
        assert!(unknown.is_err());
    }
}
