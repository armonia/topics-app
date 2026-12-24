//! `server/lib/permission-policy.ts`: HOW a chat asks for permission. NULL in a
//! column always means «follow the next level up»: topic, project, app setting,
//! `review`.

use std::collections::HashMap;

use rusqlite::{params, Connection, OptionalExtension};

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum PermissionPolicy {
    Review,
    Ask,
    AutoApply,
    Yolo,
}

/// The policy of a fresh install, and of anything nobody chose.
pub const DEFAULT_PERMISSION_POLICY: PermissionPolicy = PermissionPolicy::Review;

/// Longest project rules text the reviewer is given, in UTF-16 units.
pub const MAX_PERMISSION_RULES_CHARS: usize = 2000;

impl PermissionPolicy {
    pub fn parse(value: &str) -> Option<Self> {
        match value {
            "review" => Some(Self::Review),
            "ask" => Some(Self::Ask),
            "auto-apply" => Some(Self::AutoApply),
            "yolo" => Some(Self::Yolo),
            _ => None,
        }
    }

    pub fn as_str(self) -> &'static str {
        match self {
            Self::Review => "review",
            Self::Ask => "ask",
            Self::AutoApply => "auto-apply",
            Self::Yolo => "yolo",
        }
    }

    /// How much control leaves the person: ask < review < auto-apply < yolo.
    pub fn looseness(self) -> u8 {
        match self {
            Self::Ask => 0,
            Self::Review => 1,
            Self::AutoApply => 2,
            Self::Yolo => 3,
        }
    }

    /// The legacy autonomy level kept in sync for readers that predate the policy.
    pub fn legacy_autonomy(self) -> &'static str {
        match self {
            Self::Review => "auto-apply",
            other => other.as_str(),
        }
    }
}

/// First valid link of the chain wins; anything unknown counts as «not set».
pub fn resolve_policy_chain(chain: &[Option<&str>]) -> PermissionPolicy {
    chain.iter().flatten().find_map(|link| PermissionPolicy::parse(link)).unwrap_or(DEFAULT_PERMISSION_POLICY)
}

#[derive(Debug, Clone, Default)]
pub struct ProjectRow {
    pub id: String,
    pub path: String,
    pub permission_policy: Option<String>,
    pub permission_rules: Option<String>,
}

fn live_projects(db: &Connection) -> Vec<ProjectRow> {
    let read = || -> rusqlite::Result<Vec<ProjectRow>> {
        let mut statement = db.prepare("SELECT id, path, permission_policy, permission_rules FROM projects WHERE archived = 0")?;
        let rows = statement.query_map([], |r| {
            Ok(ProjectRow { id: r.get(0)?, path: r.get(1)?, permission_policy: r.get(2)?, permission_rules: r.get(3)? })
        })?;
        rows.collect()
    };
    read().unwrap_or_default()
}

/// The longest project path that is `here` or contains it.
fn containing<'a>(projects: &'a [ProjectRow], here: &str) -> Option<&'a ProjectRow> {
    let mut best: Option<(usize, &ProjectRow)> = None;
    for project in projects {
        let base = project.path.trim_end_matches('/');
        let inside = here == base || here.strip_prefix(base).is_some_and(|rest| rest.starts_with('/'));
        if inside && best.is_none_or(|(length, _)| base.len() > length) {
            best = Some((base.len(), project));
        }
    }
    best.map(|(_, project)| project)
}

/// The project a working directory belongs to (a worktree lives under its repo).
pub fn project_for_path(db: &Connection, project_path: Option<&str>) -> Option<ProjectRow> {
    let here = project_path.filter(|p| !p.is_empty())?;
    containing(&live_projects(db), here).cloned()
}

/// The app-wide default, or `review`.
pub fn global_permission_policy(db: &Connection) -> PermissionPolicy {
    let found = db
        .query_row("SELECT default_permission_policy FROM app_settings WHERE id = 1", [], |r| r.get::<_, Option<String>>(0))
        .optional()
        .ok()
        .flatten()
        .flatten();
    resolve_policy_chain(&[found.as_deref()])
}

/// The policy a project hands to its topics (its own, else the global one).
pub fn project_default_policy(db: &Connection, project_path: Option<&str>) -> PermissionPolicy {
    let own = project_for_path(db, project_path).and_then(|p| p.permission_policy);
    own.as_deref().and_then(PermissionPolicy::parse).unwrap_or_else(|| global_permission_policy(db))
}

/// The policy in force for a topic row.
pub fn effective_policy_for_topic(db: &Connection, permission_policy: Option<&str>, project_path: Option<&str>) -> PermissionPolicy {
    permission_policy.and_then(PermissionPolicy::parse).unwrap_or_else(|| project_default_policy(db, project_path))
}

