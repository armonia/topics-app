//! The few JavaScript behaviours the intake depends on.

use serde_json::Value;

pub fn truthy(v: &Value) -> bool {
    match v {
        Value::Null => false,
        Value::Bool(b) => *b,
        Value::Number(n) => n.as_f64().is_some_and(|n| n != 0.0),
        Value::String(s) => !s.is_empty(),
        _ => true,
    }
}

/// `typeof v === "string" && v.trim() ? v.trim() : null`.
pub fn trimmed(v: &Value) -> Option<String> {
    v.as_str().map(trim).filter(|s| !s.is_empty()).map(str::to_string)
}

pub fn is_space(c: char) -> bool {
    (c.is_whitespace() && c != '\u{85}') || c == '\u{feff}'
}

/// `String.prototype.trim`.
pub fn trim(s: &str) -> &str {
    s.trim_matches(is_space)
}

/// `s.slice(0, n)`, in UTF-16 units. Half a surrogate pair is dropped: a Rust
/// string cannot hold it.
pub fn slice(s: &str, n: usize) -> &str {
    let mut units = 0;
    for (at, c) in s.char_indices() {
        units += c.len_utf16();
        if units > n {
            return &s[..at];
        }
    }
    s
}

/// `content.slice(0, n)` for a string or an array of blocks.
pub fn slice_value(v: &Value, n: usize) -> Value {
    match v {
        Value::String(s) => Value::from(slice(s, n)),
        Value::Array(a) => Value::Array(a.iter().take(n).cloned().collect()),
        other => other.clone(),
    }
}

/// `String(v)` as a template literal writes it.
pub fn display(v: &Value) -> String {
    match v {
        Value::String(s) => s.clone(),
        Value::Null => "null".into(),
        Value::Bool(b) => b.to_string(),
        Value::Number(n) => topics_server_core::js::number(n.as_f64().unwrap_or(f64::NAN)),
        Value::Array(a) => a.iter().map(|x| if x.is_null() { String::new() } else { display(x) }).collect::<Vec<_>>().join(","),
        Value::Object(_) => "[object Object]".into(),
    }
}

/// `String(v)` where the property may be absent.
pub fn display_opt(v: Option<&Value>) -> String {
    v.map(display).unwrap_or_else(|| "undefined".into())
}

/// `/^\/(\w+)\s*(.*)/`, or without the slash: the word and the rest of its line.
pub fn word_and_rest(s: &str) -> Option<(&str, &str)> {
    let end = s.find(|c: char| !(c.is_ascii_alphanumeric() || c == '_')).unwrap_or(s.len());
    if end == 0 {
        return None;
    }
    let after = s[end..].trim_start_matches(is_space);
    let line = after.find(['\n', '\r', '\u{2028}', '\u{2029}']).unwrap_or(after.len());
    Some((&s[..end], &after[..line]))
}
