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


pub use topics_server_js::js_trim as trim;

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

pub use topics_server_js::truthy_opt as truthy;

pub use topics_server_js::string_or_undefined as string;

pub use topics_server_js::string_to_number as parse_number;

pub use topics_server_js::to_number;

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
