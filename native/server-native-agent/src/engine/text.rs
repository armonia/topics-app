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

/// `String.prototype.trim`.
pub fn trim(s: &str) -> &str {
    s.trim_matches(|c: char| (c.is_whitespace() && c != '\u{85}') || c == '\u{feff}')
}

/// `String(value)` for what a JSON value can be; `None` is `undefined`.
pub fn string_of(value: Option<&Value>) -> String {
    match value {
        None => "undefined".into(),
        Some(Value::Null) => "null".into(),
        Some(Value::Bool(b)) => b.to_string(),
        Some(Value::Number(n)) => js::number(n.as_f64().unwrap_or(f64::NAN)),
        Some(Value::String(s)) => s.clone(),
        Some(Value::Array(items)) => items
            .iter()
            .map(|v| if v.is_null() { String::new() } else { string_of(Some(v)) })
            .collect::<Vec<_>>()
            .join(","),
        Some(Value::Object(_)) => "[object Object]".into(),
    }
}
