use chrono::{DateTime, SecondsFormat, Utc};
use chrono_tz::Tz;

use super::graph::{Binding, Node, Output, Value};

enum Format {
    Rfc3339,
    Date,
    UnixSeconds,
}

pub(super) struct Clock {
    zone: Tz,
    format: Format,
}

impl Clock {
    pub(super) fn from_node(node: &Node) -> Result<Self, &'static str> {
        if node
            .settings
            .keys()
            .any(|name| !matches!(name.as_str(), "timezone" | "format"))
        {
            return Err("Date and time only accepts timezone and format.");
        }
        let fixed_text = |name: &str| match node.settings.get(name) {
            None => Ok(None),
            Some(Binding::Fixed {
                value: Value::Text(value),
            }) => Ok(Some(value.as_str())),
            _ => Err("Date and time settings use fixed text."),
        };
        let zone = fixed_text("timezone")?
            .unwrap_or("UTC")
            .parse()
            .map_err(|_| "Choose a valid IANA time zone, such as UTC or America/Chicago.")?;
        let format = match fixed_text("format")?.unwrap_or("rfc3339") {
            "rfc3339" => Format::Rfc3339,
            "date" => Format::Date,
            "unix_seconds" => Format::UnixSeconds,
            _ => return Err("Choose rfc3339, date, or unix_seconds for the date and time format."),
        };
        Ok(Self { zone, format })
    }

    pub(super) fn output(&self, admitted_at: DateTime<Utc>) -> Output {
        let localized = admitted_at.with_timezone(&self.zone);
        let text = match self.format {
            Format::Rfc3339 => localized.to_rfc3339_opts(SecondsFormat::Secs, true),
            Format::Date => localized.date_naive().to_string(),
            Format::UnixSeconds => admitted_at.timestamp().to_string(),
        };
        Output::Text { text }
    }
}

#[cfg(test)]
mod tests {
    use chrono::TimeZone;
    use serde_json::json;

    use super::*;

    fn time(settings: serde_json::Value) -> Clock {
        let node = serde_json::from_value(json!({
            "id":"clock", "title":"Clock", "kind":"date_time", "model":"", "max_usd_nanos":0, "settings":settings,
        })).unwrap();
        Clock::from_node(&node).unwrap()
    }

    #[test]
    fn timestamp_uses_admission_instant_and_iana_dst_rules() {
        let clock = time(json!({"timezone":{"source":"fixed","value":"America/Chicago"}}));
        for (month, expected) in [
            (1, "2026-01-01T12:00:00-06:00"),
            (7, "2026-07-01T13:00:00-05:00"),
        ] {
            let instant = Utc
                .with_ymd_and_hms(2026, month, 1, 18, 0, 0)
                .single()
                .unwrap();
            assert_eq!(
                clock.output(instant).value(),
                Some(Value::Text(expected.into()))
            );
        }
        let midnight = Utc.with_ymd_and_hms(2026, 7, 1, 1, 0, 0).single().unwrap();
        let local_date = time(
            json!({"timezone":{"source":"fixed","value":"America/Chicago"},
            "format":{"source":"fixed","value":"date"}}),
        );
        assert_eq!(
            local_date.output(midnight).value(),
            Some(Value::Text("2026-06-30".into()))
        );
        assert_eq!(
            time(json!({})).output(midnight).value(),
            Some(Value::Text("2026-07-01T01:00:00Z".into()))
        );
    }
}
