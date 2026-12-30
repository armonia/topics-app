//! Strings measured and cut as JavaScript does: in UTF-16 code units.

use serde_json::Value;
use topics_server_core::js;

/// `s.length`.
pub fn len16(s: &str) -> usize {
    s.chars().map(char::len_utf16).sum()
}

/// `JSON.stringify(value).length`.
pub fn json_len(value: &Value) -> usize {
    len16(&js::stringify(value))
}

/// The first `n` units, without splitting a surrogate pair (`headUnits`).
pub fn head_units(s: &str, n: usize) -> &str {
    let mut used = 0;
    for (at, c) in s.char_indices() {
        used += c.len_utf16();
        if used > n {
            return &s[..at];
        }
    }
    s
}

/// The last `n` units, without splitting a surrogate pair (`tailUnits`).
pub fn tail_units(s: &str, n: usize) -> &str {
    let mut used = 0;
    for (at, c) in s.char_indices().rev() {
        used += c.len_utf16();
        if used > n {
            return &s[at + c.len_utf8()..];
        }
    }
    s
}

/// The byte index of the unit index `n`, rounded down to a character.
pub fn byte_at(s: &str, n: usize) -> usize {
    head_units(s, n).len()
}

pub use topics_server_js::js_trim as trim;

pub use topics_server_js::string_or_undefined as string_of;
