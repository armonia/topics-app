//! `server/lib/permission-policy.ts`: how a chat asks for permission.
//!
//! The policy lives in nullable columns next to the legacy autonomy level; NULL
//! follows the next level up: topic -> project -> app setting -> `review`.
//!
//! A database the migration has not reached has none of those columns. There is
//! then no policy to apply and the stored level keeps deciding, as before.

use std::collections::HashMap;

use topics_server_core::rusqlite::{self, params, Connection, OptionalExtension};

pub const PERMISSION_POLICY_VALUES: [&str; 4] = ["review", "ask", "auto-apply", "yolo"];
pub const DEFAULT_PERMISSION_POLICY: &str = "review";
/// `ask < review < auto-apply < yolo`: a higher index leaves less control to the person.
const LOOSENESS: [&str; 4] = ["ask", "review", "auto-apply", "yolo"];

pub fn permission_policy(value: &str) -> Option<&'static str> {
    PERMISSION_POLICY_VALUES.into_iter().find(|p| *p == value)
}

/// First valid link of the chain wins; anything unknown counts as "not set".
pub fn resolve_policy_chain(chain: &[Option<&str>]) -> &'static str {
    chain.iter().flatten().find_map(|link| permission_policy(link)).unwrap_or(DEFAULT_PERMISSION_POLICY)
}

pub fn policy_looseness(policy: &str) -> usize {
    LOOSENESS.iter().position(|p| *p == policy).unwrap_or(0)
}

/// The level kept in step for readers that predate the policy.
pub fn legacy_autonomy_for_policy(policy: &str) -> &'static str {
    match policy {
        "ask" => "ask",
        "yolo" => "yolo",
        _ => "auto-apply",
    }
}

/// Whether the policy columns exist in this database.
pub fn has_policy_columns(db: &Connection) -> bool {
    db.prepare("SELECT permission_policy FROM topics LIMIT 0").is_ok()
}

struct Project {
    id: String,
    path: String,
    policy: Option<String>,
    rules: Option<String>,
}

fn live_projects(db: &Connection) -> rusqlite::Result<Vec<Project>> {
    // `permission_rules` came with the policy columns; a database without it has no rules.
    let rules = if db.prepare("SELECT permission_rules FROM projects LIMIT 0").is_ok() { "permission_rules" } else { "NULL" };
    let mut statement = db.prepare(&format!("SELECT id, path, permission_policy, {rules} FROM projects WHERE archived = 0"))?;
    let rows = statement.query_map([], |r| Ok(Project { id: r.get(0)?, path: r.get(1)?, policy: r.get(2)?, rules: r.get(3)? }))?;
    rows.collect()
}

/// Exact path first, then the longest project path that contains it (a worktree lives under its repo).
fn best_project<'a>(projects: &'a [Project], here: Option<&str>) -> Option<&'a Project> {
    // Windows writes the same folder with either separator.
    let spelled = |p: &str| if cfg!(windows) { p.replace('\\', "/") } else { p.to_string() };
    let here = spelled(here.filter(|p| !p.is_empty())?);
    let mut best: Option<(&Project, usize)> = None;
    for project in projects {
        let base = spelled(&project.path);
        let base = base.trim_end_matches('/');
        let inside = here == base || here.strip_prefix(base).is_some_and(|rest| rest.starts_with('/'));
        if inside && best.is_none_or(|(_, len)| base.len() > len) {
            best = Some((project, base.len()));
        }
    }
    best.map(|(project, _)| project)
}

/// The id of the live project a working directory belongs to.
pub fn project_id_for_path(db: &Connection, project_path: Option<&str>) -> Option<String> {
    let projects = live_projects(db).ok()?;
    best_project(&projects, project_path).map(|p| p.id.clone())
}

/// Longest project rules text the reviewer is given, in UTF-16 units.
pub const MAX_PERMISSION_RULES_CHARS: usize = 2000;

/// The plain-words rules of the project a path belongs to, trimmed and cut.
pub fn rules_for_path(db: &Connection, project_path: Option<&str>) -> String {
    let projects = live_projects(db).unwrap_or_default();
    let rules = best_project(&projects, project_path).and_then(|p| p.rules.as_deref()).unwrap_or_default();
    let mut units = 0;
    rules
        .trim()
        .chars()
        .take_while(|c| {
            units += c.len_utf16();
            units <= MAX_PERMISSION_RULES_CHARS
        })
        .collect()
}

