//! The few JavaScript behaviours this group depends on.

use serde_json::{Map, Value};

pub use topics_server_js::js_trim as trim;

/// `value || ""` of an environment variable.
pub fn truthy<'a>(env: &'a crate::muse::Env, key: &str) -> Option<&'a str> {
    env.get(key).map(String::as_str).filter(|v| !v.is_empty())
}

pub use topics_server_js::string;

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
