//! `server/services/worktree-store.ts`: the `worktrees` table.

use std::collections::HashSet;

use tokio::runtime::Handle;
use topics_server_core::{Db, DbError};
use topics_server_core::js::{iso_time, now_ms};
use topics_server_core::rusqlite::{self, params, Connection, OptionalExtension, Row};

use super::WorktreeError;
use crate::api::Worktree;
use crate::cleanup::Mode;

#[derive(Debug, Clone)]
pub struct NewWorktree {
    pub project_id: String,
    pub name: String,
    pub branch_name: Option<String>,
    pub base_ref: Option<String>,
    pub mode: Mode,
    pub abs_path: String,
    /// Who made the checkout; `None` is `topics`.
    pub source: Option<String>,
    /// The session of the creator: its id or its transcript path.
    pub session_ref: Option<String>,
}

/// `None` leaves a column as it is; `Some(None)` empties it. Only the columns
/// somebody changes: base and the two flags are written once.
#[derive(Debug, Clone, Default)]
pub struct WorktreePatch {
    pub name: Option<String>,
    /// `pending`, `ready` or `error`.
    pub status: Option<&'static str>,
    pub error_message: Option<Option<String>>,
    /// Only a move by hand changes where a checkout lives.
    pub abs_path: Option<String>,
    /// A base redone after a conflict goes on a branch of its own.
    pub branch_name: Option<String>,
}

/// Every method blocks: call it from `spawn_blocking` or a thread of its own.
#[derive(Clone)]
pub struct WorktreeStore {
    db: Db,
    /// Runs the async writes of [`Db`].
    runtime: Handle,
}

fn mode_text(mode: Mode) -> &'static str {
    match mode {
        Mode::Branch => "branch",
        Mode::Reuse => "reuse",
        Mode::Detached => "detached",
    }
}

fn to_worktree(row: &Row<'_>) -> rusqlite::Result<Worktree> {
    let archived: Option<String> = row.get("archived_checkout_ref")?;
    Ok(Worktree {
        id: row.get("id")?,
        project_id: row.get("project_id")?,
        name: row.get("name")?,
        branch_name: row.get("branch_name")?,
        base_ref: row.get("base_ref")?,
        mode: row.get("mode")?,
        abs_path: row.get("abs_path")?,
        archived_checkout_ref: archived.filter(|r| !r.is_empty()),
        is_pushed: row.get::<_, i64>("is_pushed")? == 1,
        branch_renamed: row.get::<_, i64>("branch_renamed")? == 1,
        status: row.get("status")?,
        error_message: row.get("error_message")?,
        created_at: row.get("created_at")?,
        updated_at: row.get("updated_at")?,
        source: row.get("source")?,
        session_ref: row.get("session_ref")?,
    })
}

fn by_id(db: &Connection, id: &str) -> rusqlite::Result<Option<Worktree>> {
    db.query_row("SELECT * FROM worktrees WHERE id = ?", [id], to_worktree).optional()
}

fn insert(db: &Connection, new: &NewWorktree) -> rusqlite::Result<Worktree> {
    let now = iso_time(now_ms());
    // `randomUUID()`: version 4, variant 8..b.
    db.query_row(
        "INSERT INTO worktrees
           (id, project_id, name, branch_name, base_ref, mode, abs_path,
            is_pushed, branch_renamed, status, error_message, created_at, updated_at, source, session_ref)
         VALUES
           (lower(hex(randomblob(4)) || '-' || hex(randomblob(2)) || '-4' || substr(hex(randomblob(2)), 2)
              || '-' || substr('89ab', 1 + (random() & 3), 1) || substr(hex(randomblob(2)), 2) || '-' || hex(randomblob(6))),
            ?, ?, ?, ?, ?, ?, 0, 0, 'pending', NULL, ?7, ?7, ?8, ?9)
         RETURNING *",
        params![
            new.project_id,
            new.name,
            new.branch_name,
            new.base_ref,
            mode_text(new.mode),
            new.abs_path,
            now,
            new.source.as_deref().filter(|s| !s.is_empty()).unwrap_or("topics"),
            new.session_ref.as_deref().filter(|s| !s.is_empty()),
        ],
        to_worktree,
    )
}

