//! The fixed rules at the start of a `run_command` (`commandStartRefusal` of
//! `lib/session-policy.ts`): every engine reaches this door, also the ones that
//! never ask for a permission. The rules are the native agent's guards.
//!
//! Nothing here runs a model, so no command counts as reviewed: a leased push of
//! a chat that is not free is refused, as Bun does for those engines.

use std::path::Path;
use std::sync::{Arc, OnceLock};

use serde_json::{Map, Value};
use topics_server_core::rusqlite::{Connection, OptionalExtension};
use topics_server_native_agent::api::{decide, ToolDecision, TurnScope};
use topics_server_native_agent::guard::level_for;
use topics_server_native_agent::host::tools::LiveGuard;
use topics_server_shared::server::autonomy_mode;

const POLICIES: [&str; 4] = ["review", "ask", "auto-apply", "yolo"];

fn policy(value: Option<String>) -> Option<String> {
    value.filter(|v| POLICIES.contains(&v.as_str()))
}

/// `projectForPath`: the longest live project path that is or contains `path`.
fn project_policy(db: &Connection, path: &str) -> Option<String> {
    let mut statement = db.prepare("SELECT path, permission_policy FROM projects WHERE archived = 0").ok()?;
    let rows = statement.query_map([], |r| Ok((r.get::<_, String>(0)?, r.get::<_, Option<String>>(1)?))).ok()?;
    rows.filter_map(Result::ok)
        .filter(|(root, _)| {
            let root = root.trim_end_matches('/');
            path == root || path.strip_prefix(root).is_some_and(|rest| rest.starts_with('/'))
        })
        .max_by_key(|(root, _)| root.len())
        .and_then(|(_, found)| found)
}

/// Is the chat free to act on its own? The policy in force decides (topic,
/// project, app, `review`); only without one, the legacy autonomy level.
fn is_free(db: &Connection, session_key: &str) -> bool {
    let row = db
        .query_row("SELECT permission_policy, project_path FROM topics WHERE session_key = ? LIMIT 1", [session_key], |r| {
            Ok((r.get::<_, Option<String>>(0)?, r.get::<_, Option<String>>(1)?))
        })
        .optional()
        .ok()
        .flatten();
    if let Some((own, path)) = row {
        let effective = policy(own)
            .or_else(|| policy(path.filter(|p| !p.is_empty()).and_then(|p| project_policy(db, &p))))
            .or_else(|| policy(db.query_row("SELECT default_permission_policy FROM app_settings WHERE id = 1", [], |r| r.get(0)).ok().flatten()));
        return effective.as_deref() == Some("yolo");
    }
    // A database from before the policy columns.
    let level: Option<String> = db.query_row("SELECT autonomy_level FROM topics WHERE session_key = ? LIMIT 1", [session_key], |r| r.get(0)).ok().flatten();
    level.filter(|l| ["ask", "auto-apply", "yolo"].contains(&l.as_str())).is_some_and(|l| {
        !autonomy_mode::permission_mode_asks(Some(autonomy_mode::permission_mode_for_autonomy(Some(&l))))
    })
}

/// `TOPICS_LIVE_CHECKOUT`, else the checkout the server runs from.
pub(super) fn production_root(root: &Path) -> Option<String> {
    static FOUND: OnceLock<Option<String>> = OnceLock::new();
    FOUND
        .get_or_init(|| {
            if let Ok(named) = std::env::var("TOPICS_LIVE_CHECKOUT") {
                if !named.is_empty() {
                    return Some(named);
                }
            }
            let out = std::process::Command::new("git").arg("-C").arg(root).args(["rev-parse", "--show-toplevel"]).output().ok()?;
            let top = String::from_utf8_lossy(&out.stdout).trim().to_string();
            (out.status.success() && !top.is_empty()).then_some(top)
        })
        .clone()
}

/// Why this `run_command` may not start, or `None`.
pub(super) fn command_start_refusal(db: &Connection, session_key: &str, command: &str, cwd: &str, production_root: Option<String>) -> Option<String> {
    let mut input = Map::new();
    input.insert("command".into(), Value::from(command));
    let scope = TurnScope { cwd: Some(cwd.to_string()), live_checkout: production_root, live_guard: Some(Arc::new(LiveGuard)), ..TurnScope::default() };
    let judged = |level: &str| match decide("bash", &input, level_for(Some(level)), Some(&scope)) {
        ToolDecision::Deny { reason } => Some(reason),
        ToolDecision::Allow => None,
    };
    let refusal = judged("yolo").or_else(|| if is_free(db, session_key) { None } else { judged("auto-apply") })?;
    Some(format!("permission for mcp__topics__run_command refused by a fixed rule: {refusal}"))
}

#[cfg(all(test, unix))]
mod tests {
    use super::*;

    fn database() -> Connection {
        let db = Connection::open_in_memory().unwrap();
        db.execute_batch(
            "CREATE TABLE topics (session_key TEXT, permission_policy TEXT, project_path TEXT, autonomy_level TEXT);
             CREATE TABLE projects (path TEXT, permission_policy TEXT, archived INTEGER DEFAULT 0);
             CREATE TABLE app_settings (id INTEGER, default_permission_policy TEXT);
             INSERT INTO topics VALUES ('asking', NULL, '/p/a', 'auto-apply'), ('free', 'yolo', '/p/a', 'yolo'), ('project', NULL, '/p/loose/sub', 'auto-apply');
             INSERT INTO projects (path, permission_policy) VALUES ('/p/loose', 'yolo');",
        )
        .unwrap();
        db
    }

    #[test]
    fn a_destructive_command_starts_only_in_a_free_chat() {
        let db = database();
        let judged = |session: &str, command: &str| command_start_refusal(&db, session, command, "/p/a", None);
        let refused = judged("asking", "git push --force origin main").unwrap();
        assert!(refused.starts_with("permission for mcp__topics__run_command refused by a fixed rule: "), "{refused}");
        assert_eq!(judged("free", "git push --force origin main"), None);
        assert_eq!(judged("project", "git push --force origin main"), None);
        assert_eq!(judged("asking", "ls -la"), None);
    }

    #[test]
    fn a_database_without_policies_follows_the_autonomy_level() {
        let db = Connection::open_in_memory().unwrap();
        db.execute_batch("CREATE TABLE topics (session_key TEXT, autonomy_level TEXT); INSERT INTO topics VALUES ('y', 'yolo'), ('a', 'auto-apply');").unwrap();
        assert!(is_free(&db, "y"));
        assert!(!is_free(&db, "unknown"));
    }
}
