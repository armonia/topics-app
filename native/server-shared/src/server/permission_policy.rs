//! `server/lib/permission-policy.ts` and `permission-widening.ts`: how a chat
//! asks for permission. `topics.permission_policy`, `projects.permission_policy`
//! and `app_settings.default_permission_policy`; NULL follows the next level up:
//! topic -> project -> app setting -> `review`.

use serde_json::Value;
use topics_server_core::rusqlite::{params, Connection, OptionalExtension};

use super::person_signature::person_only_body;

/// In order of how little stays with the person: the later, the looser.
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord)]
pub enum Policy {
    Ask,
    Review,
    AutoApply,
    Yolo,
}

/// The policy of a fresh install, and of anything nobody chose.
pub const DEFAULT_PERMISSION_POLICY: Policy = Policy::Review;

/// Longest project rules text the reviewer is given, in UTF-16 units.
pub const MAX_PERMISSION_RULES_CHARS: usize = 2000;

impl Policy {
    pub fn parse(value: &str) -> Option<Policy> {
        match value {
            "ask" => Some(Policy::Ask),
            "review" => Some(Policy::Review),
            "auto-apply" => Some(Policy::AutoApply),
            "yolo" => Some(Policy::Yolo),
            _ => None,
        }
    }

    pub fn as_str(self) -> &'static str {
        match self {
            Policy::Ask => "ask",
            Policy::Review => "review",
            Policy::AutoApply => "auto-apply",
            Policy::Yolo => "yolo",
        }
    }

    /// The autonomy level kept in sync for readers that predate the policy.
    pub fn legacy_autonomy(self) -> &'static str {
        match self {
            Policy::Review => "auto-apply",
            other => other.as_str(),
        }
    }
}

/// First valid link of the chain wins; anything unknown counts as "not set".
pub fn resolve_chain<'a>(chain: impl IntoIterator<Item = Option<&'a str>>) -> Policy {
    chain.into_iter().flatten().find_map(Policy::parse).unwrap_or(DEFAULT_PERMISSION_POLICY)
}

#[derive(Debug, Clone, Default)]
pub struct Project {
    pub id: String,
    pub path: String,
    pub policy: Option<String>,
    pub rules: Option<String>,
}

/// The live projects. No table yet means none: only the default counts.
fn projects(db: &Connection) -> Vec<Project> {
    let read = || -> topics_server_core::rusqlite::Result<Vec<Project>> {
        let mut statement = db.prepare("SELECT id, path, permission_policy, permission_rules FROM projects WHERE archived = 0")?;
        let rows = statement.query_map([], |r| {
            Ok(Project { id: r.get(0)?, path: r.get::<_, Option<String>>(1)?.unwrap_or_default(), policy: r.get(2).unwrap_or_default(), rules: r.get(3).unwrap_or_default() })
        })?;
        rows.collect()
    };
    read().unwrap_or_default()
}

/// The longest project path that is `here` or contains it (a worktree lives under its repo).
fn containing<'a>(projects: &'a [Project], here: &str) -> Option<&'a Project> {
    let mut best: Option<(&Project, usize)> = None;
    for project in projects {
        let base = project.path.trim_end_matches('/');
        let holds = here == base || here.strip_prefix(base).is_some_and(|rest| rest.starts_with('/'));
        if holds && best.is_none_or(|(_, len)| base.len() > len) {
            best = Some((project, base.len()));
        }
    }
    best.map(|(p, _)| p)
}

pub fn project_for_path(db: &Connection, path: Option<&str>) -> Option<Project> {
    let path = path.filter(|p| !p.is_empty())?;
    containing(&projects(db), path).cloned()
}

/// The app-wide default, or `review`.
pub fn global_policy(db: &Connection) -> Policy {
    let row: Option<Option<String>> = db
        .query_row("SELECT default_permission_policy FROM app_settings WHERE id = 1", [], |r| r.get(0))
        .optional()
        .unwrap_or_default();
    resolve_chain([row.flatten().as_deref()])
}

/// The policy a project hands to its topics (its own, else the global one).
pub fn project_default_policy(db: &Connection, path: Option<&str>) -> Policy {
    let own = project_for_path(db, path).and_then(|p| p.policy);
    own.as_deref().and_then(Policy::parse).unwrap_or_else(|| global_policy(db))
}

