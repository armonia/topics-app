//! `server/services/worktree-root-check.ts`: does the root of an installation leak
//! folders, asked from its database alone.

use std::collections::HashSet;
use std::path::Path;

use rusqlite::{Connection, OpenFlags, OptionalExtension};
use serde::Serialize;

use super::disk::{canonical_text, parse_date, Env};
use super::gc_mode::{resolve_worktree_gc_mode, GcMode};
use super::ledger::list_quarantine;
use super::root::owned_worktree_roots;
use super::root_gc::*;
use crate::lifecycle::{normalize_worktree_root, Machine};

const ROOT_SCAN_BUDGET_MS: f64 = 2000.0;

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RootCheckResult {
    pub exit: i32,
    pub counts: RootCounts,
    pub scan_ms: f64,
    pub problems: Vec<String>,
    pub notes: Vec<String>,
}

pub fn check_root(rows: &[RootRow], root: &str, extra_roots: &[String], project_paths: &[String], now_ms: i64) -> RootCheckResult {
    let roots: Vec<&str> = std::iter::once(root).chain(extra_roots.iter().map(String::as_str)).collect();
    let projects: HashSet<String> = project_paths.iter().map(|p| canonical_text(p)).collect();
    let scans: Vec<RootScan> = roots.iter().map(|r| scan_worktree_root(Path::new(r), now_ms, &projects)).collect();
    let scan_ms = scans.iter().map(|s| s.ms).sum::<f64>();
    let scanned: Vec<RootEntry> = scans.iter().flat_map(|s| s.entries.clone()).collect();
    let checkouts: Vec<String> = scans.iter().flat_map(|s| s.checkouts.clone()).collect();
    let quarantined: Vec<_> = roots.iter().flat_map(|r| list_quarantine(Path::new(r))).collect();
    let plan = plan_root(&RootPlanInput {
        root,
        extra_roots,
        rows,
        scanned: &scanned,
        listed: &ListedIndex::default(),
        repo_paths: &HashSet::new(),
        live_inside: &|_| None,
        project_of: &|_| Some("unknown".to_owned()),
        creator_marked: &|_| false,
        now_ms,
        checkouts: &checkouts,
        quarantined: &quarantined,
        quarantine_days: 0,
    });
    let leaking = |e: &&RootPlanEntry| {
        !matches!(e.verdict.action, RootAction::Wait | RootAction::Inventory)
            && matches!(e.verdict.cls, RootClass::Ghost | RootClass::Orphan | RootClass::RowNoFolder)
    };
    let failing: Vec<&RootPlanEntry> = plan.iter().filter(leaking).collect();
    let mut problems: Vec<String> =
        failing.iter().map(|e| format!("{:<14} {}  ({})", e.verdict.cls.as_str(), e.abs_path, e.verdict.reason)).collect();
    let notes = plan
        .iter()
        .filter_map(|e| {
            let label = match e.verdict.cls {
                RootClass::Ghost if e.verdict.action == RootAction::Inventory => "unknown",
                RootClass::Quarantined => "quarantined",
                _ => return None,
            };
            let from = e.from.as_ref().map(|from| format!("  from {from}")).unwrap_or_default();
            Some(format!("{label:<14} {}{from}  ({})", e.abs_path, e.verdict.reason))
        })
        .collect();
    let slow = scan_ms > ROOT_SCAN_BUDGET_MS;
    if slow {
        problems.push(format!("scan           reading the root took {} ms, over the {ROOT_SCAN_BUDGET_MS} ms budget", scan_ms.round()));
    }
    RootCheckResult { exit: i32::from(!failing.is_empty() || slow), counts: count_root(failing), scan_ms, problems, notes }
}

#[derive(Debug, Clone)]
pub struct RootInputs {
    pub rows: Vec<RootRow>,
    pub root_setting: Option<String>,
    /// `(slug, path)`.
    pub projects: Vec<(String, String)>,
}

/// An older database without a setting or a project table still answers.
pub fn read_root_inputs(db: &Connection, now_ms: i64) -> rusqlite::Result<RootInputs> {
    let rows = db
        .prepare("SELECT id, project_id, abs_path, created_at FROM worktrees")?
        .query_map([], |row| {
            Ok(RootRow {
                id: row.get(0)?,
                project_id: row.get(1)?,
                abs_path: row.get(2)?,
                created_at_ms: row.get::<_, Option<String>>(3)?.as_deref().and_then(parse_date).unwrap_or(now_ms),
            })
        })?
        .collect::<rusqlite::Result<_>>()?;
    let setting: Option<String> = db.query_row("SELECT worktree_root FROM app_settings LIMIT 1", [], |row| row.get(0)).unwrap_or(None);
    let projects = db
        .prepare("SELECT slug, path FROM projects")
        .and_then(|mut query| query.query_map([], |row| Ok((row.get(0)?, row.get(1)?)))?.collect())
        .unwrap_or_default();
    let root_setting = setting.filter(|s| !s.trim().is_empty()).and_then(|s| normalize_worktree_root(&s, &Machine::this())).map(|p| p.to_string_lossy().into_owned());
    Ok(RootInputs { rows, root_setting, projects })
}

/// The roots of the installation a database belongs to.
pub fn roots_of_database(db: &Connection, env: Env, now_ms: i64) -> rusqlite::Result<(RootInputs, super::root::OwnedRoots)> {
    let inputs = read_root_inputs(db, now_ms)?;
    let paths: Vec<String> = inputs.rows.iter().map(|r| r.abs_path.clone()).collect();
    let slugs = inputs.projects.iter().map(|(slug, _)| slug.clone()).collect();
    let roots = owned_worktree_roots(&paths, &slugs, env, inputs.root_setting.as_deref());
    Ok((inputs, roots))
}

/// `worktreeGcModeOfDatabase`: `worktree_gc_mode` for a command that runs outside
/// the server. A database that is missing, older or unreadable may be hiding a
/// `list`: it never removes, not even when the environment says `remove`.
pub fn worktree_gc_mode_of_database(db: Option<&Path>, env: Env) -> GcMode {
    let stored = db.and_then(|path| {
        let db = Connection::open_with_flags(path, OpenFlags::SQLITE_OPEN_READ_ONLY).ok()?;
        db.query_row("SELECT worktree_gc_mode FROM app_settings LIMIT 1", [], |row| row.get::<_, Option<String>>(0)).optional().ok()
    });
    match stored {
        Some(row) => resolve_worktree_gc_mode(row.flatten().as_deref(), env),
        None => GcMode::List,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn an_unreadable_database_never_removes() {
        let env = |_: &str| Some("remove".to_owned());
        assert_eq!(worktree_gc_mode_of_database(None, &env), GcMode::List);
        let dir = tempfile::TempDir::new().expect("temp dir");
        let path = dir.path().join("t.db");
        assert_eq!(worktree_gc_mode_of_database(Some(&path), &env), GcMode::List, "missing");
        let db = Connection::open(&path).expect("db");
        db.execute_batch("CREATE TABLE app_settings (id INTEGER)").expect("old schema");
        assert_eq!(worktree_gc_mode_of_database(Some(&path), &env), GcMode::List, "older");
        db.execute_batch("DROP TABLE app_settings; CREATE TABLE app_settings (worktree_gc_mode TEXT)").expect("schema");
        assert_eq!(worktree_gc_mode_of_database(Some(&path), &env), GcMode::Remove, "never set: the environment decides");
        db.execute_batch("INSERT INTO app_settings VALUES ('list')").expect("row");
        assert_eq!(worktree_gc_mode_of_database(Some(&path), &env), GcMode::List);
    }
}
