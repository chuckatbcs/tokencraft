//! Validate Wallet read responses before forwarding them to account and billing callers.
use super::{
    safe_history_cursor, unavailable, ApiResult, Owner, Settings, WalletBalance, WalletHistory,
    WalletPageQuery,
};
use std::collections::HashSet;

// Wallet stores integral 10^-24 USD units with magnitude below 10^38. Never round
// through floating point or accept exponents, whitespace or alternate spellings.
fn units(text: &str) -> ApiResult<i128> {
    let digits = text.strip_prefix('-').unwrap_or(text);
    if digits.len() > 38 || !digits.bytes().all(|b| b.is_ascii_digit()) {
        return Err(unavailable());
    }
    let amount = text.parse::<i128>().map_err(|_| unavailable())?;
    if amount.to_string() != text {
        return Err(unavailable());
    }
    Ok(amount)
}

impl WalletBalance {
    pub(super) fn checked(self) -> ApiResult<Self> {
        let posted = units(&self.posted_usd_units)?;
        let reserved = units(&self.reserved_usd_units)?;
        let available = units(&self.available_usd_units)?;
        // Closed and restricted wallets can report zero even with posted funds.
        if self.currency != "USD"
            || reserved < 0
            || available < 0
            || (available > 0 && (self.under_review || available > posted.saturating_sub(reserved)))
        {
            return Err(unavailable());
        }
        Ok(self)
    }
}

impl WalletHistory {
    fn checked(mut self, query: &WalletPageQuery) -> ApiResult<Self> {
        let limit = usize::from(query.limit.unwrap_or(25));
        if self.entries.len() > limit
            || self.next.as_ref().is_some_and(|next| {
                self.entries.len() != limit
                    || self.entries.last().map(|entry| &entry.id) != Some(next)
            })
        {
            return Err(unavailable());
        }
        let mut seen = HashSet::new();
        for entry in &mut self.entries {
            if !safe_history_cursor(&entry.id)
                || query.before.as_ref() == Some(&entry.id)
                || !seen.insert(&entry.id)
            {
                return Err(unavailable());
            }
            units(&entry.delta_usd_units)?;
            if entry.caller != "tokencraft"
                || !matches!(entry.kind.as_str(), "capture" | "job_refund")
            {
                entry.reference = None;
            }
        }
        Ok(self)
    }
}

pub(super) async fn history_page(
    wallet: &Settings,
    owner: &Owner,
    query: &WalletPageQuery,
) -> ApiResult<WalletHistory> {
    let request = query.page_request(wallet, "/v2/wallet/history", owner)?;
    wallet
        .billing_response::<WalletHistory>(request)
        .await?
        .checked(query)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn ledger_amounts_preserve_signed_exact_values_and_reject_drift() {
        for raw in ["", "+1", "1.1", "1e4", "01", "-0", " 2", &"9".repeat(39)] {
            assert!(units(raw).is_err());
        }
        assert_eq!(units(&"9".repeat(38)).unwrap(), 10i128.pow(38) - 1);
        let body = json!({"currency":"USD", "postedUsdUnits":"-3", "availableUsdUnits":"0",
                          "reservedUsdUnits":"0", "underReview":false});
        let valid = |value| {
            serde_json::from_value::<WalletBalance>(value).is_ok_and(|b| b.checked().is_ok())
        };
        assert!(valid(body.clone()));
        for (key, value) in [
            ("postedUsdUnits", json!(2)),
            ("availableUsdUnits", json!("1")),
            ("reservedUsdUnits", json!("-1")),
            ("currency", json!("EUR")),
            ("underReview", json!(null)),
        ] {
            let mut broken = body.clone();
            broken[key] = value;
            assert!(!valid(broken));
        }
    }

    #[test]
    fn history_requires_explicit_pagination_and_filters_other_callers() {
        let mut query = WalletPageQuery {
            account_id: None,
            project_id: None,
            before: None,
            limit: Some(1),
        };
        let entry = json!({"id":"entry_A","caller":"other","kind":"capture","reference":"private",
                           "deltaUsdUnits":"-9007199254740993","postedAt":"2026-01-01T00:00:00Z"});
        let page = json!({"entries":[entry],"next":"entry_A"});
        let decode = |body| serde_json::from_value::<WalletHistory>(body);
        let clean = decode(page.clone()).unwrap().checked(&query).unwrap();
        assert_eq!(clean.entries[0].reference, None);
        assert!(decode(json!({"entries":[]})).is_err());
        assert!(decode(json!({"entries":[],"next":null}))
            .unwrap()
            .checked(&query)
            .is_ok());
        for broken in [
            json!({"entries":[entry],"next":"entry_B"}),
            json!({"entries":[entry,entry],"next":null}),
            json!({"entries":[],"next":"entry_A"}),
        ] {
            assert!(decode(broken).unwrap().checked(&query).is_err());
        }
        query.before = Some("entry_A".into());
        assert!(decode(page).unwrap().checked(&query).is_err());
    }
}