/// `readDispatchBinding(…).dispatched`: a board card's agent works in this session.
pub fn is_card_session(db: &Connection, session_key: &str) -> bool {
    let topic: Option<String> = db.query_row("SELECT id FROM topics WHERE session_key = ? LIMIT 1", [session_key], |r| r.get(0)).optional().unwrap_or_default();
    let Some(topic) = topic else { return false };
    [
        "SELECT 1 FROM tasks WHERE assigned_topic_id = ? LIMIT 1",
        "SELECT 1 FROM task_attempts a CROSS JOIN tasks k ON k.id = a.task_id WHERE a.topic_id = ? LIMIT 1",
    ]
    .iter()
    .any(|sql| db.query_row(sql, [&topic], |_| Ok(())).is_ok())
}

/// The app-wide default, or `review`.
pub fn global_permission_policy(db: &Connection) -> &'static str {
    let row: Option<String> = db
        .query_row("SELECT default_permission_policy FROM app_settings WHERE id = 1", [], |r| r.get::<_, Option<String>>(0))
        .optional()
        .ok()
        .flatten()
        .flatten();
    resolve_policy_chain(&[row.as_deref()])
}

/// The policy a project hands to its topics (its own, else the global one).
pub fn project_default_policy(db: &Connection, project_path: Option<&str>) -> &'static str {
    let projects = live_projects(db).unwrap_or_default();
    let own = best_project(&projects, project_path).and_then(|p| p.policy.as_deref());
    resolve_policy_chain(&[own, Some(global_permission_policy(db))])
}

/// The policy in force for a topic row.
pub fn effective_policy_for_topic(db: &Connection, policy: Option<&str>, project_path: Option<&str>) -> &'static str {
    resolve_policy_chain(&[policy, Some(project_default_policy(db, project_path))])
}

/// The level a turn runs at: the policy in force, or the stored level on a database without policies.
pub fn effective_level(db: &Connection, stored_level: Option<&str>, policy: Option<&str>, project_path: Option<&str>) -> Option<String> {
    if !has_policy_columns(db) {
        return stored_level.map(str::to_string);
    }
    Some(effective_policy_for_topic(db, policy, project_path).to_string())
}

/// `level`, `policy`, `project_path` of the chat of a session, the policy NULL on a database without it.
pub fn session_row(db: &Connection, session_key: &str) -> Option<(Option<String>, Option<String>, Option<String>)> {
    let policy = if has_policy_columns(db) { "permission_policy" } else { "NULL" };
    let sql = format!("SELECT autonomy_level, {policy}, project_path FROM topics WHERE session_key = ? LIMIT 1");
    db.query_row(&sql, [session_key], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?))).optional().ok().flatten()
}

/// What a chat needs to be judged.
#[derive(Debug, Clone)]
pub struct PolicyRow {
    pub id: String,
    pub policy: Option<String>,
    pub project_path: Option<String>,
}

/// Every topic, archived ones too (a card's chat is born archived and keeps running).
pub fn all_topic_rows(db: &Connection) -> Vec<PolicyRow> {
    let read = || -> rusqlite::Result<Vec<PolicyRow>> {
        let mut statement = db.prepare("SELECT id, permission_policy, project_path FROM topics")?;
        let rows = statement.query_map([], |r| Ok(PolicyRow { id: r.get(0)?, policy: r.get(1)?, project_path: r.get(2)? }))?;
        rows.collect()
    };
    read().unwrap_or_default()
}

/// The effective policy of many chats at once.
pub fn effective_policies(db: &Connection, rows: &[PolicyRow]) -> HashMap<String, &'static str> {
    let projects = live_projects(db).unwrap_or_default();
    let fallback = global_permission_policy(db);
    rows.iter()
        .map(|row| {
            let own = best_project(&projects, row.project_path.as_deref()).and_then(|p| p.policy.as_deref());
            (row.id.clone(), resolve_policy_chain(&[row.policy.as_deref(), own, Some(fallback)]))
        })
        .collect()
}

/// The chats whose effective policy got looser (a chat missing from either side is not judged).
pub fn widened_chats(before: &HashMap<String, &'static str>, after: &HashMap<String, &'static str>) -> Vec<String> {
    before
        .iter()
        .filter(|(id, was)| after.get(*id).is_some_and(|now| policy_looseness(now) > policy_looseness(was)))
        .map(|(id, _)| id.clone())
        .collect()
}

/// A write nobody can sign: it goes through, and every chat it would have loosened is pinned to the policy it had.
pub fn write_keeping_policies<T>(db: &Connection, write: impl FnOnce() -> T) -> T {
    if !has_policy_columns(db) {
        return write();
    }
    let before = effective_policies(db, &all_topic_rows(db));
    let out = write();
    for id in widened_chats(&before, &effective_policies(db, &all_topic_rows(db))) {
        let Some(kept) = before.get(&id) else { continue };
        if let Err(error) = db.execute(
            "UPDATE topics SET permission_policy = ?, autonomy_level = ? WHERE id = ?",
            params![kept, legacy_autonomy_for_policy(kept), id],
        ) {
            eprintln!("[permissions] chat {id} could not be pinned: {error}");
        }
    }
    out
}

