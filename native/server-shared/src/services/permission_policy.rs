//! `server/lib/permission-policy.ts`, the part the project writes need: who
//! hands which policy to a chat, and which chats a write would loosen.
//!
//! A chat's policy is its own, else its project's, else the app-wide default,
//! else `review`. The judging of a single tool call is not here.

use std::collections::HashMap;

use topics_server_core::rusqlite::{self, params, Connection, OptionalExtension};

/// Longest project rules text the reviewer is given (UTF-16 units).
pub const MAX_PERMISSION_RULES_CHARS: usize = 2000;

/// From the tightest to the loosest.
const LOOSENESS: [&str; 4] = ["ask", "review", "auto-apply", "yolo"];
const DEFAULT_POLICY: &str = "review";

pub fn is_permission_policy(value: &str) -> bool {
    LOOSENESS.contains(&value)
}

/// First valid link of the chain wins.
fn resolve_chain(chain: &[Option<&str>]) -> &'static str {
    chain.iter().flatten().find_map(|link| LOOSENESS.into_iter().find(|p| p == link)).unwrap_or(DEFAULT_POLICY)
}

fn looseness(policy: &str) -> usize {
    LOOSENESS.iter().position(|p| *p == policy).unwrap_or(0)
}

/// `review` is stored as `auto-apply` by the readers that predate the policy.
pub fn legacy_autonomy_for_policy(policy: &str) -> &str {
    if policy == "review" { "auto-apply" } else { policy }
}

/// What a chat needs to be judged: its own pin and where it works.
#[derive(Clone, Debug, Default)]
pub struct PolicyRow {
    pub id: String,
    pub permission_policy: Option<String>,
    pub project_path: Option<String>,
}

/// A hypothetical change to the set of live projects, judged before it happens.
#[derive(Clone, Debug, Default)]
pub struct PolicyWorld {
    /// A project that stops counting (archived, deleted).
    pub drop_project_id: Option<String>,
    /// Projects that start counting: path and own policy.
    pub add_projects: Vec<(String, Option<String>)>,
}

/// Every topic, archived ones too. A database that cannot answer has none.
pub fn all_topic_rows(db: &Connection) -> Vec<PolicyRow> {
    let read = || -> rusqlite::Result<Vec<PolicyRow>> {
        let mut statement = db.prepare("SELECT id, permission_policy, project_path FROM topics")?;
        let rows = statement
            .query_map([], |r| Ok(PolicyRow { id: r.get(0)?, permission_policy: r.get(1)?, project_path: r.get(2)? }))?
            .collect();
        rows
    };
    read().unwrap_or_default()
}

fn global_policy(db: &Connection) -> &'static str {
    let found = db
        .query_row("SELECT default_permission_policy FROM app_settings WHERE id = 1", [], |r| r.get::<_, Option<String>>(0))
        .optional()
        .ok()
        .flatten()
        .flatten();
    resolve_chain(&[found.as_deref()])
}

/// The effective policy of many chats at once, in the given world.
pub fn effective_policies(db: &Connection, rows: &[PolicyRow], world: &PolicyWorld) -> HashMap<String, &'static str> {
    let live = || -> rusqlite::Result<Vec<(String, String, Option<String>)>> {
        let mut statement = db.prepare("SELECT id, path, permission_policy FROM projects WHERE archived = 0")?;
        let found = statement.query_map([], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)))?.collect();
        found
    };
    // No projects table: only the default counts.
    let mut projects: Vec<(String, Option<String>)> = live()
        .unwrap_or_default()
        .into_iter()
        .filter(|(id, _, _)| world.drop_project_id.as_deref() != Some(id.as_str()))
        .map(|(_, path, policy)| (path, policy))
        .collect();
    projects.extend(world.add_projects.iter().cloned());
    let fallback = global_policy(db);
    rows.iter()
        .map(|row| {
            let here = row.project_path.as_deref().filter(|p| !p.is_empty());
            let mut best: Option<(usize, Option<&str>)> = None;
            if let Some(here) = here {
                for (path, policy) in &projects {
                    let base = path.trim_end_matches('/');
                    let inside = here == base || here.strip_prefix(base).is_some_and(|rest| rest.starts_with('/'));
                    if inside && best.is_none_or(|(len, _)| base.len() > len) {
                        best = Some((base.len(), policy.as_deref()));
                    }
                }
            }
            let policy = resolve_chain(&[row.permission_policy.as_deref(), best.and_then(|b| b.1), Some(fallback)]);
            (row.id.clone(), policy)
        })
        .collect()
}

/// The chats whose effective policy got looser between two snapshots.
pub fn widened_chats(before: &HashMap<String, &'static str>, after: &HashMap<String, &'static str>) -> Vec<String> {
    before
        .iter()
        .filter(|(id, was)| after.get(*id).is_some_and(|now| looseness(now) > looseness(was)))
        .map(|(id, _)| id.clone())
        .collect()
}

