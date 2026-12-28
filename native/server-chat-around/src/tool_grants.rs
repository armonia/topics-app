//! Which tools are allowed once and for all (`server/lib/tool-grants.ts`).
//! The one writer of `tool_grants`.

use serde_json::{json, Value};
use topics_server_core::js::iso_time;
use topics_server_core::rusqlite::{self, params, types::Value as SqlValue, Connection};

use crate::tool_output_store::text::{js_trim, sql_json};

/// The hands of Topics inside the chat: never asked about.
pub const TOPICS_BRIDGE_PREFIX: &str = "mcp__topics__";

/// The exception: a verdict on a card merges code.
const ASKED_BRIDGE_TOOLS: [&str; 1] = ["mcp__topics__review_task"];

/// An exact name, or a prefix followed by `*`; a bare `*` matches nothing.
pub fn grant_matches(pattern: &str, tool_name: &str) -> bool {
    let p = js_trim(pattern);
    if p.is_empty() || tool_name.is_empty() {
        return false;
    }
    if p == tool_name {
        return true;
    }
    p.strip_suffix('*').is_some_and(|prefix| !prefix.is_empty() && tool_name.starts_with(prefix))
}

/// `allow` or `ask`.
pub fn decide_grant(tool_name: &str, patterns: &[String]) -> &'static str {
    let name = js_trim(tool_name);
    if name.is_empty() {
        return "ask";
    }
    if name.starts_with(TOPICS_BRIDGE_PREFIX) && !ASKED_BRIDGE_TOOLS.contains(&name) {
        return "allow";
    }
    if patterns.iter().any(|p| grant_matches(p, name)) {
        "allow"
    } else {
        "ask"
    }
}

/// The rules, newest first, as `ToolGrant` objects. No table yet means no rule:
/// the channel then asks.
pub fn list_tool_grants(db: &Connection) -> Vec<Value> {
    let read = || -> rusqlite::Result<Vec<Value>> {
        let mut statement = db.prepare("SELECT pattern, created_at, created_by_session FROM tool_grants ORDER BY created_at DESC")?;
        let rows = statement.query_map([], |row| {
            Ok(json!({
                "pattern": sql_json(row.get::<_, SqlValue>(0)?),
                "createdAt": sql_json(row.get::<_, SqlValue>(1)?),
                "createdBySession": sql_json(row.get::<_, SqlValue>(2)?),
            }))
        })?;
        rows.collect()
    };
    read().unwrap_or_default()
}

pub fn list_grant_patterns(db: &Connection) -> Vec<String> {
    list_tool_grants(db).iter().filter_map(|g| g["pattern"].as_str().map(str::to_string)).collect()
}

/// Writes a rule; a second "always allow" changes nothing.
pub fn add_tool_grant(db: &Connection, pattern: &str, session_key: Option<&str>, now_ms: i64) -> bool {
    let p = js_trim(pattern);
    if p.is_empty() || p == "*" {
        return false;
    }
    db.execute(
        "INSERT OR IGNORE INTO tool_grants (pattern, created_at, created_by_session) VALUES (?, ?, ?)",
        params![p, iso_time(now_ms), session_key],
    )
    .is_ok()
}

/// `true` when a rule was really removed.
pub fn remove_tool_grant(db: &Connection, pattern: &str) -> bool {
    db.execute("DELETE FROM tool_grants WHERE pattern = ?", params![js_trim(pattern)]).is_ok_and(|n| n > 0)
}

pub fn decide_grant_for_tool(db: &Connection, tool_name: &str) -> &'static str {
    decide_grant(tool_name, &list_grant_patterns(db))
}

// ── Grants of one project ("always allow in this project") ──────────────────

/// Patterns granted for one project only; none when the table is missing.
pub fn list_project_grant_patterns(db: &Connection, project_id: &str) -> Vec<String> {
    let read = || -> rusqlite::Result<Vec<String>> {
        let mut statement = db.prepare("SELECT pattern FROM project_tool_grants WHERE project_id = ?")?;
        let rows = statement.query_map([project_id], |row| row.get(0))?;
        rows.collect()
    };
    read().unwrap_or_default()
}

/// Writes a project grant: idempotent, same pattern rules as the global one.
pub fn add_project_tool_grant(db: &Connection, project_id: &str, pattern: &str, session_key: Option<&str>, now_ms: i64) -> bool {
    let p = js_trim(pattern);
    if project_id.is_empty() || p.is_empty() || p == "*" {
        return false;
    }
    db.execute(
        "INSERT OR IGNORE INTO project_tool_grants (project_id, pattern, created_at, created_by_session) VALUES (?, ?, ?, ?)",
        params![project_id, p, iso_time(now_ms), session_key],
    )
    .is_ok()
}

/// The decision with the project's own grants added to the global ones.
pub fn decide_grant_for_tool_in_project(db: &Connection, tool_name: &str, project_id: Option<&str>) -> &'static str {
    let mut patterns = list_grant_patterns(db);
    if let Some(project_id) = project_id.filter(|p| !p.is_empty()) {
        patterns.extend(list_project_grant_patterns(db, project_id));
    }
    decide_grant(tool_name, &patterns)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_project_grant_holds_in_its_project_only() {
        let db = Connection::open_in_memory().unwrap();
        assert!(!add_project_tool_grant(&db, "p", "Edit", None, 0), "no table, nothing written");
        db.execute_batch("CREATE TABLE project_tool_grants (project_id TEXT, pattern TEXT, created_at TEXT, created_by_session TEXT, PRIMARY KEY (project_id, pattern))").unwrap();
        assert!(add_project_tool_grant(&db, "p", " Edit ", Some("k"), 0) && add_project_tool_grant(&db, "p", "Edit", None, 1));
        assert!(!add_project_tool_grant(&db, "p", "*", None, 0));
        assert_eq!(db.query_row("SELECT COUNT(*) FROM project_tool_grants", [], |r| r.get::<_, i64>(0)).unwrap(), 1);
        assert_eq!(decide_grant_for_tool_in_project(&db, "Edit", Some("p")), "allow");
        assert_eq!(decide_grant_for_tool_in_project(&db, "Edit", Some("q")), "ask");
        assert_eq!(decide_grant_for_tool_in_project(&db, "Edit", None), "ask");
    }

    #[test]
    fn a_global_grant_is_one_row_until_it_is_taken_back() {
        let db = Connection::open_in_memory().unwrap();
        db.execute_batch("CREATE TABLE tool_grants (pattern TEXT PRIMARY KEY, created_at TEXT, created_by_session TEXT)").unwrap();
        let rows = || db.query_row("SELECT COUNT(*) FROM tool_grants", [], |r| r.get::<_, i64>(0)).unwrap();
        assert!(add_tool_grant(&db, " Edit ", Some("k"), 0) && add_tool_grant(&db, "Edit", None, 1));
        assert!(!add_tool_grant(&db, "*", None, 0));
        assert_eq!(rows(), 1);
        assert!(remove_tool_grant(&db, "Edit"));
        assert_eq!(rows(), 0);
    }
}