/// The plain-words rules of the project a path belongs to, trimmed and capped.
pub fn permission_rules_for_path(db: &Connection, project_path: Option<&str>) -> String {
    let rules = project_for_path(db, project_path).and_then(|p| p.permission_rules).unwrap_or_default();
    head_utf16(rules.trim(), MAX_PERMISSION_RULES_CHARS).to_string()
}

/// `text.slice(0, units)`, never splitting a character.
pub(crate) fn head_utf16(text: &str, units: usize) -> &str {
    let mut used = 0;
    let end = text.char_indices().find(|(_, c)| {
        used += c.len_utf16();
        used > units
    });
    &text[..end.map_or(text.len(), |(at, _)| at)]
}

/// What a chat needs to be judged: its own pin and where it works.
#[derive(Debug, Clone, Default)]
pub struct PolicyRow {
    pub id: String,
    pub permission_policy: Option<String>,
    pub project_path: Option<String>,
}

/// A hypothetical change to the set of live projects, to judge a write BEFORE it happens.
#[derive(Debug, Clone, Default)]
pub struct PolicyWorld {
    /// A project that stops counting (archived).
    pub drop_project_id: Option<String>,
    /// Projects that start counting (registered, restored): path and policy.
    pub add_projects: Vec<(String, Option<String>)>,
    /// A different app-wide default.
    pub global_policy: Option<PermissionPolicy>,
}

/// Every topic, archived ones too (a card's chat is born archived and keeps running).
pub fn all_topic_rows(db: &Connection) -> Vec<PolicyRow> {
    let read = || -> rusqlite::Result<Vec<PolicyRow>> {
        let mut statement = db.prepare("SELECT id, permission_policy, project_path FROM topics")?;
        let rows = statement.query_map([], |r| Ok(PolicyRow { id: r.get(0)?, permission_policy: r.get(1)?, project_path: r.get(2)? }))?;
        rows.collect()
    };
    read().unwrap_or_default()
}

pub type Policies = HashMap<String, PermissionPolicy>;

/// The effective policy of many chats at once, in the given (possibly hypothetical) world.
pub fn effective_policies(db: &Connection, rows: &[PolicyRow], world: &PolicyWorld) -> Policies {
    let mut projects = live_projects(db);
    projects.retain(|p| Some(&p.id) != world.drop_project_id.as_ref());
    for (path, policy) in &world.add_projects {
        projects.push(ProjectRow { path: path.clone(), permission_policy: policy.clone(), ..Default::default() });
    }
    let fallback = world.global_policy.unwrap_or_else(|| global_permission_policy(db));
    rows.iter()
        .map(|row| {
            let project = row.project_path.as_deref().filter(|p| !p.is_empty()).and_then(|here| containing(&projects, here));
            let policy = [row.permission_policy.as_deref(), project.and_then(|p| p.permission_policy.as_deref())]
                .into_iter()
                .flatten()
                .find_map(PermissionPolicy::parse)
                .unwrap_or(fallback);
            (row.id.clone(), policy)
        })
        .collect()
}

/// The chats whose effective policy got looser (a chat missing from either side is not judged).
pub fn widened_chats(before: &Policies, after: &Policies) -> Vec<String> {
    before.iter().filter(|(id, was)| after.get(*id).is_some_and(|now| now.looseness() > was.looseness())).map(|(id, _)| id.clone()).collect()
}

/// A write nobody can sign (an automatic registration, a card moved to another
/// board): it goes through, and every chat it would have loosened is pinned to
/// the policy it had.
pub fn write_keeping_policies<T>(db: &Connection, write: impl FnOnce() -> T) -> rusqlite::Result<T> {
    let world = PolicyWorld::default();
    let before = effective_policies(db, &all_topic_rows(db), &world);
    let out = write();
    for id in widened_chats(&before, &effective_policies(db, &all_topic_rows(db), &world)) {
        if let Some(kept) = before.get(&id) {
            db.execute("UPDATE topics SET permission_policy = ?, autonomy_level = ? WHERE id = ?", params![kept.as_str(), kept.legacy_autonomy(), id])?;
        }
    }
    Ok(out)
}

/// What a chat born from another is pinned to: never looser than its creator, nor
/// than what its own project would give it. `None` = it follows its default.
/// `parent` is the creator's (own policy, project path).
pub fn child_policy_pin(db: &Connection, parent: Option<(Option<&str>, Option<&str>)>, child_project_path: Option<&str>) -> Option<PermissionPolicy> {
    let (policy, path) = parent?;
    let own = project_default_policy(db, child_project_path);
    let from_parent = effective_policy_for_topic(db, policy, path);
    (from_parent.looseness() < own.looseness()).then_some(from_parent)
}
