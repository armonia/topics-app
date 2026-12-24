//! `muse/models.ts`: the catalog the CLI caches and the model it would pick.

use std::collections::BTreeMap;
use std::path::{Path, PathBuf};

use serde::Serialize;
use serde_json::{Map, Value};

use super::{js, Env};

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MuseModel {
    pub slug: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub label: Option<String>,
    pub description: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub context_window: Option<f64>,
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    pub is_default: bool,
    pub efforts: Vec<String>,
}

pub const STATIC_FALLBACK_MODEL: &str = "muse-spark-1.3-contributor";

pub fn catalog_dir(env: &Env) -> PathBuf {
    let data = match js::truthy(env, "XDG_DATA_HOME") {
        Some(dir) => PathBuf::from(dir),
        None => Path::new(js::truthy(env, "HOME").unwrap_or("")).join(".local/share"),
    };
    data.join("muse").join("model-catalog")
}

fn read_json(path: &Path) -> Option<Value> {
    serde_json::from_str(&String::from_utf8_lossy(&std::fs::read(path).ok()?)).ok()
}

/// The visible models, each once. Anything unreadable counts for nothing.
pub fn read_models(dir: &Path) -> Vec<MuseModel> {
    let Ok(listing) = std::fs::read_dir(dir) else { return Vec::new() };
    let mut files: Vec<String> = listing.filter_map(|e| e.ok()?.file_name().into_string().ok()).filter(|f| f.ends_with(".json")).collect();
    files.sort_by_cached_key(|f| f.encode_utf16().collect::<Vec<_>>());
    let mut out: Vec<MuseModel> = Vec::new();
    for file in files {
        let Some(mut parsed) = read_json(&dir.join(file)) else { continue };
        let Some(Value::Array(rows)) = parsed.get_mut("rows").map(Value::take) else { continue };
        for row in rows {
            let Some(slug) = row["model_id"].as_str() else { continue };
            if js::trim(slug).is_empty() || row["visibility"] != "visible" || out.iter().any(|m| m.slug == slug) {
                continue;
            }
            let label = row["display_label"].as_str().map(js::trim).filter(|l| !l.is_empty() && *l != slug).map(String::from);
            // `slice(0, 400)` counts UTF-16 units.
            let units: Vec<u16> = row["description"].as_str().unwrap_or("").encode_utf16().take(400).collect();
            let description = char::decode_utf16(units).filter_map(Result::ok).collect();
            let efforts = row["reasoning_effort_variants"].as_array().map(|v| v.iter().filter_map(|v| v["tier"].as_str().map(String::from)).collect()).unwrap_or_default();
            out.push(MuseModel {
                slug: slug.to_string(),
                label,
                description,
                context_window: row["context_limit"].as_f64().filter(|n| *n > 0.0),
                is_default: row["is_default"] == Value::Bool(true),
                efforts,
            });
        }
    }
    out
}

pub fn settings_path(env: &Env) -> PathBuf {
    super::mcp_config::real_config_dir(env).join("settings.json")
}

/// The `model` of the CLI's settings.
pub fn configured_model(path: &Path) -> Option<String> {
    let parsed = read_json(path)?;
    let model = js::trim(parsed["model"].as_str()?);
    (!model.is_empty()).then(|| model.to_string())
}

/// The configured model when the catalog confirms it, else the catalog's
/// default, else the static fallback.
pub fn default_model(configured: Option<&str>, catalog: &[MuseModel]) -> String {
    match configured.filter(|c| !c.is_empty()) {
        Some(c) if catalog.is_empty() || catalog.iter().any(|m| m.slug == c) => c.to_string(),
        _ => catalog.iter().find(|m| m.is_default).map(|m| m.slug.clone()).unwrap_or_else(|| STATIC_FALLBACK_MODEL.into()),
    }
}

/// `muse-spark-1.3-contributor` is (1, 3).
fn spark_version(slug: &str) -> Option<(f64, f64)> {
    let rest = slug.strip_prefix("muse-spark-")?;
    let digits = |s: &str| s.find(|c: char| !c.is_ascii_digit()).unwrap_or(s.len());
    let (major, rest) = rest.split_at(digits(rest));
    let rest = rest.strip_prefix('.')?;
    Some((major.parse().ok()?, rest[..digits(rest)].parse().ok()?))
}

/// Label, description and generation per model: the highest spark version is
/// the current generation; an unreadable version stays current.
pub fn model_info(models: &[MuseModel]) -> Map<String, Value> {
    let lead = models.iter().filter_map(|m| spark_version(&m.slug)).fold(None::<(f64, f64)>, |best, v| match best {
        Some(b) if v.0 < b.0 || (v.0 == b.0 && v.1 <= b.1) => Some(b),
        _ => Some(v),
    });
    models
        .iter()
        .map(|model| {
            let mut info = Map::new();
            if let Some(label) = &model.label {
                info.insert("label".into(), Value::from(label.as_str()));
            }
            if !model.description.is_empty() {
                info.insert("description".into(), Value::from(model.description.as_str()));
            }
            let older = matches!((lead, spark_version(&model.slug)), (Some(l), Some(v)) if v.0 < l.0 || (v.0 == l.0 && v.1 < l.1));
            info.insert("generation".into(), Value::from(if older { "older" } else { "current" }));
            (model.slug.clone(), Value::Object(info))
        })
        .collect()
}

/// The windows the catalog declares.
pub fn context_windows(models: &[MuseModel]) -> BTreeMap<String, f64> {
    models.iter().filter_map(|m| Some((m.slug.clone(), m.context_window?))).collect()
}
