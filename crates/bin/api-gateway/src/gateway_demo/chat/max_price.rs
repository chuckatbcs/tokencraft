use chrono::{DateTime, Utc};
use serde::{Deserialize, Deserializer, Serialize, Serializer, de::Error};
use utoipa::ToSchema;

use super::super::catalog::{Catalog, MAX_RATE, Offer, Pricing};

const NANOS_PER_THOUSAND_PER_DOLLAR_PER_MILLION: u64 = 1_000_000;

#[derive(Clone, Copy, Debug, PartialEq, Eq, Deserialize, Serialize, ToSchema)]
#[serde(try_from = "CeilingFields")]
#[schema(as = ChatMaxPrice)]
pub(in crate::gateway_demo) struct MaxPrice {
    /// Maximum prompt price in USD per million tokens, inclusive.
    #[serde(skip_serializing_if = "Option::is_none")]
    #[schema(value_type = ChatUnitRateCeiling, required = false)]
    prompt: Option<UnitRate>,
    /// Maximum completion price in USD per million tokens, inclusive.
    #[serde(skip_serializing_if = "Option::is_none")]
    #[schema(value_type = ChatUnitRateCeiling, required = false)]
    completion: Option<UnitRate>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct CeilingFields {
    #[serde(default, deserialize_with = "present_rate")]
    prompt: Option<UnitRate>,
    #[serde(default, deserialize_with = "present_rate")]
    completion: Option<UnitRate>,
}

fn present_rate<'de, D: Deserializer<'de>>(d: D) -> Result<Option<UnitRate>, D::Error> {
    UnitRate::deserialize(d).map(Some)
}

pub(super) fn present<'de, D: Deserializer<'de>>(d: D) -> Result<Option<MaxPrice>, D::Error> {
    MaxPrice::deserialize(d).map(Some)
}

impl TryFrom<CeilingFields> for MaxPrice {
    type Error = &'static str;

    fn try_from(fields: CeilingFields) -> Result<Self, Self::Error> {
        let CeilingFields { prompt, completion } = fields;
        if prompt.is_none() && completion.is_none() {
            return Err("supply a prompt or completion unit price ceiling");
        }
        Ok(Self { prompt, completion })
    }
}

impl MaxPrice {
    pub(in crate::gateway_demo) fn allows(self, pricing: &Pricing) -> bool {
        let Pricing::Text {
            usd_nanos_per_1000_input_tokens: input,
            usd_nanos_per_1000_output_tokens: output,
        } = pricing else { return false };
        self.prompt.is_none_or(|rate| *input <= rate.0)
            && self.completion.is_none_or(|rate| *output <= rate.0)
    }

