//! `blank-text.ts`: the API refuses a text block with nothing visible in it,
//! by Python's `isspace()` and more, which `trim()` does not cover.

use std::sync::OnceLock;

use regex::Regex;

/// Would the API refuse this text as empty?
pub fn is_blank_for_api(text: &str) -> bool {
    static VISIBLE: OnceLock<Option<Regex>> = OnceLock::new();
    VISIBLE
        .get_or_init(|| Regex::new(r"[^\p{White_Space}\p{Cc}\p{Cf}]").ok())
        .as_ref()
        .map_or_else(|| text.trim().is_empty(), |visible| !visible.is_match(text))
}
