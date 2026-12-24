//! `server/lib/session-project-map.ts`: which project a live session belongs
//! to, for a whole batch in one query.

use indexmap::IndexMap;
use serde::Serialize;
use topics_server_core::rusqlite::{params_from_iter, Connection};

use super::util::{rows, text};

#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SessionProject {
    pub topic_id: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub project_path: Option<String>,
}

/// Keys are session keys and/or topic ids. A failed read gives an empty map.
pub fn resolve_session_projects(db: &Connection, keys: &[String]) -> IndexMap<String, SessionProject> {
    let mut out = IndexMap::new();
    let mut wanted: Vec<&str> = Vec::new();
    for k in keys {
        if !k.is_empty() && !wanted.contains(&k.as_str()) {
            wanted.push(k);
        }
    }
    if wanted.is_empty() {
        return out;
    }
    let holes = vec!["?"; wanted.len()].join(",");
    let sql = format!("SELECT id, session_key, project_path FROM topics WHERE session_key IN ({holes}) OR id IN ({holes})");
    let Ok(found) = rows(db, &sql, params_from_iter(wanted.iter().chain(wanted.iter()))) else { return out };
    for r in found {
        let id = text(&r, "id").unwrap_or_default().to_string();
        let value = SessionProject { topic_id: id.clone(), project_path: text(&r, "project_path").filter(|p| !p.is_empty()).map(str::to_string) };
        if let Some(key) = text(&r, "session_key").filter(|k| !k.is_empty()) {
            out.insert(key.to_string(), value.clone());
        }
        if !id.is_empty() {
            out.insert(id, value);
        }
    }
    out
}