    pub(in crate::gateway_demo) fn allows_current(self, catalog: &Catalog, offer: &Offer, now: DateTime<Utc>) -> bool {
        !catalog.expired_offer(&offer.id, now) && self.allows(&offer.pricing)
    }
}

/// Internal scale matches the catalog's nano-USD rate per thousand tokens exactly.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
struct UnitRate(i64);

#[derive(Deserialize)]
#[serde(untagged)]
enum ChatUnitRateCeiling {
    Text(String),
    Number(serde_json::Number),
}

impl ToSchema for ChatUnitRateCeiling {}

impl utoipa::PartialSchema for ChatUnitRateCeiling {
    fn schema() -> utoipa::openapi::RefOr<utoipa::openapi::schema::Schema> {
        use utoipa::openapi::schema::{ObjectBuilder, OneOfBuilder, Type};
        OneOfBuilder::new()
            .description(Some("Plain decimal USD per million tokens, from 0 to 1000 with up to six fractional digits."))
            .item(ObjectBuilder::new().schema_type(Type::String)
                .pattern(Some(r"^(?:(?:0|[1-9][0-9]{0,2})(?:\.[0-9]{1,6})?|1000(?:\.0{1,6})?)$")))
            .item(ObjectBuilder::new().schema_type(Type::Number)
                .minimum(Some(0)).maximum(Some(1000)).multiple_of(Some(0.000001)))
            .into()
    }
}

impl UnitRate {
    fn parse(text: &str) -> Option<Self> {
        let (whole, fraction) = text.split_once('.').unwrap_or((text, ""));
        if whole.is_empty() || whole.len() > 4 || (whole.len() > 1 && whole.starts_with('0'))
            || !whole.bytes().all(|c| c.is_ascii_digit()) || fraction.len() > 6
            || !fraction.bytes().all(|c| c.is_ascii_digit()) || text.ends_with('.')
        {
            return None;
        }
        let whole = whole.parse::<u64>().ok()?;
        let decimals = fraction.parse::<u64>().unwrap_or(0);
        let scaled = whole * NANOS_PER_THOUSAND_PER_DOLLAR_PER_MILLION
            + decimals * 10u64.pow(6 - fraction.len() as u32);
        (scaled <= MAX_RATE as u64).then_some(Self(scaled as i64))
    }
}

impl<'de> Deserialize<'de> for UnitRate {
    fn deserialize<D: Deserializer<'de>>(d: D) -> Result<Self, D::Error> {
        let text = match ChatUnitRateCeiling::deserialize(d)? {
            ChatUnitRateCeiling::Text(text) => text,
            ChatUnitRateCeiling::Number(number) => number.to_string(),
        };
        Self::parse(&text).ok_or_else(|| D::Error::custom(
            "use plain decimal USD per million tokens, from 0 to 1000 with at most six fractional digits",
        ))
    }
}

impl Serialize for UnitRate {
    fn serialize<S: Serializer>(&self, s: S) -> Result<S::Ok, S::Error> {
        let amount = self.0 as u64;
        let whole = amount / NANOS_PER_THOUSAND_PER_DOLLAR_PER_MILLION;
        let fraction = amount % NANOS_PER_THOUSAND_PER_DOLLAR_PER_MILLION;
        if fraction == 0 {
            return s.serialize_str(&whole.to_string());
        }
        let decimal = format!("{whole}.{fraction:06}");
        s.serialize_str(decimal.trim_end_matches('0'))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn accepts_exact_inclusive_bounds_and_canonicalizes_rates() {
        let price: MaxPrice = serde_json::from_str(r#"{"prompt":0.000001,"completion":"1000.000000"}"#).unwrap();
        assert_eq!(serde_json::to_string(&price).unwrap(), r#"{"prompt":"0.000001","completion":"1000"}"#);
        assert_eq!(serde_json::from_value::<MaxPrice>(serde_json::json!({"prompt":"0.000001","completion":1000})).unwrap(), price);
        assert!(price.allows(&Pricing::Text {
            usd_nanos_per_1000_input_tokens: 1, usd_nanos_per_1000_output_tokens: MAX_RATE,
        }));
        assert!(!price.allows(&Pricing::Text {
            usd_nanos_per_1000_input_tokens: 2, usd_nanos_per_1000_output_tokens: MAX_RATE,
        }));
    }

    #[test]
    fn rejects_invalid_fields_and_precision_without_rounding() {
        for invalid in [
            r#"{}"#, r#"{"prompt":null}"#, r#"{"request":0}"#, r#"{"prompt":-1}"#, r#"{"prompt":"-0"}"#,
            r#"{"prompt":0.0000001}"#, r#"{"prompt":1e-6}"#, r#"{"prompt":"1e-6"}"#,
            r#"{"prompt":1000.000001}"#, r#"{"prompt":"01.0"}"#, r#"{"prompt":"1."}"#,
        ] {
            assert!(serde_json::from_str::<MaxPrice>(invalid).is_err(), "accepted: {invalid}");
        }
        let zero: MaxPrice = serde_json::from_str(r#"{"prompt":0}"#).unwrap();
        assert!(zero.allows(&Pricing::Text {
            usd_nanos_per_1000_input_tokens: 0, usd_nanos_per_1000_output_tokens: MAX_RATE,
        }));
    }
}
