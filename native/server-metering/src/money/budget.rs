//! `server/usage/budget-attribution.ts`: whose week a turn spends.

use std::collections::HashSet;
use std::sync::LazyLock;

use regex::Regex;
use topics_server_core::rusqlite::{Connection, OptionalExtension};

use super::js::{column_text, filled};
use super::ports::Workspace;

static AGENT_HOME: LazyLock<Option<Regex>> = LazyLock::new(|| Regex::new(r"[\\/]\.topics[\\/]agents[\\/]").ok());
/// `~/Projects` or the home itself name no project.
static CONTAINER: LazyLock<Option<Regex>> = LazyLock::new(|| Regex::new(r"^/(Users|home)/[^/]+(/Projects)?/?$").ok());

fn matches(re: &LazyLock<Option<Regex>>, s: &str) -> bool {
    re.as_ref().is_some_and(|re| re.is_match(s))
}

pub fn is_agent_home(folder: Option<&str>) -> bool {
    filled(folder).is_some_and(|f| matches(&AGENT_HOME, &format!("{f}/")))
}

fn real_folder(f: Option<&str>) -> Option<&str> {
    filled(f).filter(|f| !is_agent_home(Some(f)) && !matches(&CONTAINER, f))
}

/// The first row's columns, `None` on no row and on any error.
fn one(db: &Connection, sql: &str, arg: &str, columns: usize) -> Option<Vec<Option<String>>> {
    db.query_row(sql, [arg], |r| (0..columns).map(|i| column_text(r, i)).collect()).optional().ok().flatten()
}

fn card_board_folder(db: &Connection, workspace: &dyn Workspace, session_key: &str) -> Option<String> {
    let project = workspace.board_project_for_session(db, session_key).ok()??;
    one(db, "SELECT path FROM projects WHERE id = ?", &project, 1)?.pop()?
}

const MAX_DEPTH: usize = 8;

/// The folder whose hub budget this session's turns spend.
pub fn budget_folder_for_session(db: &Connection, workspace: &dyn Workspace, session_key: Option<&str>, fallback: Option<&str>) -> Option<String> {
    let mut key = session_key.map(str::to_string);
    let mut seen = HashSet::new();
    for _ in 0..MAX_DEPTH {
        let Some(k) = key.take().filter(|k| !k.is_empty() && !seen.contains(k)) else { break };
        seen.insert(k.clone());
        if let Some(board) = filled(card_board_folder(db, workspace, &k).as_deref()) {
            return Some(board.to_string());
        }
        if let Some(sub) = one(db, "SELECT cwd, parent_session_key FROM subagents WHERE session_key = ?1 OR id = ?1", &k, 2) {
            if let Some(asked) = real_folder(sub[0].as_deref()) {
                return Some(asked.to_string());
            }
            key = sub[1].clone();
            continue;
        }
        let own = one(db, "SELECT project_path FROM topics WHERE session_key = ?", &k, 1).and_then(|mut r| r.pop()?);
        if let Some(own) = real_folder(own.as_deref()) {
            return Some(own.to_string());
        }
        key = one(db, "SELECT parent_session_key FROM terminal_sessions WHERE id = ?", &k, 1).and_then(|mut r| r.pop()?);
    }
    fallback.map(str::to_string)
}

/// `configured` is `TOPICS_COORDINATOR_FOLDERS`, split on commas and the path delimiter.
pub fn is_coordinator_folder(folder: Option<&str>, configured: &str) -> bool {
    let Some(folder) = filled(folder) else { return true };
    let delimiter = if cfg!(windows) { ';' } else { ':' };
    let listed = configured
        .split([',', delimiter])
        .map(|f| f.trim().trim_end_matches(['\\', '/']))
        .filter(|f| !f.is_empty())
        .any(|root| folder == root || folder.starts_with(&format!("{root}/")) || folder.starts_with(&format!("{root}\\")));
    is_agent_home(Some(folder)) || matches(&CONTAINER, folder) || listed
}

/// The week a spawn or a message to a child spends: the launcher's, or the
/// target's for a coordinator.
pub fn budget_folder_for_launch(
    db: &Connection,
    workspace: &dyn Workspace,
    session_key: Option<&str>,
    launcher_folder: Option<&str>,
    target_folder: Option<&str>,
    coordinators: &str,
) -> Option<String> {
    let own = filled(session_key).and_then(|k| budget_folder_for_session(db, workspace, Some(k), None));
    if let Some(own) = filled(own.as_deref()) {
        return Some(own.to_string());
    }
    if is_coordinator_folder(launcher_folder, coordinators)
        && real_folder(target_folder).is_some()
        && !is_coordinator_folder(target_folder, coordinators)
    {
        return target_folder.map(str::to_string);
    }
    launcher_folder.map(str::to_string)
}
