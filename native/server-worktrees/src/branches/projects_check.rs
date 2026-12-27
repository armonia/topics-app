//! `server/services/project-worktree-check.ts`: projects that are boards a worktree
//! opened by itself.

use std::path::Path;

use serde::{Deserialize, Serialize};
use topics_server_core::rusqlite::{self, Connection, OpenFlags};

use crate::ports::BranchPorts;

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProjectRow {
    pub id: String,
    pub slug: String,
    pub path: String,
    pub parent_id: Option<String>,
}

/// The projects that are not archived; older databases have no `parent_id`.
pub fn read_projects_for_check(db: &Connection) -> rusqlite::Result<Vec<ProjectRow>> {
    let has_parent: bool =
        db.query_row("SELECT EXISTS (SELECT 1 FROM pragma_table_info('projects') WHERE name = 'parent_id')", [], |row| row.get(0))?;
    let parent = if has_parent { "parent_id" } else { "NULL" };
    let mut query = db.prepare(&format!("SELECT id, slug, path, {parent} FROM projects WHERE archived = 0"))?;
    let rows = query.query_map([], |row| Ok(ProjectRow { id: row.get(0)?, slug: row.get(1)?, path: row.get(2)?, parent_id: row.get(3)? }))?;
    rows.collect()
}

/// What to print and the exit code: 1 when any project is inside a worktree.
pub fn run_projects_check(ports: &dyn BranchPorts, db_path: &Path, worktree_root: Option<&Path>) -> rusqlite::Result<(Vec<String>, i32)> {
    let db = Connection::open_with_flags(db_path, OpenFlags::SQLITE_OPEN_READ_ONLY)?;
    let rows = read_projects_for_check(&db)?;
    let inside = ports.projects_inside_worktrees(&rows, worktree_root);
    let offenders: Vec<&ProjectRow> = rows.iter().filter(|row| inside.contains(&row.id)).collect();
    let mut said: Vec<String> =
        offenders.iter().map(|p| format!("worktree-project  {:<24} {}  (no parent_id)", p.slug, p.path)).collect();
    said.push(format!("{} projects, {} inside a worktree without a parent", rows.len(), offenders.len()));
    Ok((said, i32::from(!offenders.is_empty())))
}