/// Whether a change to the set of live projects would loosen any chat.
pub fn world_widens(db: &Connection, world: &PolicyWorld) -> bool {
    let rows = all_topic_rows(db);
    let before = effective_policies(db, &rows, &PolicyWorld::default());
    !widened_chats(&before, &effective_policies(db, &rows, world)).is_empty()
}

fn pin(db: &Connection, topic_id: &str, policy: &str) -> rusqlite::Result<()> {
    db.execute(
        "UPDATE topics SET permission_policy = ?, autonomy_level = ? WHERE id = ?",
        params![policy, legacy_autonomy_for_policy(policy), topic_id],
    )?;
    Ok(())
}

/// A write nobody can sign: it goes through, and every chat it would have
/// loosened is pinned to the policy it had.
pub fn write_keeping_policies<T, E: From<rusqlite::Error>>(db: &Connection, write: impl FnOnce() -> Result<T, E>) -> Result<T, E> {
    let before = effective_policies(db, &all_topic_rows(db), &PolicyWorld::default());
    let out = write()?;
    let after = effective_policies(db, &all_topic_rows(db), &PolicyWorld::default());
    for id in widened_chats(&before, &after) {
        if let Some(kept) = before.get(&id) {
            pin(db, &id, kept)?;
        }
    }
    Ok(out)
}

/// A chat moving to another folder without a signature (`topics-projects.ts`):
/// when the new project would hand it a looser policy it keeps the one it had,
/// written on its row. Returns the legacy autonomy level of the kept policy.
pub fn keep_policy_on_move(db: &Connection, topic_id: &str, to: &str) -> rusqlite::Result<Option<String>> {
    let found = db
        .query_row("SELECT permission_policy, project_path FROM topics WHERE id = ?", [topic_id], |r| {
            Ok(PolicyRow { id: topic_id.to_owned(), permission_policy: r.get(0)?, project_path: r.get(1)? })
        })
        .optional();
    // A database from before the policy has nothing to keep.
    let Ok(Some(row)) = found else { return Ok(None) };
    let was = effective_policies(db, std::slice::from_ref(&row), &PolicyWorld::default());
    let moved = PolicyRow { project_path: Some(to.to_owned()), ..row };
    let now = effective_policies(db, &[moved], &PolicyWorld::default());
    let Some(kept) = was.get(topic_id).filter(|_| !widened_chats(&was, &now).is_empty()) else { return Ok(None) };
    pin(db, topic_id, kept)?;
    Ok(Some(legacy_autonomy_for_policy(kept).to_owned()))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn db() -> Connection {
        let db = Connection::open_in_memory().unwrap();
        db.execute_batch(
            "CREATE TABLE projects (id TEXT, path TEXT, permission_policy TEXT, archived INTEGER NOT NULL DEFAULT 0);
             CREATE TABLE topics (id TEXT, project_path TEXT, permission_policy TEXT, autonomy_level TEXT);
             CREATE TABLE app_settings (id INTEGER, default_permission_policy TEXT);
             INSERT INTO projects (id, path, permission_policy) VALUES ('strict', '/w/strict', 'ask'), ('loose', '/w/loose/', 'yolo');
             INSERT INTO topics VALUES ('a', '/w/strict/sub', NULL, 'auto-apply'), ('pinned', '/w/strict', 'yolo', 'yolo'), ('b', '/w/other', NULL, NULL);",
        )
        .unwrap();
        db
    }

    fn row(db: &Connection, id: &str) -> (Option<String>, Option<String>) {
        db.query_row("SELECT permission_policy, autonomy_level FROM topics WHERE id = ?", [id], |r| Ok((r.get(0)?, r.get(1)?))).unwrap()
    }

    #[test]
    fn a_world_that_loosens_a_chat_is_seen() {
        let db = db();
        let drop = |id: &str| PolicyWorld { drop_project_id: Some(id.into()), ..Default::default() };
        assert!(world_widens(&db, &drop("strict")));
        assert!(!world_widens(&db, &drop("loose")));
        let add = |path: &str, policy: Option<&str>| PolicyWorld { add_projects: vec![(path.into(), policy.map(str::to_owned))], ..Default::default() };
        // Registering a nested folder with no policy of its own lifts `a` from ask to review.
        assert!(world_widens(&db, &add("/w/strict/sub", None)));
        assert!(!world_widens(&db, &add("/w/other", Some("ask"))));
    }

    #[test]
    fn an_unsigned_write_and_move_keep_the_tighter_policy() {
        let db = db();
        write_keeping_policies::<_, rusqlite::Error>(&db, || db.execute("UPDATE projects SET archived = 1 WHERE id = 'strict'", [])).unwrap();
        assert_eq!(row(&db, "a"), (Some("ask".into()), Some("ask".into())));
        assert_eq!(row(&db, "b"), (None, None));

        assert_eq!(keep_policy_on_move(&db, "b", "/w/loose/x").unwrap(), Some("auto-apply".into()));
        assert_eq!(row(&db, "b").0.as_deref(), Some("review"));
        assert_eq!(keep_policy_on_move(&db, "a", "/w/loose").unwrap(), None);
    }
}
