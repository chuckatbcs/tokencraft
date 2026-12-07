//! ID minting, validation, and the [`define_id!`] macro. Concrete entity ID types live in
//! the `ids` crate.
//!
//! Generated IDs use a type prefix and a lowercase Crockford Base32 suffix.

use rand::{rngs::OsRng, RngCore};
use std::fmt;

const CROCKFORD: &[u8] = b"0123456789abcdefghjkmnpqrstvwxyz";

/// Mint an opaque ID from 128 bits of operating-system randomness.
pub fn mint(prefix: &str) -> String {
    let mut bytes = [0; 16];
    OsRng.fill_bytes(&mut bytes);
    encode(prefix, u128::from_be_bytes(bytes))
}

/// Encode an existing 128-bit identifier without minting a new identity.
pub fn encode(prefix: &str, bits: u128) -> String {
    format!(
        "{prefix}_{}",
        ulid::Ulid::from(bits).to_string().to_ascii_lowercase()
    )
}

/// Encode an existing canonical UUID with a Crockford prefix.
pub fn encode_uuid(prefix: &str, uuid: &str) -> Option<String> {
    if uuid.len() != 36 {
        return None;
    }
    let mut bits = 0_u128;
    for (index, byte) in uuid.bytes().enumerate() {
        if matches!(index, 8 | 13 | 18 | 23) {
            if byte != b'-' {
                return None;
            }
        } else {
            bits = (bits << 4) | u128::from(char::from(byte).to_digit(16)?);
        }
    }
    Some(encode(prefix, bits))
}

/// Check the canonical lowercase encoding of a 128-bit identifier.
pub fn is_crockford_id(value: &str, prefix: &str) -> bool {
    value.split_once('_').is_some_and(|(head, suffix)| {
        head == prefix
            && suffix.len() == 26
            && suffix.as_bytes()[0] <= b'7'
            && suffix.bytes().all(|byte| CROCKFORD.contains(&byte))
    })
}

/// Error parsing a prefixed id from an untrusted string.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ParseIdError {
    /// The string didn't start with `{prefix}_`.
    WrongPrefix { expected: &'static str, got: String },
    /// The part after the prefix wasn't a 26-character ID suffix.
    BadUlid { got: String },
}

impl fmt::Display for ParseIdError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::WrongPrefix { expected, got } => {
                write!(f, "expected id with prefix '{expected}_', got '{got}'")
            }
            Self::BadUlid { got } => write!(f, "id '{got}' does not end in a 26-character ID suffix"),
        }
    }
}

impl std::error::Error for ParseIdError {}

/// Validate the historically accepted shape for IDs already issued by TokenCraft.
pub fn validate(s: &str, prefix: &'static str) -> Result<(), ParseIdError> {
    let rest = s
        .strip_prefix(prefix)
        .and_then(|r| r.strip_prefix('_'))
        .ok_or_else(|| ParseIdError::WrongPrefix {
            expected: prefix,
            got: s.to_string(),
        })?;

    if rest.len() != 26 || !rest.bytes().all(|b| b.is_ascii_alphanumeric()) {
        return Err(ParseIdError::BadUlid { got: s.to_string() });
    }
    Ok(())
}

