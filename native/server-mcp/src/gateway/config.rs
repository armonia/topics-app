//! `gateway/config.ts`: which child MCP servers are mounted, and where the
//! on-demand skills and distilled workflows live. One file in the app data dir.

use std::path::{Path, PathBuf};

use serde_json::{json, Map, Value};

use crate::js;

pub const DEFAULT_IDLE_PARK_MINUTES: f64 = 15.0;

/// A child keeps every key it was written with.
#[derive(Debug, Clone, PartialEq)]
pub struct Settings {
    pub children: Vec<Value>,
    pub skills_dir: String,
    pub distilled_dir: String,
    pub idle_park_minutes: f64,
}

impl Default for Settings {
    fn default() -> Self {
        Settings { children: Vec::new(), skills_dir: String::new(), distilled_dir: String::new(), idle_park_minutes: DEFAULT_IDLE_PARK_MINUTES }
    }
}

impl Settings {
    pub fn to_value(&self) -> Value {
        json!({
            "children": self.children,
            "skillsDir": self.skills_dir,
            "distilledDir": self.distilled_dir,
            "idleParkMinutes": js::value_of(self.idle_park_minutes),
        })
    }
}

pub fn settings_path(app_data_dir: &Path) -> PathBuf {
    app_data_dir.join("mcp-gateway.json")
}

/// `Number(v)`; `None` is `undefined`.
fn to_number(v: Option<&Value>) -> f64 {
    match v {
        None => f64::NAN,
        Some(Value::Null) => 0.0,
        Some(Value::Bool(b)) => f64::from(u8::from(*b)),
        Some(Value::Number(n)) => n.as_f64().unwrap_or(f64::NAN),
        Some(other) => {
            let text = js::text(Some(other));
            let text = js::trim(&text);
            if text.is_empty() { 0.0 } else { text.parse().unwrap_or(f64::NAN) }
        }
    }
}

pub fn parse_settings(raw: &Value) -> Settings {
    let idle = to_number(js::field(raw, "idleParkMinutes"));
    Settings {
        children: js::array(raw, "children").into_iter().flatten().filter(|c| js::filled(c, "name").is_some()).cloned().collect(),
        skills_dir: js::string(raw, "skillsDir").unwrap_or("").into(),
        distilled_dir: js::string(raw, "distilledDir").unwrap_or("").into(),
        idle_park_minutes: if js::field(raw, "idleParkMinutes").is_none() || !idle.is_finite() || idle < 0.0 { DEFAULT_IDLE_PARK_MINUTES } else { idle },
    }
}

/// Empty when the file is absent or unreadable.
pub fn read_settings(app_data_dir: &Path) -> Settings {
    std::fs::read(settings_path(app_data_dir))
        .ok()
        .and_then(|bytes| serde_json::from_str::<Value>(&String::from_utf8_lossy(&bytes)).ok())
        .map_or_else(Settings::default, |raw| parse_settings(&raw))
}

pub fn write_settings(app_data_dir: &Path, next: &Settings) -> std::io::Result<()> {
    std::fs::create_dir_all(app_data_dir)?;
    std::fs::write(settings_path(app_data_dir), js::pretty(&next.to_value()) + "\n")
}

/// `${VAR}` against the environment; `${HOME}` falls back to the home folder.
pub fn expand_env(v: &Value, env: &dyn Fn(&str) -> Option<String>) -> Value {
    match v {
        Value::String(s) => Value::String(expand_text(s, env)),
        Value::Array(a) => a.iter().map(|x| expand_env(x, env)).collect(),
        Value::Object(o) => Value::Object(o.iter().map(|(k, x)| (k.clone(), expand_env(x, env))).collect::<Map<_, _>>()),
        other => other.clone(),
    }
}

pub fn expand_text(s: &str, env: &dyn Fn(&str) -> Option<String>) -> String {
    let Ok(pattern) = regex::Regex::new(r"\$\{([A-Z0-9_]+)\}") else { return s.into() };
    pattern
        .replace_all(s, |c: &regex::Captures| {
            env(&c[1]).unwrap_or_else(|| if &c[1] == "HOME" { topics_server_core::dirs::home().to_string_lossy().into_owned() } else { String::new() })
        })
        .into_owned()
}

pub fn process_env(name: &str) -> Option<String> {
    std::env::var_os(name).map(|v| v.to_string_lossy().into_owned())
}

/// Whether a child applies on this platform (Node's name for it).
pub fn on_platform(child: &Value, platform: &str) -> bool {
    match js::array(child, "platforms") {
        Some(list) if !list.is_empty() => list.iter().any(|p| p.as_str() == Some(platform)),
        _ => true,
    }
}

pub fn split_by_platform<'a>(children: &'a [Value], platform: &str) -> (Vec<&'a Value>, Vec<&'a Value>) {
    children.iter().partition(|c| on_platform(c, platform))
}

/// The child's own threshold in ms (0 = never), else the global one.
pub fn idle_threshold_ms(child: &Value, global_minutes: f64) -> f64 {
    let minutes = match js::some(child, "idleParkMinutes") {
        Some(v) => v.as_f64().unwrap_or(f64::NAN),
        None => global_minutes,
    };
    if minutes.is_finite() && minutes > 0.0 { minutes * 60_000.0 } else { 0.0 }
}
