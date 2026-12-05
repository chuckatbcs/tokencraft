use crate::auth::account_api_key_suffix;
use crate::middleware::api_caller::PROJECT_KEY_PREFIX;

pub(super) fn model_label(value: Option<&str>) -> Option<&str> {
    metadata_label(value, 160).filter(|value| {
        value.bytes().all(|byte| {
            byte.is_ascii_alphanumeric() || matches!(byte, b'_' | b'-' | b'.' | b':' | b'/')
        })
    })
}

pub(super) fn provider_label(value: Option<&str>) -> Option<&str> {
    metadata_label(value, 120).filter(|value| {
        value.bytes().all(|byte| {
            byte.is_ascii_alphanumeric()
                || matches!(
                    byte,
                    b' ' | b'_' | b'-' | b'.' | b'&' | b'(' | b')' | b'+' | b'/'
                )
        })
    })
}

fn metadata_label(value: Option<&str>, limit: usize) -> Option<&str> {
    let value = value?.trim();
    (!value.is_empty()
        && value.len() <= limit
        && !value.contains("//")
        && !resembles_credential(value))
    .then_some(value)
}

pub(super) fn resembles_credential(value: &str) -> bool {
    value.starts_with("sk-")
        || account_api_key_suffix(value).is_some()
        || value.starts_with(PROJECT_KEY_PREFIX)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn omits_account_keys_from_upstream_labels() {
        for value in ["tokencraft_api_fixture", "foundation_api_fixture"] {
            assert_eq!(model_label(Some(value)), None);
            assert_eq!(provider_label(Some(value)), None);
        }
    }
}
