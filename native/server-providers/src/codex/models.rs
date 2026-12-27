//! `codex/models.ts`: the account's model catalog, read from the CLI's cache.

use std::path::{Path, PathBuf};
use std::sync::LazyLock;

use regex::Regex;
use serde::Serialize;
use serde_json::{Map, Value};

use super::util::{head_utf16, trim};
use crate::core::stop_reason::pattern;

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CodexModel {
    pub slug: String,
    pub description: String,
    pub default_effort: Option<String>,
    pub efforts: Vec<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub label: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub context_window: Option<f64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub priority: Option<f64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub retires_at: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub replacement: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
pub struct CodexUpgrade {
    pub slug: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub replacement: Option<String>,
    pub listed: bool,
}

/// `$CODEX_HOME`, else `$HOME/.codex`.
pub fn codex_home(env: impl Fn(&str) -> Option<String>) -> PathBuf {
    match env("CODEX_HOME").filter(|v| !v.is_empty()) {
        Some(home) => PathBuf::from(home),
        None => Path::new(&env("HOME").unwrap_or_default()).join(".codex"),
    }
}

fn rows(cache_path: &Path) -> Vec<Value> {
    let parsed: Option<Value> = std::fs::read(cache_path).ok().and_then(|bytes| serde_json::from_str(&String::from_utf8_lossy(&bytes)).ok());
    parsed.and_then(|v| v["models"].as_array().cloned()).unwrap_or_default()
}

fn slug_of(model: &Value) -> Option<&str> {
    model["slug"].as_str().filter(|s| !trim(s).is_empty())
}

fn text(value: &Value) -> Option<String> {
    value.as_str().map(str::to_string)
}

/// The listed models. Missing cache data is never turned into guessed ids.
pub fn read_models(cache_path: &Path) -> Vec<CodexModel> {
    let mut seen = std::collections::HashSet::new();
    rows(cache_path)
        .iter()
        .filter_map(|model| {
            let slug = slug_of(model).filter(|_| model["visibility"] == "list")?;
            if !seen.insert(slug.to_string()) {
                return None;
            }
            Some(CodexModel {
                slug: slug.to_string(),
                description: model["description"].as_str().map(|d| head_utf16(d, 400)).unwrap_or_default(),
                default_effort: text(&model["default_reasoning_level"]),
                efforts: model["supported_reasoning_levels"].as_array().map(|levels| levels.iter().filter_map(|l| text(&l["effort"])).collect()).unwrap_or_default(),
                label: model["display_name"].as_str().map(trim).filter(|s| !s.is_empty()).map(str::to_string),
                context_window: model["context_window"].as_f64().filter(|w| *w > 0.0),
                priority: model["priority"].as_f64(),
                retires_at: text(&model["upgrade"]["retirement_at"]),
                replacement: text(&model["upgrade"]["model"]),
            })
        })
        .collect()
}

/// Every declared successor, hidden rows included.
pub fn read_upgrades(cache_path: &Path) -> Vec<CodexUpgrade> {
    rows(cache_path)
        .iter()
        .filter_map(|model| {
            Some(CodexUpgrade { slug: slug_of(model)?.to_string(), listed: model["visibility"] == "list", replacement: text(&model["upgrade"]["model"]) })
        })
        .collect()
}

/// The model to name when the configured default is not in a non-empty catalog.
pub fn fallback_model(configured: Option<&str>, catalog: &[String]) -> Option<String> {
    let configured = configured.filter(|c| !c.is_empty())?;
    if catalog.is_empty() || catalog.iter().any(|c| c == configured) {
        return None;
    }
    catalog.first().cloned()
}

static MODEL_LINE: LazyLock<Regex> = LazyLock::new(|| pattern(r#"^[\s\x{FEFF}]*model[\s\x{FEFF}]*=[\s\x{FEFF}]*(?:"([^"]+)"|'([^']+)')"#));
static GPT_MAJOR: LazyLock<Regex> = LazyLock::new(|| pattern(r"^gpt-([0-9]+)"));

/// The top-level `model = "..."` of `config.toml`.
pub fn read_configured_model(config_path: &Path) -> Option<String> {
    let bytes = std::fs::read(config_path).ok()?;
    for line in String::from_utf8_lossy(&bytes).split('\n') {
        if line.trim_start_matches(super::util::is_js_space).starts_with('[') {
            return None;
        }
        if let Some(found) = MODEL_LINE.captures(line) {
            return found.get(1).or_else(|| found.get(2)).map(|m| m.as_str().to_string());
        }
    }
    None
}

fn major(slug: &str) -> Option<f64> {
    GPT_MAJOR.captures(slug)?.get(1)?.as_str().parse().ok()
}

/// Per model, what the catalog says about it (`ModelInfo`).
pub fn model_info(models: &[CodexModel]) -> Map<String, Value> {
    let mut ranked: Vec<&CodexModel> = models.iter().collect();
    let rank = |m: &CodexModel| m.priority.unwrap_or(9_007_199_254_740_991.0);
    ranked.sort_by(|a, b| rank(a).total_cmp(&rank(b)));
    let lead = ranked.iter().find_map(|m| major(&m.slug));
    models
        .iter()
        .map(|model| {
            let mut info = Map::new();
            let mut put = |key: &str, value: Option<&String>| {
                if let Some(value) = value.filter(|v| !v.is_empty()) {
                    info.insert(key.into(), Value::from(value.as_str()));
                }
            };
            put("label", model.label.as_ref());
            put("description", Some(&model.description));
            put("retiresAt", model.retires_at.as_ref());
            put("replacement", model.replacement.as_ref());
            let older = matches!((lead, major(&model.slug)), (Some(lead), Some(m)) if m < lead);
            info.insert("generation".into(), Value::from(if older { "older" } else { "current" }));
            (model.slug.clone(), Value::Object(info))
        })
        .collect()
}

/// The windows the cache declares, per model.
pub fn context_windows(models: &[CodexModel]) -> std::collections::BTreeMap<String, f64> {
    models.iter().filter_map(|m| Some((m.slug.clone(), m.context_window?))).collect()
}
