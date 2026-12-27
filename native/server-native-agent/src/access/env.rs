//! The process environment, injectable so tests never touch the real one.

use std::path::PathBuf;
use std::sync::Arc;

use serde_json::Value;
use topics_server_core::js;

type Lookup = Arc<dyn Fn(&str) -> Option<String> + Send + Sync>;

#[derive(Clone)]
pub struct Env {
    lookup: Lookup,
    /// `process.platform === "darwin"`: the Keychain exists only there.
    pub darwin: bool,
}

impl Env {
    pub fn process() -> Self {
        Self::new(|name| std::env::var(name).ok(), cfg!(target_os = "macos"))
    }

    pub fn new(lookup: impl Fn(&str) -> Option<String> + Send + Sync + 'static, darwin: bool) -> Self {
        Self { lookup: Arc::new(lookup), darwin }
    }

    pub fn var(&self, name: &str) -> Option<String> {
        (self.lookup)(name)
    }

    /// Set and not empty: what `process.env.X || …` accepts.
    pub fn truthy(&self, name: &str) -> Option<String> {
        self.var(name).filter(|v| !v.is_empty())
    }

    /// `process.env.HOME || homedir()`.
    pub fn home(&self) -> PathBuf {
        self.truthy("HOME").map(PathBuf::from).unwrap_or_else(topics_server_core::dirs::home)
    }
}

/// `Number(value)`; `None` is `undefined`.
pub(crate) fn js_number(value: Option<&Value>) -> f64 {
    match value {
        None | Some(Value::Object(_)) | Some(Value::Array(_)) => f64::NAN,
        Some(Value::Null) => 0.0,
        Some(Value::Bool(b)) => f64::from(u8::from(*b)),
        Some(Value::Number(n)) => n.as_f64().unwrap_or(f64::NAN),
        Some(Value::String(s)) => {
            let s = s.trim();
            if s.is_empty() {
                0.0
            } else if s.chars().all(|c| c.is_ascii_digit() || "+-.eE".contains(c)) {
                s.parse().unwrap_or(f64::NAN)
            } else {
                f64::NAN
            }
        }
    }
}

/// JavaScript truthiness of a JSON value.
pub(crate) fn truthy(value: Option<&Value>) -> bool {
    match value {
        None | Some(Value::Null) => false,
        Some(Value::Bool(b)) => *b,
        Some(Value::Number(n)) => n.as_f64().is_some_and(|n| n != 0.0),
        Some(Value::String(s)) => !s.is_empty(),
        Some(_) => true,
    }
}

/// A number as a JSON value: integers stay integers, `NaN` is `null`.
pub(crate) fn number_value(n: f64) -> Value {
    if n.is_finite() && n.fract() == 0.0 && n.abs() < 9.0e15 {
        Value::from(n as i64)
    } else {
        serde_json::Number::from_f64(n).map(Value::Number).unwrap_or(Value::Null)
    }
}

/// The first `units` UTF-16 units of `text` (`slice(0, units)`).
pub(crate) fn slice_utf16(text: &str, units: usize) -> String {
    let cut: Vec<u16> = text.encode_utf16().take(units).collect();
    String::from_utf16_lossy(&cut)
}

/// `JSON.stringify(value, null, 2)`.
pub(crate) fn pretty(value: &Value) -> String {
    let mut out = String::new();
    write_pretty(value, 0, &mut out);
    out
}

fn write_pretty(value: &Value, depth: usize, out: &mut String) {
    let pad = "  ".repeat(depth + 1);
    let close = "  ".repeat(depth);
    match value {
        Value::Array(items) if !items.is_empty() => {
            out.push('[');
            for (i, item) in items.iter().enumerate() {
                out.push_str(if i == 0 { "\n" } else { ",\n" });
                out.push_str(&pad);
                write_pretty(item, depth + 1, out);
            }
            out.push('\n');
            out.push_str(&close);
            out.push(']');
        }
        Value::Object(map) if !map.is_empty() => {
            // Integer-like keys first, as `JSON.stringify` orders them.
            let index = |k: &str| k.parse::<u32>().ok().filter(|n| *n != u32::MAX && n.to_string() == k);
            let mut entries: Vec<(&String, &Value)> = map.iter().collect();
            entries.sort_by_key(|(k, _)| index(k).map_or((1, 0), |n| (0, n)));
            out.push('{');
            for (i, (key, item)) in entries.into_iter().enumerate() {
                out.push_str(if i == 0 { "\n" } else { ",\n" });
                out.push_str(&pad);
                out.push_str(&Value::from(key.as_str()).to_string());
                out.push_str(": ");
                write_pretty(item, depth + 1, out);
            }
            out.push('\n');
            out.push_str(&close);
            out.push('}');
        }
        other => out.push_str(&js::stringify(other)),
    }
}
