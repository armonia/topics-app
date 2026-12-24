//! `server/memory/roles.ts`: roles of memory stores and outside systems (CTX-MEM-01).

use std::path::Path;

use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};

use super::files::{entries, read_json};

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum StoreRole {
    Source,
    Reader,
    Index,
    Retired,
}

impl StoreRole {
    fn parse(value: &Value) -> Option<Self> {
        match value.as_str()? {
            "source" => Some(Self::Source),
            "reader" => Some(Self::Reader),
            "index" => Some(Self::Index),
            "retired" => Some(Self::Retired),
            _ => None,
        }
    }
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct OutsideSystem {
    pub id: String,
    pub label: String,
    pub role: StoreRole,
    pub injects: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub store_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub data_dir: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub settings_file: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub hook_marker: Option<String>,
}

#[derive(Debug, Clone, Default, Serialize)]
pub struct MemoryRolesConfig {
    /// Store id to role, in the key order of the file.
    pub roles: Map<String, Value>,
    pub outside: Vec<OutsideSystem>,
}

/// `memory-stores.json`; missing or unreadable means no overrides. A document
/// that is the literal `null` is an error, as in Bun.
pub fn read_roles_config(engine_home: &Path) -> Result<MemoryRolesConfig, String> {
    let mut config = MemoryRolesConfig::default();
    let Ok(raw) = read_json(&engine_home.join("memory-stores.json")) else { return Ok(config) };
    if raw.is_null() {
        return Err("null is not an object (evaluating 'raw.roles')".into());
    }
    if let Some(roles) = raw.get("roles").filter(|r| r.is_object() || r.is_array()) {
        for (id, role) in entries(roles) {
            if StoreRole::parse(&role).is_some() {
                config.roles.insert(id, role);
            }
        }
    }
    for o in raw.get("outside").and_then(Value::as_array).into_iter().flatten() {
        let text = |key: &str| o.get(key).and_then(Value::as_str).map(str::to_string);
        let (Some(id), Some(role)) = (text("id"), o.get("role").and_then(StoreRole::parse)) else { continue };
        config.outside.push(OutsideSystem {
            label: text("label").filter(|l| !l.is_empty()).unwrap_or_else(|| id.clone()),
            id,
            role,
            injects: o.get("injects") == Some(&Value::Bool(true)),
            store_id: text("storeId"),
            data_dir: text("dataDir"),
            settings_file: text("settingsFile"),
            hook_marker: text("hookMarker"),
        });
    }
    Ok(config)
}

/// Topics' own memories are sources; an unknown store is a reader.
/// Both kinds of store are Topics' own, so an unset role is `Source`.
pub fn role_of(store_id: &str, config: &MemoryRolesConfig) -> StoreRole {
    config.roles.get(store_id).and_then(StoreRole::parse).unwrap_or(StoreRole::Source)
}

/// Outside systems that still inject text without being a source.
pub fn injecting_non_sources(config: &MemoryRolesConfig) -> Vec<&OutsideSystem> {
    config.outside.iter().filter(|o| o.injects && o.role != StoreRole::Source).collect()
}
