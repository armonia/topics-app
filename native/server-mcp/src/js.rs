//! What JavaScript does to a value of unknown shape, as the Bun handlers rely on it.

use serde_json::Value;
pub use topics_server_core::js::{number, stringify};

/// `v[key]` when `v` is an object (arrays and primitives have no such field).
pub fn field<'a>(v: &'a Value, key: &str) -> Option<&'a Value> {
    v.as_object().and_then(|o| o.get(key))
}

/// `v.a ?? …`: absent and `null` are the same.
pub fn some<'a>(v: &'a Value, key: &str) -> Option<&'a Value> {
    field(v, key).filter(|x| !x.is_null())
}

/// `typeof v.key === "string"`.
pub fn string<'a>(v: &'a Value, key: &str) -> Option<&'a str> {
    field(v, key).and_then(Value::as_str)
}

/// A string that is also truthy (not empty).
pub fn filled<'a>(v: &'a Value, key: &str) -> Option<&'a str> {
    string(v, key).filter(|s| !s.is_empty())
}

pub fn array<'a>(v: &'a Value, key: &str) -> Option<&'a Vec<Value>> {
    field(v, key).and_then(Value::as_array)
}

pub fn num(v: &Value, key: &str) -> Option<f64> {
    field(v, key).and_then(Value::as_f64)
}

pub fn truthy(v: Option<&Value>) -> bool {
    match v {
        None | Some(Value::Null) => false,
        Some(Value::Bool(b)) => *b,
        Some(Value::Number(n)) => n.as_f64().is_some_and(|n| n != 0.0),
        Some(Value::String(s)) => !s.is_empty(),
        Some(_) => true,
    }
}

/// `String(v)`; `None` is `undefined`.
pub fn text(v: Option<&Value>) -> String {
    match v {
        None => "undefined".into(),
        Some(Value::Null) => "null".into(),
        Some(Value::Bool(b)) => b.to_string(),
        Some(Value::Number(n)) => number_text(n.as_f64().unwrap_or(f64::NAN)),
        Some(Value::String(s)) => s.clone(),
        Some(Value::Array(a)) => a.iter().map(|x| if x.is_null() { String::new() } else { text(Some(x)) }).collect::<Vec<_>>().join(","),
        Some(Value::Object(_)) => "[object Object]".into(),
    }
}

pub fn number_text(n: f64) -> String {
    if n.is_nan() {
        "NaN".into()
    } else if n.is_infinite() {
        if n > 0.0 { "Infinity".into() } else { "-Infinity".into() }
    } else {
        number(n)
    }
}

/// `${v.key ?? fallback}`.
pub fn or(v: &Value, key: &str, fallback: &str) -> String {
    some(v, key).map_or_else(|| fallback.to_string(), |x| text(Some(x)))
}

/// A number as a JSON value, integral ones without a fraction.
pub fn value_of(n: f64) -> Value {
    if n.fract() == 0.0 && n.abs() < 9e15 {
        Value::from(n as i64)
    } else {
        Value::from(n)
    }
}

/// `s.length` (UTF-16 units).
pub fn len(s: &str) -> usize {
    s.encode_utf16().count()
}

/// `s.slice(0, n)` in UTF-16 units. A pair cut in half becomes U+FFFD, which is
/// what reaches the wire from Bun too.
pub fn head(s: &str, n: usize) -> String {
    if s.len() <= n {
        return s.to_string();
    }
    String::from_utf16_lossy(&s.encode_utf16().take(n).collect::<Vec<_>>())
}

/// `s.slice(-n)`.
pub fn tail(s: &str, n: usize) -> String {
    let total = len(s);
    if total <= n {
        return s.to_string();
    }
    String::from_utf16_lossy(&s.encode_utf16().skip(total - n).collect::<Vec<_>>())
}

/// What `String.prototype.trim` removes.
pub fn is_space(c: char) -> bool {
    (c.is_whitespace() && c != '\u{85}') || c == '\u{feff}'
}

pub fn trim(s: &str) -> &str {
    s.trim_matches(is_space)
}

/// `s.replace(/\s+/g, " ").trim()`.
pub fn squash(s: &str) -> String {
    s.split(is_space).filter(|p| !p.is_empty()).collect::<Vec<_>>().join(" ")
}

/// `encodeURIComponent`.
pub fn encode(s: &str) -> String {
    let mut out = String::with_capacity(s.len());
    for b in s.bytes() {
        if b.is_ascii_alphanumeric() || b"-_.!~*'()".contains(&b) {
            out.push(b as char);
        } else {
            out.push_str(&format!("%{b:02X}"));
        }
    }
    out
}

/// `new URLSearchParams(pairs).toString()`.
pub fn query(pairs: &[(&str, String)]) -> String {
    let mut q = url::form_urlencoded::Serializer::new(String::new());
    for (k, v) in pairs {
        q.append_pair(k, v);
    }
    q.finish()
}

/// `JSON.stringify(v, null, 2)`.
pub fn pretty(v: &Value) -> String {
    let mut out = String::new();
    indent(v, 0, &mut out);
    out
}

fn indent(v: &Value, depth: usize, out: &mut String) {
    let pad = |d: usize| "  ".repeat(d);
    match v {
        Value::Array(a) if !a.is_empty() => {
            out.push('[');
            for (i, x) in a.iter().enumerate() {
                if i > 0 {
                    out.push(',');
                }
                out.push('\n');
                out.push_str(&pad(depth + 1));
                indent(x, depth + 1, out);
            }
            out.push('\n');
            out.push_str(&pad(depth));
            out.push(']');
        }
        Value::Object(o) if !o.is_empty() => {
            // The key order of `stringify`: integer-like keys first.
            let index = |k: &str| k.parse::<u32>().ok().filter(|n| n.to_string() == k && *n != u32::MAX);
            let mut keys: Vec<&String> = o.keys().collect();
            keys.sort_by_key(|k| index(k).map_or((1, 0), |n| (0, n)));
            out.push('{');
            for (i, k) in keys.into_iter().enumerate() {
                if i > 0 {
                    out.push(',');
                }
                out.push('\n');
                out.push_str(&pad(depth + 1));
                out.push_str(&stringify(&Value::from(k.as_str())));
                out.push_str(": ");
                if let Some(x) = o.get(k) {
                    indent(x, depth + 1, out);
                }
            }
            out.push('\n');
            out.push_str(&pad(depth));
            out.push('}');
        }
        other => out.push_str(&stringify(other)),
    }
}
