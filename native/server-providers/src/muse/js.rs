//! The few JavaScript behaviours this group depends on.

use serde_json::{Map, Value};

/// `String.prototype.trim`: Unicode white space plus the BOM, minus NEL.
pub fn trim(s: &str) -> &str {
    s.trim_matches(|c: char| (c.is_whitespace() && c != '\u{85}') || c == '\u{feff}')
}

/// `value || ""` of an environment variable.
pub fn truthy<'a>(env: &'a crate::muse::Env, key: &str) -> Option<&'a str> {
    env.get(key).map(String::as_str).filter(|v| !v.is_empty())
}

/// `String(value)`.
pub fn string(value: &Value) -> String {
    match value {
        Value::String(s) => s.clone(),
        Value::Array(items) => items.iter().map(|v| if v.is_null() { String::new() } else { string(v) }).collect::<Vec<_>>().join(","),
        Value::Object(_) => "[object Object]".into(),
        Value::Number(n) => topics_server_core::js::number(n.as_f64().unwrap_or(f64::NAN)),
        other => other.to_string(),
    }
}

/// The own enumerable properties of a value, in the order `Object.entries`
/// lists them.
pub fn entries(value: &Value) -> Vec<(String, Value)> {
    match value {
        Value::Object(map) => {
            let index = |k: &str| k.parse::<u32>().ok().filter(|n| *n != u32::MAX && n.to_string() == k);
            let mut numbered: Vec<_> = map.iter().filter_map(|(k, v)| Some((index(k)?, k, v))).collect();
            numbered.sort_by_key(|e| e.0);
            let named = map.iter().filter(|(k, _)| index(k).is_none());
            numbered.into_iter().map(|(_, k, v)| (k, v)).chain(named).map(|(k, v)| (k.clone(), v.clone())).collect()
        }
        Value::Array(items) => items.iter().enumerate().map(|(i, v)| (i.to_string(), v.clone())).collect(),
        Value::String(s) => s.chars().enumerate().map(|(i, c)| (i.to_string(), Value::from(c.to_string()))).collect(),
        _ => Vec::new(),
    }
}

/// `{ ...value }`.
pub fn spread(value: &Value) -> Map<String, Value> {
    entries(value).into_iter().collect()
}