fn change(db: &Connection, id: &str, patch: &WorktreePatch) -> rusqlite::Result<Option<Worktree>> {
    let Some(old) = by_id(db, id)? else { return Ok(None) };
    db.execute(
        "UPDATE worktrees SET name = ?, status = ?, abs_path = ?, branch_name = ?, error_message = ?, updated_at = ? WHERE id = ?",
        params![
            patch.name.as_ref().unwrap_or(&old.name),
            patch.status.unwrap_or(&old.status),
            patch.abs_path.as_ref().unwrap_or(&old.abs_path),
            patch.branch_name.as_ref().or(old.branch_name.as_ref()),
            patch.error_message.as_ref().unwrap_or(&old.error_message),
            iso_time(now_ms()),
            id,
        ],
    )?;
    by_id(db, id)
}

impl WorktreeStore {
    pub fn new(db: Db, runtime: Handle) -> Self {
        WorktreeStore { db, runtime }
    }

    fn write<T: Send + 'static>(&self, change: impl FnOnce(&Connection) -> rusqlite::Result<T> + Send + 'static) -> Result<T, WorktreeError> {
        Ok(self.runtime.block_on(self.db.write(change))?)
    }

    /// A row in `pending`. A path already taken has an error of its own.
    pub fn create(&self, new: NewWorktree) -> Result<Worktree, WorktreeError> {
        let path = new.abs_path.clone();
        self.write(move |db| insert(db, &new)).map_err(|error| match error {
            WorktreeError::Db(DbError::Sqlite(e)) if e.to_string().contains("UNIQUE") && e.to_string().contains("worktrees.abs_path") => {
                WorktreeError::PathConflict(path)
            }
            other => other,
        })
    }

    pub fn get(&self, id: &str) -> Result<Option<Worktree>, WorktreeError> {
        Ok(self.db.read_blocking(|db| by_id(db, id))?)
    }

    pub fn get_by_abs_path(&self, abs_path: &str) -> Result<Option<Worktree>, WorktreeError> {
        Ok(self.db.read_blocking(|db| db.query_row("SELECT * FROM worktrees WHERE abs_path = ?", [abs_path], to_worktree).optional())?)
    }

    /// The last changed first.
    pub fn list(&self, project_id: Option<&str>, status: Option<&str>) -> Result<Vec<Worktree>, WorktreeError> {
        Ok(self.db.read_blocking(|db| {
            db.prepare(
                "SELECT * FROM worktrees WHERE (?1 IS NULL OR project_id = ?1) AND (?2 IS NULL OR status = ?2) ORDER BY updated_at DESC",
            )?
            .query_map([project_id, status], to_worktree)?
            .collect()
        })?)
    }

    pub fn names_for_project(&self, project_id: &str) -> Result<HashSet<String>, WorktreeError> {
        Ok(self.db.read_blocking(|db| {
            db.prepare("SELECT name FROM worktrees WHERE project_id = ?")?.query_map([project_id], |row| row.get(0))?.collect()
        })?)
    }

    pub fn update(&self, id: &str, patch: WorktreePatch) -> Result<Option<Worktree>, WorktreeError> {
        let id = id.to_owned();
        self.write(move |db| change(db, &id, &patch))
    }

    /// The branch or commit an archived checkout comes back from.
    pub fn set_archived_ref(&self, id: &str, reference: Option<&str>) -> Result<(), WorktreeError> {
        let (id, reference) = (id.to_owned(), reference.map(str::to_owned));
        self.write(move |db| db.execute("UPDATE worktrees SET archived_checkout_ref = ? WHERE id = ?", params![reference, id])).map(|_| ())
    }

    /// The conversation of the topic stays: only the checkout is forgotten.
    pub fn delete(&self, id: &str) -> Result<bool, WorktreeError> {
        let id = id.to_owned();
        Ok(self.write(move |db| db.execute("DELETE FROM worktrees WHERE id = ?", [id]))? > 0)
    }
}
