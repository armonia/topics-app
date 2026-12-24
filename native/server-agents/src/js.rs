//! The JavaScript rules the answers of Bun follow: key order, numbers, `trim`,
//! truthiness, coercion to string and to number. Parity depends on them.

use serde_json::{Map, Value};

pub use topics_server_core::js::{iso_time, now_ms, number, stringify};

/// A property name JavaScript enumerates first, in ascending order.
fn array_index(key: &str) -> Option<u32> {
    let n: u32 = key.parse().ok()?;
    (n != u32::MAX && n.to_string() == key).then_some(n)
}

/// `Object.entries`: array indices ascending, then the rest as inserted.
pub fn entries(map: &Map<String, Value>) -> Vec<(&String, &Value)> {
    let mut indices: Vec<(u32, &String, &Value)> = map.iter().filter_map(|(k, v)| array_index(k).map(|n| (n, k, v))).collect();
    indices.sort_by_key(|entry| entry.0);
    let mut out: Vec<(&String, &Value)> = indices.into_iter().map(|(_, k, v)| (k, v)).collect();
    out.extend(map.iter().filter(|(k, _)| array_index(k).is_none()));
    out
}

fn write(out: &mut String, value: &Value, depth: usize) {
    let line = |out: &mut String, depth: usize| {
        out.push('\n');
        out.push_str(&"  ".repeat(depth));
    };
    match value {
        Value::Array(items) if !items.is_empty() => {
            out.push('[');
            for (i, item) in items.iter().enumerate() {
                if i > 0 {
                    out.push(',');
                }
                line(out, depth + 1);
                write(out, item, depth + 1);
            }
            line(out, depth);
            out.push(']');
        }
        Value::Object(map) if !map.is_empty() => {
            out.push('{');
            for (i, (key, item)) in entries(map).into_iter().enumerate() {
                if i > 0 {
                    out.push(',');
                }
                line(out, depth + 1);
                out.push_str(&Value::from(key.as_str()).to_string());
                out.push_str(": ");
                write(out, item, depth + 1);
            }
            line(out, depth);
            out.push('}');
        }
        other => out.push_str(&stringify(other)),
    }
}

/// `JSON.stringify(value, null, 2)`.
pub fn stringify_pretty(value: &Value) -> String {
    let mut out = String::new();
    write(&mut out, value, 0);
    out
}

fn is_space(c: char) -> bool {
    (c.is_whitespace() && c != '\u{85}') || c == '\u{feff}'
}

pub fn trim(text: &str) -> &str {
    text.trim_matches(is_space)
}

/// `text.length`.
pub fn length(text: &str) -> usize {
    text.encode_utf16().count()
}

/// `text.slice(0, max)`, never splitting a surrogate pair.
pub fn head(text: &str, max: usize) -> &str {
    let mut units = 0;
    for (at, c) in text.char_indices() {
        units += c.len_utf16();
        if units > max {
            return &text[..at];
        }
    }
    text
}

pub fn truthy(value: Option<&Value>) -> bool {
    match value {
        None | Some(Value::Null) => false,
        Some(Value::Bool(b)) => *b,
        Some(Value::Number(n)) => n.as_f64().is_some_and(|f| f != 0.0),
        Some(Value::String(s)) => !s.is_empty(),
        Some(_) => true,
    }
}

/// `String(value)`; `None` is `undefined`.
pub fn string(value: Option<&Value>) -> String {
    match value {
        None => "undefined".into(),
        Some(Value::Null) => "null".into(),
        Some(Value::String(s)) => s.clone(),
        Some(Value::Bool(b)) => b.to_string(),
        Some(Value::Number(n)) => number(n.as_f64().unwrap_or(f64::NAN)),
        Some(Value::Array(items)) => items
            .iter()
            .map(|item| if item.is_null() { String::new() } else { string(Some(item)) })
            .collect::<Vec<_>>()
            .join(","),
        Some(Value::Object(_)) => "[object Object]".into(),
    }
}

/// `Number(text)`.
pub fn parse_number(text: &str) -> f64 {
    let text = trim(text);
    if text.is_empty() {
        return 0.0;
    }
    for (prefix, radix) in [("0x", 16), ("0X", 16), ("0o", 8), ("0O", 8), ("0b", 2), ("0B", 2)] {
        if let Some(digits) = text.strip_prefix(prefix) {
            return match u64::from_str_radix(digits, radix) {
                Ok(n) if !digits.starts_with('+') => n as f64,
                _ => f64::NAN,
            };
        }
    }
    match text {
        "Infinity" | "+Infinity" => f64::INFINITY,
        "-Infinity" => f64::NEG_INFINITY,
        _ if text.chars().all(|c| c.is_ascii_digit() || "+-.eE".contains(c)) => text.parse().unwrap_or(f64::NAN),
        _ => f64::NAN,
    }
}

/// `Number(value)`; `None` is `undefined`.
pub fn to_number(value: Option<&Value>) -> f64 {
    match value {
        None => f64::NAN,
        Some(Value::Null) => 0.0,
        Some(Value::Bool(b)) => f64::from(u8::from(*b)),
        Some(Value::Number(n)) => n.as_f64().unwrap_or(f64::NAN),
        Some(Value::String(s)) => parse_number(s),
        Some(Value::Object(_)) => f64::NAN,
        Some(array) => parse_number(&string(Some(array))),
    }
}

/// A JSON number that prints as JavaScript would print `value`.
pub fn value(value: f64) -> Value {
    serde_json::Number::from_f64(value).map_or(Value::Null, Value::Number)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn prints_as_json_stringify_does() {
        let v = json!({ "b": 1.0, "1001": [], "2": {}, "a": 1.5e-7, "big": 1e21, "neg": -0.001 });
        assert_eq!(stringify(&v), r#"{"2":{},"1001":[],"b":1,"a":1.5e-7,"big":1e+21,"neg":-0.001}"#);
        assert_eq!(stringify_pretty(&json!({ "a": [1], "b": {} })), "{\n  \"a\": [\n    1\n  ],\n  \"b\": {}\n}");
    }

    #[test]
    fn coerces_as_javascript_does() {
        assert_eq!(parse_number(""), 0.0);
        assert!(parse_number("inf").is_nan());
        assert_eq!(parse_number(" 0x10 "), 16.0);
        assert_eq!(string(Some(&json!([1, null, "a"]))), "1,,a");
        assert_eq!(head("a\u{1F552}b", 2), "a");
        assert_eq!(trim("\u{feff} a \u{85}"), "a \u{85}");
    }
}
