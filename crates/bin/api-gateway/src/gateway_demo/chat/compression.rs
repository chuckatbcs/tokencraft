use std::collections::BTreeSet;

use db_queries::gateway_requests::RequestScope;
use serde::{Deserialize, Serialize};
use utoipa::ToSchema;

use crate::error::{ApiError, ApiResult};

use super::super::{
    availability::RouteAvailability,
    capabilities::Feature,
    catalog::Catalog,
    chat_input::{compressible_turns, Message},
    quote::{Quote, QuoteTarget, Reason, Workload},
    routing_policy::Policies,
};

pub(crate) const HEADER: &str = "tokencraft-context-messages-dropped";

#[derive(Clone, Copy, Debug, Deserialize, Serialize, ToSchema)]
#[schema(as = AppliedChatContextCompression)]
pub(in crate::gateway_demo) struct AppliedCompression {
    pub(in crate::gateway_demo) messages_dropped: u8,
    pub(in crate::gateway_demo) original_input_token_bound: u32,
    pub(in crate::gateway_demo) sent_input_token_bound: u32,
}

pub(in crate::gateway_demo) fn apply(
    catalog: &Catalog,
    scope: RequestScope<'_>,
    policies: &Policies,
    availability: &RouteAvailability,
    quote: &mut Quote,
    messages: &mut Vec<Message>,
) -> ApiResult<()> {
    let Workload::Text { max_input_tokens, max_output_tokens } = quote.input.workload else {
        return Err(ApiError::Internal("context compression requires a text workload".into()));
    };
    let mut applied = AppliedCompression {
        messages_dropped: 0,
        original_input_token_bound: max_input_tokens,
        sent_input_token_bound: max_input_tokens,
    };
    quote.context_compression = Some(applied);
    if quote.selected_candidate().is_some() || quote.input.operation.as_ref().is_some_and(|operation| {
        operation.features.contains(&Feature::ImageOutput) || operation.features.contains(&Feature::AudioOutput)
    }) {
        return Ok(());
    }
    let context_offers: BTreeSet<_> = quote.candidates.iter()
        .filter(|candidate| candidate.reason == Reason::ContextLengthExceeded)
        .map(|candidate| candidate.offer_id.as_str())
        .collect();
    if context_offers.is_empty() {
        return Ok(());
    }
    let mut removed = vec![false; messages.len()];
    for (start, bound) in compressible_turns(messages) {
        removed[start..start + 2].fill(true);
        applied.messages_dropped += 2;
        applied.sent_input_token_bound -= bound;
        let fits_context = quote.candidates.iter().any(|candidate| {
            context_offers.contains(candidate.offer_id.as_str()) && candidate.chat_limits.is_some_and(|limits| {
                limits.exclusion(applied.sent_input_token_bound, max_output_tokens).is_none()
            })
        });
        if !fits_context {
            continue;
        }
        let mut input = quote.input.clone();
        input.workload = Workload::Text { max_input_tokens: applied.sent_input_token_bound, max_output_tokens };
        let target = QuoteTarget::CompressedChat { routing: quote.provider_routing.as_ref(), offers: &context_offers };
        let mut compressed = catalog.scoped_quote(input, scope, policies, availability, target)?;
        if compressed.selected_candidate().is_some() {
            compressed.context_compression = Some(applied);
            *quote = compressed;
            *messages = std::mem::take(messages).into_iter().zip(removed)
                .filter_map(|(message, drop)| (!drop).then_some(message)).collect();
            return Ok(());
        }
    }
    Ok(())
}
