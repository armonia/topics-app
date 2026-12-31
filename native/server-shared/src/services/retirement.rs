//! `server/services/retirement.ts`: the one writer of `retirements`. A row per
//! thing withdrawn, with the date; the first write wins.

use std::collections::HashSet;

use serde_json::Value;
use topics_server_core::js;
use topics_server_core::rusqlite::{params, Connection};

use crate::ports::{js_text, AttentionPanes};
use crate::services::project_store::{each_row, sql_message};

/// "pane", "topic" or "terminal".
pub type RetirementKind = str;

fn said(error: topics_server_core::rusqlite::Error) -> String {
    sql_message(&error)
}

/// `true` only when the row is new. `at` defaults to now.
pub fn record_retirement(db: &Connection, kind: &RetirementKind, ref_id: &str, at: Option<&str>, reason: Option<&str>) -> Result<bool, String> {
    if ref_id.is_empty() {
        return Ok(false);
    }
    let now;
    let at = match at {
        Some(at) => at,
        None => {
            now = js::iso_time(js::now_ms());
            &now
        }
    };
    let changes = db
        .execute("INSERT OR IGNORE INTO retirements (kind, ref_id, retired_at, reason) VALUES (?, ?, ?, ?)", params![kind, ref_id, at, reason])
        .map_err(said)?;
    Ok(changes > 0)
}

/// Why it was retired, or `None` when it is not (or nobody said).
pub fn retirement_reason(db: &Connection, kind: &RetirementKind, ref_id: &str) -> Option<String> {
    db.query_row("SELECT reason FROM retirements WHERE kind = ? AND ref_id = ?", params![kind, ref_id], |r| r.get::<_, Option<String>>(0)).ok().flatten()
}

/// `true` when there was something to take back.
pub fn clear_retirement(db: &Connection, kind: &RetirementKind, ref_id: &str) -> Result<bool, String> {
    if ref_id.is_empty() {
        return Ok(false);
    }
    Ok(db.execute("DELETE FROM retirements WHERE kind = ? AND ref_id = ?", params![kind, ref_id]).map_err(said)? > 0)
}

/// The retired ids of one kind, in the order read.
pub fn retired_ids(db: &Connection, kind: &RetirementKind) -> Result<Vec<String>, String> {
    let mut ids = Vec::new();
    each_row(db, "SELECT ref_id FROM retirements WHERE kind = ?", [kind], |r| ids.push(js_text::string(&r["ref_id"]))).map_err(said)?;
    Ok(ids)
}

#[derive(Clone, Debug, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct OpenTopic {
    pub id: Value,
    pub name: Value,
    pub project_path: Value,
    pub session_key: Value,
}

#[derive(Clone, Debug, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct OpenTerminal {
    pub id: Value,
    pub name: Value,
    pub cwd: Value,
    #[serde(rename = "type")]
    pub kind: Value,
    pub status: Value,
    pub topic_id: Value,
}

#[derive(Clone, Debug, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Divergence {
    pub kind: &'static str,
    pub ref_id: String,
    /// "registry-open-fact-retired" or "registry-closed-fact-open".
    pub reason: &'static str,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub label: Option<Value>,
}

#[derive(Clone, Debug, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct OpenInventory {
    pub at: String,
    pub topics: Vec<OpenTopic>,
    pub terminals: Vec<OpenTerminal>,
    pub retired_panes: i64,
    pub divergences: Vec<Divergence>,
}

/// What is open: the registry has the row and the fact has no retirement.
pub fn list_open(db: &Connection) -> Result<OpenInventory, String> {
    let retired_topics: HashSet<String> = retired_ids(db, "topic")?.into_iter().collect();
    let retired_terminals: HashSet<String> = retired_ids(db, "terminal")?.into_iter().collect();

    let mut divergences = Vec::new();
    let mut topics = Vec::new();
    // Row by row: nearly every topic is archived, and only the open ones are kept.
    each_row(db, "SELECT id, name, project_path, session_key, archived FROM topics", [], |r| {
        let id = js_text::string(&r["id"]);
        let archived = r["archived"].as_f64() == Some(1.0);
        let retired = retired_topics.contains(&id);
        let reason = match (archived, retired) {
            (false, true) => Some("registry-open-fact-retired"),
            (true, false) => Some("registry-closed-fact-open"),
            _ => None,
        };
        if let Some(reason) = reason {
            divergences.push(Divergence { kind: "topic", ref_id: id, reason, label: Some(r["name"].clone()) });
        }
        if !archived && !retired {
            topics.push(OpenTopic {
                id: r["id"].clone(),
                name: r["name"].clone(),
                project_path: r["project_path"].clone(),
                session_key: r["session_key"].clone(),
            });
        }
    })
    .map_err(said)?;

    let mut terminals = Vec::new();
    each_row(db, "SELECT id, name, cwd, type, status, topic_id FROM terminal_sessions", [], |r| {
        let id = js_text::string(&r["id"]);
        if retired_terminals.contains(&id) {
            divergences.push(Divergence { kind: "terminal", ref_id: id, reason: "registry-open-fact-retired", label: Some(r["name"].clone()) });
            return;
        }
        terminals.push(OpenTerminal {
            id: r["id"].clone(),
            name: r["name"].clone(),
            cwd: r["cwd"].clone(),
            kind: r["type"].clone(),
            status: r["status"].clone(),
            topic_id: r["topic_id"].clone(),
        });
    })
    .map_err(said)?;

    let retired_panes: i64 = db.query_row("SELECT COUNT(*) AS n FROM retirements WHERE kind = 'pane'", [], |r| r.get(0)).map_err(said)?;
    Ok(OpenInventory { at: js::iso_time(js::now_ms()), topics, terminals, retired_panes, divergences })
}

