//! Where an In-progress card works when no agent of this machine is in it
//! (`server/services/task-elsewhere.ts`).

use std::collections::{HashMap, HashSet};
use std::sync::LazyLock;

use regex::Regex;
use serde::{Deserialize, Serialize};
use topics_server_core::rusqlite::Connection;

/// The hostname the Claude cloud node registers with.
const CLOUD_HOST: &str = "claude-cloud";

static CLOUD_LINK: LazyLock<Option<Regex>> = LazyLock::new(|| Regex::new(r"https?://claude\.ai/code/(session_[A-Za-z0-9]+)").ok());
static PR_LINK: LazyLock<Option<Regex>> = LazyLock::new(|| Regex::new(r"^https?://github\.com/[^/]+/[^/]+/pull/([0-9]+)").ok());

#[derive(Debug, Clone, Default, Deserialize)]
#[serde(default)]
pub struct ElsewhereRow {
    pub id: String,
    pub status: String,
    pub parent_task_id: Option<String>,
    pub assigned_to: Option<String>,
    pub machine_id: Option<String>,
    pub output_url: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct Elsewhere {
    /// `cloud`, `node` or `pr`.
    pub r#where: String,
    pub label: String,
}

fn said(place: &str, label: impl Into<String>) -> Elsewhere {
    Elsewhere { r#where: place.into(), label: label.into() }
}

fn filled(value: &Option<String>) -> Option<&str> {
    value.as_deref().filter(|s| !s.is_empty())
}

fn list(ids: &[&str]) -> String {
    serde_json::to_string(ids).unwrap_or_else(|_| "[]".into())
}

fn nodes_of(db: &Connection, ids: &[&str]) -> topics_server_core::rusqlite::Result<HashMap<String, (String, Option<String>, Option<String>)>> {
    let mut statement = db.prepare("SELECT id, name, hostname, base_url FROM machines WHERE id IN (SELECT value FROM json_each(?))")?;
    let rows = statement.query_map([list(ids)], |r| Ok((r.get::<_, String>(0)?, (r.get::<_, Option<String>>(1)?.unwrap_or_default(), r.get(2)?, r.get(3)?))))?;
    rows.collect()
}

fn links_of(db: &Connection, ids: &[&str]) -> topics_server_core::rusqlite::Result<Vec<(String, String)>> {
    let mut statement = db.prepare(
        "SELECT task_id, content FROM task_comments
          WHERE task_id IN (SELECT value FROM json_each(?)) AND content LIKE '%claude.ai/code/session_%'
          ORDER BY created_at DESC, rowid DESC",
    )?;
    let rows = statement.query_map([list(ids)], |r| Ok((r.get(0)?, r.get(1)?)))?;
    rows.collect()
}

pub fn read_elsewhere(db: &Connection, rows: &[ElsewhereRow]) -> HashMap<String, Elsewhere> {
    let mut out = HashMap::new();
    let todo: Vec<&ElsewhereRow> = rows.iter().filter(|r| r.status == "in_progress" && filled(&r.parent_task_id).is_none() && filled(&r.assigned_to).is_none()).collect();
    if todo.is_empty() {
        return out;
    }
    // 1. A node that answers at an address.
    let mut seen = HashSet::new();
    let machines: Vec<&str> = todo.iter().filter_map(|r| filled(&r.machine_id)).filter(|m| seen.insert(*m)).collect();
    if !machines.is_empty() {
        // A reduced schema without `machines` or `base_url`: nothing to say.
        if let Ok(nodes) = nodes_of(db, &machines) {
            for r in &todo {
                let Some((name, hostname, base_url)) = filled(&r.machine_id).and_then(|m| nodes.get(m)) else { continue };
                if filled(base_url).is_none() {
                    continue;
                }
                let place = if hostname.as_deref() == Some(CLOUD_HOST) { "cloud" } else { "node" };
                out.insert(r.id.clone(), said(place, name.clone()));
            }
        }
    }
    // 2. A cloud session linked in the thread, newest first.
    let rest: Vec<&str> = todo.iter().filter(|r| !out.contains_key(&r.id)).map(|r| r.id.as_str()).collect();
    if !rest.is_empty() {
        if let (Ok(comments), Some(link)) = (links_of(db, &rest), CLOUD_LINK.as_ref()) {
            for (task_id, content) in comments {
                if out.contains_key(&task_id) {
                    continue;
                }
                if let Some(found) = link.find(&content) {
                    out.insert(task_id, said("cloud", found.as_str()));
                }
            }
        }
    }
    // 3. A pull request the card points at.
    for r in &todo {
        if out.contains_key(&r.id) {
            continue;
        }
        let Some(url) = filled(&r.output_url) else { continue };
        if let Some(found) = PR_LINK.as_ref().and_then(|re| re.captures(url)) {
            out.insert(r.id.clone(), said("pr", format!("#{}", &found[1])));
        }
    }
    out
}
