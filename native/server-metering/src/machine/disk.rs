//! What the data folder may weigh next to the database (`scripts/lib/retention/disk-budget.ts`).

use std::collections::HashMap;

use serde::{Deserialize, Serialize};

use super::util::js_number;

const DEFAULT_RATIO_CAP: f64 = 3.0;
const GIB: f64 = 1024.0 * 1024.0 * 1024.0;
const DEFAULT_FOLDER_CAPS: [(&str, f64); 4] = [("agents", 10.0 * GIB), ("media", 5.0 * GIB), ("backups", 2.0 * GIB), ("db-backups", 2.0 * GIB)];

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct DiskBudgetFolder {
    pub name: String,
    pub bytes: f64,
}

#[derive(Debug, Clone, Copy, Deserialize)]
pub struct DiskBudgetSample {
    pub at: f64,
    pub bytes: f64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DiskBudgetConfig {
    pub ratio_cap: f64,
    pub folder_caps: serde_json::Map<String, serde_json::Value>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FolderVerdict {
    pub name: String,
    pub bytes: f64,
    pub cap_bytes: Option<f64>,
    pub over_cap: bool,
    pub growth_per_day: Option<f64>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DiskBudgetResult {
    pub db_bytes: f64,
    pub outside_bytes: f64,
    pub ratio: f64,
    pub ratio_cap: f64,
    pub ratio_over_cap: bool,
    pub folders: Vec<FolderVerdict>,
    pub ok: bool,
}

fn env_suffix(folder: &str) -> String {
    let mut out = String::new();
    let mut gap = false;
    for c in folder.to_uppercase().chars() {
        if c.is_ascii_uppercase() || c.is_ascii_digit() {
            if gap && !out.is_empty() {
                out.push('_');
            }
            gap = false;
            out.push(c);
        } else {
            gap = true;
        }
    }
    out
}

pub fn disk_budget_config(env: impl Fn(&str) -> Option<String>, folder_names: &[String]) -> DiskBudgetConfig {
    let raw_ratio = env("TOPICS_DISK_RATIO_CAP").map_or(f64::NAN, |v| js_number(&v));
    let ratio_cap = if raw_ratio.is_finite() && raw_ratio > 0.0 { raw_ratio } else { DEFAULT_RATIO_CAP };
    let mut folder_caps = serde_json::Map::new();
    for name in folder_names {
        let raw = match env(&format!("TOPICS_DISK_CAP_{}", env_suffix(name))) {
            Some(text) if !text.is_empty() => js_number(&text),
            _ => f64::NAN,
        };
        if raw.is_finite() && raw >= 0.0 {
            folder_caps.insert(name.clone(), raw.into());
        } else if let Some((_, cap)) = DEFAULT_FOLDER_CAPS.iter().find(|(known, _)| known == name) {
            folder_caps.insert(name.clone(), (*cap).into());
        }
    }
    DiskBudgetConfig { ratio_cap, folder_caps }
}

pub fn evaluate_disk_budget(
    db_bytes: f64,
    folders: &[DiskBudgetFolder],
    config: &DiskBudgetConfig,
    previous: &HashMap<String, DiskBudgetSample>,
    now: f64,
) -> DiskBudgetResult {
    let outside_bytes = folders.iter().fold(0.0, |sum, f| sum + f.bytes);
    let ratio = if db_bytes > 0.0 { outside_bytes / db_bytes } else { 0.0 };
    let ratio_over_cap = db_bytes > 0.0 && ratio > config.ratio_cap;
    let verdicts: Vec<FolderVerdict> = folders
        .iter()
        .map(|folder| {
            let cap_bytes = config.folder_caps.get(&folder.name).and_then(serde_json::Value::as_f64);
            let prev = previous.get(&folder.name);
            let days = prev.map_or(0.0, |p| (now - p.at) / 86_400_000.0);
            let growth_per_day = prev.filter(|_| days >= 1.0 / 24.0).map(|p| (folder.bytes - p.bytes) / days);
            FolderVerdict {
                name: folder.name.clone(),
                bytes: folder.bytes,
                cap_bytes,
                over_cap: cap_bytes.is_some_and(|cap| folder.bytes > cap),
                growth_per_day,
            }
        })
        .collect();
    let ok = !ratio_over_cap && verdicts.iter().all(|f| !f.over_cap);
    DiskBudgetResult { db_bytes, outside_bytes, ratio, ratio_cap: config.ratio_cap, ratio_over_cap, folders: verdicts, ok }
}