/// Define a strongly-typed id newtype: `define_id!(pub struct UserId => "user");`.
///
/// The generated type is a transparent newtype over `String` that:
///   - `generate()`s a fresh random ID,
///   - parses/validates via `FromStr`,
///   - `Display`s / `Serialize`s as the bare string,
///   - is a sqlx `Type` (TEXT) so it drops straight into `query_as!` column overrides
///     (`SELECT id AS "id: UserId"`) and parameter binds.
///
/// `serde` and `sqlx` must be dependencies of the crate that invokes this macro (the `ids` crate).
#[macro_export]
macro_rules! define_id {
  ($(#[$doc:meta])* $vis:vis struct $name:ident => $prefix:literal $(, legacy $legacy:literal)?) => {
    $(#[$doc])*
    #[derive(
      Clone, PartialEq, Eq, PartialOrd, Ord, Hash,
      ::serde::Serialize, ::serde::Deserialize, ::sqlx::Type,
    )]
    #[serde(transparent)]
    #[sqlx(transparent)]
    $vis struct $name(String);

    impl $name {
      /// The id prefix (e.g. `user`).
      pub const PREFIX: &'static str = $prefix;

      /// Generate a fresh random ID.
      pub fn generate() -> Self {
        Self($crate::mint($prefix))
      }

      /// Borrow the underlying string.
      pub fn as_str(&self) -> &str {
        &self.0
      }

      /// Consume into the underlying string.
      pub fn into_string(self) -> String {
        self.0
      }

      /// Wrap a string already known to be valid (e.g. one just read from the database).
      /// Skips validation — use [`std::str::FromStr`] for untrusted input.
      pub fn from_trusted(s: impl Into<String>) -> Self {
        Self(s.into())
      }
    }

    impl ::std::str::FromStr for $name {
      type Err = $crate::ParseIdError;
      fn from_str(s: &str) -> ::std::result::Result<Self, Self::Err> {
        $(
          if $crate::validate(s, $legacy).is_ok() {
            return Ok(Self(s.to_string()));
          }
        )?
        $crate::validate(s, $prefix)?;
        Ok(Self(s.to_string()))
      }
    }

    impl ::std::fmt::Display for $name {
      fn fmt(&self, f: &mut ::std::fmt::Formatter<'_>) -> ::std::fmt::Result {
        f.write_str(&self.0)
      }
    }

    impl ::std::fmt::Debug for $name {
      fn fmt(&self, f: &mut ::std::fmt::Formatter<'_>) -> ::std::fmt::Result {
        write!(f, concat!(stringify!($name), "({})"), &self.0)
      }
    }

    impl ::std::convert::AsRef<str> for $name {
      fn as_ref(&self) -> &str {
        &self.0
      }
    }
  };
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn mint_uses_the_full_crockford_range() {
        let ids: std::collections::HashSet<_> = (0..128).map(|_| mint("usr")).collect();
        assert_eq!(ids.len(), 128);
        assert!(ids.iter().all(|id| is_crockford_id(id, "usr")));
        assert!(ids.iter().any(|id| id.as_bytes()[4] > b'0'));
    }

    #[test]
    fn canonical_crockford_rejects_ambiguous_characters_and_overflow() {
        assert!(is_crockford_id("usr_7zzzzzzzzzzzzzzzzzzzzzzzzz", "usr"));
        assert!(!is_crockford_id("usr_8zzzzzzzzzzzzzzzzzzzzzzzzz", "usr"));
        assert!(!is_crockford_id("usr_0ooooooooooooooooooooooooo", "usr"));
    }

    #[test]
    fn validate_rejects_wrong_prefix() {
        let id = mint("acct");
        assert!(matches!(
            validate(&id, "user"),
            Err(ParseIdError::WrongPrefix { .. })
        ));
    }

    #[test]
    fn validate_rejects_bad_ulid() {
        assert!(matches!(
            validate("user_short", "user"),
            Err(ParseIdError::BadUlid { .. })
        ));
        assert!(matches!(
            validate("user_", "user"),
            Err(ParseIdError::BadUlid { .. })
        ));
    }
}

#[cfg(test)]
mod craft_id_vectors {
    use super::encode_uuid;

    #[test]
    fn encodes_bingos_uuid_vector() {
        assert_eq!(
            encode_uuid("usr", "550e8400-e29b-41d4-a716-446655440000").as_deref(),
            Some("usr_2n1t201rmv87aae5j4csam8000"),
        );
        assert_eq!(
            encode_uuid("usr", "550e8400-e29b-41d4-a716-44665544000-"),
            None
        );
    }
}