/// Holds one chat to a policy, with the level kept in step.
pub fn pin_session_policy(db: &Connection, session_key: &str, policy: &str) -> rusqlite::Result<usize> {
    let sql = "UPDATE topics SET permission_policy = ?, autonomy_level = ? WHERE session_key = ?";
    db.execute(sql, params![policy, legacy_autonomy_for_policy(policy), session_key])
}

/// What a chat born from another is pinned to; `None` = it follows its default (the parent is not tighter).
pub fn child_policy_pin(db: &Connection, parent_policy: Option<&str>, parent_project: Option<&str>, child_project: Option<&str>) -> Option<&'static str> {
    if !has_policy_columns(db) {
        return None;
    }
    let own = project_default_policy(db, child_project);
    let from_parent = effective_policy_for_topic(db, parent_policy, parent_project);
    (policy_looseness(from_parent) < policy_looseness(own)).then_some(from_parent)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn db() -> Connection {
        let db = Connection::open_in_memory().unwrap();
        db.execute_batch(
            "CREATE TABLE topics (id TEXT PRIMARY KEY, session_key TEXT, autonomy_level TEXT, permission_policy TEXT, project_path TEXT);
             CREATE TABLE projects (id TEXT, path TEXT, permission_policy TEXT, archived INTEGER);
             CREATE TABLE app_settings (id INTEGER, default_permission_policy TEXT);
             INSERT INTO projects VALUES ('p', '/repo/', 'ask', 0), ('q', '/repo/inner', NULL, 0), ('gone', '/old', 'yolo', 1);",
        )
        .unwrap();
        db
    }

    #[test]
    fn the_chain_goes_topic_project_app_review() {
        let db = db();
        assert_eq!(effective_policy_for_topic(&db, None, None), "review");
        assert_eq!(effective_policy_for_topic(&db, None, Some("/repo/wt")), "ask");
        // The longest project path wins, and its NULL falls to the app default.
        assert_eq!(effective_policy_for_topic(&db, None, Some("/repo/inner/x")), "review");
        assert_eq!(effective_policy_for_topic(&db, Some("yolo"), Some("/repo")), "yolo");
        assert_eq!(effective_policy_for_topic(&db, None, Some("/old")), "review");
        db.execute("INSERT INTO app_settings VALUES (1, 'auto-apply')", []).unwrap();
        assert_eq!(effective_policy_for_topic(&db, Some("nonsense"), None), "auto-apply");
        assert_eq!(effective_level(&db, Some("yolo"), None, Some("/repo")).as_deref(), Some("ask"));
    }

    /// Unmatched, a folder fell back to the app default, looser than its project.
    #[cfg(windows)]
    #[test]
    fn a_folder_under_a_project_is_held_to_it_however_windows_writes_it() {
        let db = db();
        db.execute("INSERT INTO projects VALUES ('w', 'C:\\work\\app', 'ask', 0)", []).unwrap();
        for here in ["C:\\work\\app", "C:\\work\\app\\wt\\x", "C:/work/app/wt"] {
            assert_eq!(effective_policy_for_topic(&db, None, Some(here)), "ask", "{here}");
        }
        assert_eq!(effective_policy_for_topic(&db, None, Some("C:\\work\\application")), "review");
    }

    #[test]
    fn a_child_never_outranks_its_parent() {
        let db = db();
        assert_eq!(child_policy_pin(&db, Some("ask"), None, None), Some("ask"));
        assert_eq!(child_policy_pin(&db, Some("yolo"), None, None), None);
        assert_eq!(child_policy_pin(&db, None, Some("/repo"), None), Some("ask"));
    }

    #[test]
    fn an_unsigned_write_pins_what_it_would_loosen() {
        let db = db();
        db.execute("INSERT INTO topics VALUES ('t', 'k', 'auto-apply', NULL, '/repo')", []).unwrap();
        write_keeping_policies(&db, || db.execute("UPDATE projects SET archived = 1 WHERE id = 'p'", []).unwrap());
        assert_eq!(session_row(&db, "k"), Some((Some("ask".into()), Some("ask".into()), Some("/repo".into()))));
    }

    #[test]
    fn without_the_columns_the_stored_level_decides() {
        let db = Connection::open_in_memory().unwrap();
        db.execute_batch("CREATE TABLE topics (session_key TEXT, autonomy_level TEXT, project_path TEXT); INSERT INTO topics VALUES ('k', 'yolo', NULL)").unwrap();
        assert_eq!(effective_level(&db, Some("yolo"), None, None).as_deref(), Some("yolo"));
        assert_eq!(child_policy_pin(&db, None, None, None), None);
        assert_eq!(session_row(&db, "k"), Some((Some("yolo".into()), None, None)));
    }
}
