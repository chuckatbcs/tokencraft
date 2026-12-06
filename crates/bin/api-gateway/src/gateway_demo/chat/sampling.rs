use serde::{Deserialize, Deserializer, Serialize, Serializer, de::Error};
use serde_json::{Number, value::RawValue};
use utoipa::ToSchema;

const SCALE: i32 = 1_000_000;

/// Exact signed sampling control at one-millionth precision.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(in crate::gateway_demo) struct SamplingPenalty(i32);

impl SamplingPenalty {
    fn parse(raw: &str) -> Option<Self> {
        let (negative, number) = raw.strip_prefix('-').map_or((false, raw), |value| (true, value));
        let (mantissa, exponent) = match number.split_once(['e', 'E']) {
            Some((mantissa, exponent)) => (mantissa, exponent.parse::<i32>().ok()?),
            None => (number, 0),
        };
        let (whole, fraction) = mantissa.split_once('.').unwrap_or((mantissa, ""));
        let digits = format!("{whole}{fraction}");
        let significant = digits.trim_start_matches('0');
        if significant.is_empty() {
            return Some(Self(0));
        }
        let digits = significant.trim_end_matches('0');
        let shift = exponent.checked_add(6)?.checked_sub(fraction.len().try_into().ok()?)?
            .checked_add((significant.len() - digits.len()).try_into().ok()?)?;
        if shift < 0 || digits.len() + shift as usize > 7 {
            return None;
        }
        let scaled = digits.parse::<i32>().ok()? * 10i32.pow(shift as u32);
        (scaled <= 2 * SCALE).then_some(Self(if negative { -scaled } else { scaled }))
    }
}

impl<'de> Deserialize<'de> for SamplingPenalty {
    fn deserialize<D: Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        let value = Box::<RawValue>::deserialize(deserializer)?;
        let value = value.get();
        value.as_bytes().first().filter(|&&first| first == b'-' || first.is_ascii_digit())
            .and_then(|_| Self::parse(value))
            .ok_or_else(|| D::Error::custom("sampling penalties must be numbers from -2 to 2 accurate to six decimal places"))
    }
}

impl Serialize for SamplingPenalty {
    fn serialize<S: Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
        // Keep a JSON number, including when a snapshot is round-tripped through JSONB.
        let number: Number = self.to_string().parse().map_err(serde::ser::Error::custom)?;
        number.serialize(serializer)
    }
}

impl std::fmt::Display for SamplingPenalty {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        let amount = self.0.abs();
        let sign = if self.0 < 0 { "-" } else { "" };
        write!(f, "{sign}{}.{:06}", amount / SCALE, amount % SCALE)
    }
}

impl ToSchema for SamplingPenalty {}

impl utoipa::PartialSchema for SamplingPenalty {
    fn schema() -> utoipa::openapi::RefOr<utoipa::openapi::schema::Schema> {
        use utoipa::openapi::schema::{ObjectBuilder, Type};
        ObjectBuilder::new().schema_type(Type::Number)
            .minimum(Some(-2)).maximum(Some(2)).multiple_of(Some(0.000001)).into()
    }
}

pub(in crate::gateway_demo) fn present<'de, D: Deserializer<'de>, T: Deserialize<'de>>(d: D) -> Result<Option<T>, D::Error> {
    T::deserialize(d).map(Some)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn sampling_penalties_parse_and_round_trip_without_rounding() {
        for (raw, scaled) in [("0", 0), ("-0.0", 0), ("1e-6", 1), ("-2.0000000", -2_000_000), ("0.123456", 123456)] {
            let value: SamplingPenalty = serde_json::from_str(raw).unwrap();
            assert_eq!(value, SamplingPenalty(scaled));
            assert_eq!(serde_json::from_value::<SamplingPenalty>(serde_json::to_value(value).unwrap()).unwrap(), value);
        }
        for invalid in [
            r#""0""#, "true", "2.00000000000000001", "-2.01", "0.0000001", "1e-1000",
            "10000000", r#"{"$serde_json::private::Number":"1"}"#,
        ] {
            assert!(serde_json::from_str::<SamplingPenalty>(invalid).is_err(), "accepted {invalid}");
        }
    }
}
