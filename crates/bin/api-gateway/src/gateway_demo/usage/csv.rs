use std::fmt::{Display, Write};

use super::{GroupBy, UsageGroup, UsageMetrics, UsageReport};
use crate::error::{ApiError, ApiResult};

const MAX_BYTES: usize = 8 * 1024 * 1024;
const TEXT_PREFIX: &str = "text:";

pub(super) fn encode(report: &UsageReport) -> ApiResult<String> {
    let mut output = concat!(
        "row_type,project_id,from_utc,to_utc_exclusive,as_of_utc,source,currency,group_by,key,key_label,",
        "secondary_group_by,secondary_key,secondary_key_label,filter_client_ref,filter_app_ref,",
        "filter_api_key_ref,filter_credential_id,filter_provider,filter_model,",
        "requests,succeeded,canceled,failed,awaiting_reconciliation,in_progress,provider_requests,completed_outputs,",
        "estimated_usd_nanos,in_progress_estimated_usd_nanos,mock_reported_usd_nanos,provider_reported_usd_nanos,",
        "provider_reports_missing_cost,provider_charges_json,supplier_settled_usd_nanos,supplier_settled_requests,",
        "provider_input_tokens,provider_output_tokens,prompt_cache_requests,cached_input_tokens,cache_write_input_tokens,",
        "avg_success_latency_ms,provider_reasoning_tokens\r\n",
    ).to_owned();
    let from = report.window.from.to_string();
    let to = report.window.to.to_string();
    let observed = report.as_of.to_rfc3339_opts(chrono::SecondsFormat::AutoSi, true);
    for group in std::iter::once(None).chain(report.groups.iter().map(Some)) {
        let mut row = Row { output: &mut output, first: true };
        row.texts([
            Some(if group.is_some() { "group" } else { "total" }),
            Some(report.project_id.as_str()), Some(&from), Some(&to), Some(&observed),
            Some(report.source), Some(report.currency), Some(report.group_by.as_str()),
            group.and_then(|group| group.key.as_deref()),
            group.and_then(|group| group.key_label.as_deref()),
            report.secondary_group_by.map(GroupBy::as_str),
            group.and_then(|group| group.secondary_key.as_ref()).and_then(|key| key.as_deref()),
            group.and_then(|group| group.secondary_key_label.as_deref()),
            report.client_ref.as_deref(), report.app_ref.as_deref(), report.api_key_ref.as_deref(),
            report.credential_id.as_deref(), report.provider.as_ref().map(|provider| provider.as_str()),
            report.model.as_deref(),
        ]);
        row.metrics(group.map_or(&report.totals, |group: &UsageGroup| &group.metrics))?;
        row.output.push_str("\r\n");
        if output.len() > MAX_BYTES {
            return Err(ApiError::BadRequest("narrow the filters to download a usage CSV up to 8 MiB".into()));
        }
    }
    Ok(output)
}

struct Row<'a> {
    output: &'a mut String,
    first: bool,
}

impl Row<'_> {
    fn separator(&mut self) {
        if !std::mem::replace(&mut self.first, false) {
            self.output.push(',');
        }
    }

    fn texts<'a>(&mut self, fields: impl IntoIterator<Item = Option<&'a str>>) {
        for field in fields {
            self.separator();
            let Some(text) = field else { continue };
            self.output.push('"');
            if unsafe_text(text) {
                self.output.push_str(TEXT_PREFIX);
            }
            for ch in text.chars() {
                if ch == '"' {
                    self.output.push('"');
                }
                self.output.push(ch);
            }
            self.output.push('"');
        }
    }

    // Counts and exact decimal strings come from typed numeric database columns.
    fn number(&mut self, field: Option<impl Display>) {
        self.separator();
        if let Some(number) = field {
            write!(self.output, "{number}").expect("a String accepts writes");
        }
    }

    fn metrics(&mut self, metrics: &UsageMetrics) -> ApiResult<()> {
        for count in [metrics.requests, metrics.succeeded, metrics.canceled, metrics.failed,
            metrics.awaiting_reconciliation, metrics.in_progress, metrics.provider_requests, metrics.completed_outputs]
        {
            self.number(Some(count));
        }
        for amount in [Some(metrics.estimated_usd_nanos.as_str()), Some(metrics.in_progress_estimated_usd_nanos.as_str()),
            Some(metrics.mock_reported_usd_nanos.as_str()), metrics.provider_reported_usd_nanos.as_deref()]
        {
            self.number(amount);
        }
        self.number(Some(metrics.provider_reports_missing_cost));
        let charges = serde_json::to_string(&metrics.provider_charges)
            .map_err(|_| ApiError::Internal("could not encode provider charges".into()))?;
        self.texts([Some(charges.as_str())]);
        self.number(metrics.supplier_settled_usd_nanos.as_deref());
        self.number(Some(metrics.supplier_settled_requests));
        self.number(metrics.provider_input_tokens);
        self.number(metrics.provider_output_tokens);
        self.number(metrics.prompt_cache.as_ref().map(|cache| cache.requests));
        self.number(metrics.prompt_cache.as_ref().and_then(|cache| cache.cached_input_tokens));
        self.number(metrics.prompt_cache.as_ref().and_then(|cache| cache.cache_write_input_tokens));
        self.number(metrics.avg_success_latency_ms);
        self.number(metrics.provider_reasoning_tokens);
        Ok(())
    }
}

fn unsafe_text(value: &str) -> bool {
    // Use a visible prefix that persists if a spreadsheet saves the CSV again.
    let first = value.trim_start_matches(|ch: char| {
        ch.is_whitespace() || ch.is_control() || matches!(ch, '\u{feff}' | '\u{200b}' | '\u{2060}')
    });
    value.starts_with(TEXT_PREFIX)
        || value.starts_with(['\t', '\r', '\n'])
        || first.starts_with(['=', '+', '-', '@', '\'', '＝', '＋', '－', '＠'])
}