/// `ReconcileDeps`: what the registries do when something is withdrawn. An `Err`
/// is what the function would have thrown.
pub trait ReconcileDeps {
    /// Archives the whole topic.
    fn archive_topic(&self, topic_id: &str, reason: &str) -> Result<(), String>;
    /// `false` keeps a durable topic out of panel-driven retirement.
    fn should_retire_topic(&self, _topic_id: &str) -> bool {
        true
    }
    /// The `closeArchives` option.
    fn tab_close_archives(&self) -> bool {
        true
    }
    fn restore_topic(&self, _topic_id: &str) -> Result<(), String> {
        Ok(())
    }
    /// Kills the PTY if there is one and drops the row.
    fn retire_terminal(&self, session_id: &str) -> Result<(), String>;
}

/// `CascadeResult` of `pane-retirement-cascade.ts`.
#[derive(Clone, Debug, Default, serde::Deserialize)]
pub struct CascadeResult {
    pub retire: Vec<CascadeItem>,
    pub reopen: Vec<CascadeItem>,
}

#[derive(Clone, Debug, Default, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CascadeItem {
    pub pane_id: String,
    #[serde(default)]
    pub topic_id: Option<String>,
    #[serde(default)]
    pub terminal_session_id: Option<String>,
    /// Only on the retired ones.
    #[serde(default)]
    pub closed_at: Option<f64>,
}

#[derive(Clone, Debug, Default, PartialEq, serde::Serialize)]
pub struct CascadeApplyResult {
    pub panes: usize,
    pub topics: usize,
    pub terminals: usize,
    pub reopened: usize,
}

fn filled(value: &Option<String>) -> Option<&str> {
    value.as_deref().filter(|v| !v.is_empty())
}

/// The fact first, then its consequences; each consequence on its own.
pub fn apply_pane_cascade(db: &Connection, deps: &dyn ReconcileDeps, attention: &dyn AttentionPanes, result: &CascadeResult) -> Result<CascadeApplyResult, String> {
    let mut out = CascadeApplyResult::default();
    // Take-backs first, content included.
    for r in &result.reopen {
        if clear_retirement(db, "pane", &r.pane_id)? {
            out.reopened += 1;
        }
        if let Some(id) = filled(&r.topic_id) {
            clear_retirement(db, "topic", id)?;
        }
        if let Some(id) = filled(&r.terminal_session_id) {
            clear_retirement(db, "terminal", id)?;
        }
    }

    for r in &result.retire {
        let ms = r.closed_at.filter(|ms| ms.is_finite() && ms.abs() <= 8.64e15).ok_or("Invalid Date")?;
        let at = js::iso_time(ms.trunc() as i64);
        if !record_retirement(db, "pane", &r.pane_id, Some(&at), Some("tab-close"))? {
            continue;
        }
        out.panes += 1;
        if let Some(id) = filled(&r.topic_id) {
            if !deps.should_retire_topic(id) {
                clear_retirement(db, "topic", id)?;
            } else if deps.tab_close_archives() {
                record_retirement(db, "topic", id, Some(&at), Some("tab-close"))?;
                match deps.archive_topic(id, "tab-close") {
                    Ok(()) => out.topics += 1,
                    Err(error) => eprintln!("[retirement] cascata topic {id} {error}"),
                }
            }
        }
        if let Some(id) = filled(&r.terminal_session_id) {
            record_retirement(db, "terminal", id, Some(&at), Some("tab-close"))?;
            attention.terminal_pane_tombstoned(id);
            match deps.retire_terminal(id) {
                Ok(()) => out.terminals += 1,
                Err(error) => eprintln!("[retirement] cascata terminale {id} {error}"),
            }
        }
    }
    Ok(out)
}

#[derive(Clone, Debug, Default, PartialEq, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ReconcileResult {
    pub topics_archived: usize,
    pub terminals_retired: usize,
    pub topics_stamped: usize,
    pub examined: usize,
}

/// Brings the registries in line with the fact; run at boot.
pub fn reconcile(db: &Connection, deps: &dyn ReconcileDeps) -> Result<ReconcileResult, String> {
    let inventory = list_open(db)?;
    let now = js::iso_time(js::now_ms());
    let mut out = ReconcileResult { examined: inventory.divergences.len(), ..Default::default() };
    for d in &inventory.divergences {
        let id = d.ref_id.as_str();
        if d.kind == "topic" && !deps.should_retire_topic(id) {
            if d.reason == "registry-open-fact-retired" {
                clear_retirement(db, "topic", id)?;
            } else if let Err(error) = deps.restore_topic(id) {
                eprintln!("[retirement] restore protected topic {id} {error}");
            }
            continue;
        }
        if d.reason == "registry-closed-fact-open" {
            if record_retirement(db, d.kind, id, Some(&now), Some("reconcile:registry"))? {
                out.topics_stamped += 1;
            }
            continue;
        }
        let done = if d.kind == "topic" {
            deps.archive_topic(id, "reconcile:archived").map(|()| out.topics_archived += 1)
        } else {
            deps.retire_terminal(id).map(|()| out.terminals_retired += 1)
        };
        if let Err(error) = done {
            eprintln!("[retirement] reconcile {} {id} {error}", d.kind);
        }
    }
    Ok(out)
}