/// The policy in force for a topic.
pub fn effective_policy(db: &Connection, policy: Option<&str>, project_path: Option<&str>) -> Policy {
    policy.and_then(Policy::parse).unwrap_or_else(|| project_default_policy(db, project_path))
}

/// The plain-words rules of the project a path belongs to, trimmed.
pub fn rules_for_path(db: &Connection, path: Option<&str>) -> String {
    let rules = project_for_path(db, path).and_then(|p| p.rules).unwrap_or_default();
    let mut units = 0;
    rules.trim().chars().take_while(|c| {
        units += c.len_utf16();
        units <= MAX_PERMISSION_RULES_CHARS
    })
    .collect()
}

/// The effective policy of a session's topic: what a CLI is started with.
/// `None` without a topic, or on a database that has no policy yet.
pub fn session_policy(db: &Connection, session_key: &str) -> Option<Policy> {
    let row: Option<(Option<String>, Option<String>)> = db
        .query_row("SELECT permission_policy, project_path FROM topics WHERE session_key = ? LIMIT 1", [session_key], |r| Ok((r.get(0)?, r.get(1)?)))
        .optional()
        .unwrap_or_default();
    row.map(|(policy, path)| effective_policy(db, policy.as_deref(), path.as_deref()))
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

/// What a chat needs to be judged: its own pin and where it works.
#[derive(Debug, Clone)]
pub struct PolicyRow {
    pub id: String,
    pub policy: Option<String>,
    pub project_path: Option<String>,
}

/// A hypothetical change to the set of live projects, for judging a write before it happens.
#[derive(Debug, Clone, Default)]
pub struct PolicyWorld {
    /// A project that stops counting (archived).
    pub drop_project_id: Option<String>,
    /// Projects that start counting (registered, restored): path and policy.
    pub add_projects: Vec<(String, Option<String>)>,
    /// A different app-wide default.
    pub global: Option<Policy>,
}

/// The chats in play, archived ones too (a card's chat is born archived and keeps running).
pub fn all_topic_rows(db: &Connection) -> Vec<PolicyRow> {
    let read = || -> topics_server_core::rusqlite::Result<Vec<PolicyRow>> {
        let mut statement = db.prepare("SELECT id, permission_policy, project_path FROM topics")?;
        let rows = statement.query_map([], |r| Ok(PolicyRow { id: r.get(0)?, policy: r.get(1)?, project_path: r.get(2)? }))?;
        rows.collect()
    };
    read().unwrap_or_default()
}

/// The effective policy of many chats at once, in the given (possibly hypothetical) world.
pub fn effective_policies(db: &Connection, rows: &[PolicyRow], world: &PolicyWorld) -> Vec<(String, Policy)> {
    let mut live = projects(db);
    live.retain(|p| Some(&p.id) != world.drop_project_id.as_ref());
    live.extend(world.add_projects.iter().map(|(path, policy)| Project { path: path.clone(), policy: policy.clone(), ..Project::default() }));
    let fallback = world.global.unwrap_or_else(|| global_policy(db));
    rows.iter()
        .map(|row| {
            let project = row.project_path.as_deref().filter(|p| !p.is_empty()).and_then(|here| containing(&live, here));
            let chain = [row.policy.as_deref(), project.and_then(|p| p.policy.as_deref())];
            (row.id.clone(), chain.into_iter().flatten().find_map(Policy::parse).unwrap_or(fallback))
        })
        .collect()
}

/// The chats whose effective policy got looser (a chat missing from either snapshot is not judged).
pub fn widened_chats(before: &[(String, Policy)], after: &[(String, Policy)]) -> Vec<String> {
    let after: std::collections::HashMap<&str, Policy> = after.iter().map(|(id, p)| (id.as_str(), *p)).collect();
    before.iter().filter(|(id, was)| after.get(id.as_str()).is_some_and(|now| now > was)).map(|(id, _)| id.clone()).collect()
}

/// The 403 body when `after` widens any chat of `before` and the caller is not a
/// verified person; `None` when the write may go on. Tightening is always free.
pub fn widening_refusal(before: &[(String, Policy)], after: &[(String, Policy)], verified_person: bool, what: &str, relay_url: Option<&str>) -> Option<Value> {
    (!verified_person && !widened_chats(before, after).is_empty()).then(|| person_only_body(what, relay_url))
}

/// A write nobody can sign (an automatic registration, a card moved to another
/// board): it goes through, and every chat it would have loosened is pinned to
/// the policy it had.
pub fn write_keeping_policies<T>(db: &Connection, write: impl FnOnce() -> T) -> topics_server_core::rusqlite::Result<T> {
    let before = effective_policies(db, &all_topic_rows(db), &PolicyWorld::default());
    let out = write();
    let after = effective_policies(db, &all_topic_rows(db), &PolicyWorld::default());
    let widened = widened_chats(&before, &after);
    for (id, kept) in before.iter().filter(|(id, _)| widened.contains(id)) {
        db.execute("UPDATE topics SET permission_policy = ?, autonomy_level = ? WHERE id = ?", params![kept.as_str(), kept.legacy_autonomy(), id])?;
    }
    Ok(out)
}

/// What a chat born from another chat is pinned to: never looser than its
/// creator, nor than what its own project would give it. `None`: it follows its default.
pub fn child_policy_pin(db: &Connection, parent: Option<(Option<&str>, Option<&str>)>, child_project_path: Option<&str>) -> Option<Policy> {
    let (policy, path) = parent?;
    let own = project_default_policy(db, child_project_path);
    let from_parent = effective_policy(db, policy, path);
    (from_parent < own).then_some(from_parent)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn db() -> Connection {
        let db = Connection::open_in_memory().unwrap();
        db.execute_batch(
            "CREATE TABLE topics (id TEXT, permission_policy TEXT, project_path TEXT, autonomy_level TEXT);
             CREATE TABLE projects (id TEXT, path TEXT, permission_policy TEXT, permission_rules TEXT, archived INTEGER);
             CREATE TABLE app_settings (id INTEGER, default_permission_policy TEXT);
             INSERT INTO app_settings VALUES (1, NULL);
             INSERT INTO projects VALUES ('p', '/w/repo/', 'ask', '  ask before a deploy ', 0);
             INSERT INTO topics VALUES ('a', NULL, '/w/repo/wt', 'auto-apply'), ('b', 'yolo', '/w/repo', 'yolo'), ('c', NULL, '/w/repository', 'auto-apply');",
        )
        .unwrap();
        db
    }

    #[test]
    fn the_chain_is_topic_project_setting_review() {
        let db = db();
        assert_eq!(effective_policy(&db, None, Some("/w/repo/wt")), Policy::Ask);
        assert_eq!(effective_policy(&db, Some("yolo"), Some("/w/repo")), Policy::Yolo);
        assert_eq!(effective_policy(&db, Some("banana"), Some("/w/repository")), Policy::Review);
        assert_eq!(rules_for_path(&db, Some("/w/repo")), "ask before a deploy");
        db.execute("UPDATE app_settings SET default_permission_policy = 'auto-apply'", []).unwrap();
        assert_eq!(effective_policy(&db, None, None), Policy::AutoApply);
    }

    #[test]
    fn only_a_person_loosens_and_an_unsigned_write_keeps_what_was() {
        let db = db();
        let rows = all_topic_rows(&db);
        let before = effective_policies(&db, &rows, &PolicyWorld::default());
        let world = PolicyWorld { drop_project_id: Some("p".into()), ..PolicyWorld::default() };
        let after = effective_policies(&db, &rows, &world);
        assert_eq!(widened_chats(&before, &after), ["a"]);
        assert!(widening_refusal(&before, &after, false, "archiving", None).is_some());
        assert!(widening_refusal(&before, &after, true, "archiving", None).is_none());
        assert!(widening_refusal(&after, &before, false, "restoring", None).is_none());
        write_keeping_policies(&db, || db.execute("UPDATE projects SET archived = 1", [])).unwrap().unwrap();
        let kept: (String, String) = db.query_row("SELECT permission_policy, autonomy_level FROM topics WHERE id = 'a'", [], |r| Ok((r.get(0)?, r.get(1)?))).unwrap();
        assert_eq!(kept, ("ask".into(), "ask".into()));
        assert_eq!(child_policy_pin(&db, Some((Some("ask"), None)), None), Some(Policy::Ask));
        assert_eq!(child_policy_pin(&db, Some((Some("yolo"), None)), None), None);
    }
}
