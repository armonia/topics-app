//! A person's row steered into a running turn (`server/lib/steered-row.ts`):
//! every read of "what did the person write last" skips it.

/// SQL condition on `messages` rows.
pub const NOT_STEERED_ROW: &str = r#"NOT (role = 'user' AND typeof(blocks) = 'text' AND blocks LIKE '%"kind":"steered"%')"#;
