//! The JavaScript semantics the ported handlers rely on.

use serde_json::Value;

/// `if (v)`.
pub fn truthy(v: &Value) -> bool {
    match v {
        Value::Null => false,
        Value::Bool(b) => *b,
        Value::Number(n) => n.as_f64().is_some_and(|n| n != 0.0),
        Value::String(s) => !s.is_empty(),
        _ => true,
    }
}

/// `String(v)`.
pub fn string(v: &Value) -> String {
    match v {
        Value::Null => "null".into(),
        Value::Bool(b) => b.to_string(),
        Value::Number(n) => topics_server_core::js::number(n.as_f64().unwrap_or(f64::NAN)),
        Value::String(s) => s.clone(),
        Value::Array(a) => a.iter().map(|x| if x.is_null() { String::new() } else { string(x) }).collect::<Vec<_>>().join(","),
        Value::Object(_) => "[object Object]".into(),
    }
}

/// `s.trim()`: the white space and line terminators of ECMAScript.
pub fn trim(s: &str) -> &str {
    s.trim_matches(|c: char| (c.is_whitespace() && c != '\u{85}') || c == '\u{feff}')
}

/// `s.slice(0, units)`, counted in UTF-16 units. A split surrogate pair becomes U+FFFD.
pub fn head(s: &str, units: usize) -> String {
    let wide: Vec<u16> = s.encode_utf16().take(units).collect();
    String::from_utf16_lossy(&wide)
}

/// `Object.entries(v)`: integer-like keys first in numeric order.
pub fn entries(v: &Value) -> Vec<(String, Value)> {
    match v {
        Value::Object(map) => {
            let index = |k: &str| k.parse::<u32>().ok().filter(|n| *n != u32::MAX && n.to_string() == k);
            let mut numbered: Vec<_> = map.iter().filter_map(|(k, v)| Some((index(k)?, k.clone(), v.clone()))).collect();
            numbered.sort_by_key(|e| e.0);
            numbered
                .into_iter()
                .map(|(_, k, v)| (k, v))
                .chain(map.iter().filter(|(k, _)| index(k).is_none()).map(|(k, v)| (k.clone(), v.clone())))
                .collect()
        }
        Value::Array(items) => items.iter().enumerate().map(|(i, v)| (i.to_string(), v.clone())).collect(),
        Value::String(s) => s.chars().enumerate().map(|(i, c)| (i.to_string(), Value::from(c.to_string()))).collect(),
        _ => Vec::new(),
    }
}

/// `decodeURIComponent`. `None` where JavaScript throws `URIError`.
pub fn decode_uri_component(s: &str) -> Option<String> {
    let bytes = s.as_bytes();
    let hex = |b: u8| (b as char).to_digit(16).map(|d| d as u8);
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'%' {
            let high = hex(*bytes.get(i + 1)?)?;
            let low = hex(*bytes.get(i + 2)?)?;
            out.push(high * 16 + low);
            i += 3;
        } else {
            out.push(bytes[i]);
            i += 1;
        }
    }
    String::from_utf8(out).ok()
}

/// `obj[key] = value`, only when there is one (`undefined` is not serialized).
pub fn set(object: &mut Value, key: &str, value: Option<Value>) {
    if let (Value::Object(map), Some(value)) = (object, value) {
        map.insert(key.into(), value);
    }
}
