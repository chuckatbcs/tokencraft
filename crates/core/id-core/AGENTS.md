# ID primitives

This crate owns ID minting, parsing, and the `define_id!` macro. Define concrete entity types in the [ids crate](../ids/AGENTS.md).

- Mint IDs as `{prefix}_{crockford}` with a 26-character lowercase Crockford Base32 suffix from operating-system randomness. Use an explicit timestamp or sequence for chronological ordering.
- The current parser checks the exact prefix, separator, and a 26-character ASCII alphanumeric suffix. Changes to those checks can affect IDs already accepted by callers.
- Preserve the generated newtypes' transparent Serde and SQLx representations. The invoking crate provides `serde` and `sqlx`. Use `$crate` for helpers owned by `id_core`.
- Keep `FromStr` as the validating path and `from_trusted` as the wrapper for already validated or internally generated values. Serde deserialization and SQLx decoding provide the transparent representation without invoking `FromStr`. Use `is_crockford_id` to check canonical encoding.
- Exercise macro changes in both crates with `cargo test --locked -p id_core -p ids`. Cover generation, parsing, and representation when they are affected.
