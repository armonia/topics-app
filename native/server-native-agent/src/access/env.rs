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

pub(crate) use topics_server_js::to_number as js_number;

pub(crate) use topics_server_js::truthy_opt as truthy;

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
