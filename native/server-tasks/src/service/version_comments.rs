//! The conversation of a version goes away with it: `settleVersionComments` and
//! `leavingLooseVersions` of `server/services/plan.ts`, for the writes this crate
//! makes on the Plan (triage, a card changing board).

use topics_server_core::rusqlite::types::ToSql;
use topics_server_core::rusqlite::Connection;

use crate::api::Result;
use crate::service::core::{id_param, one, rows, run, text};

/// Two milestones are the same version when their titles read the same.
pub(crate) fn title_key(title: &str) -> String {
    title.split_whitespace().collect::<Vec<_>>().join(" ").to_lowercase()
}

/// Deletes the comments of a version nothing holds any more.
fn settle(db: &Connection, project_id: &str, title: &str) -> Result<()> {
    let key = title_key(title);
    let held = rows(
        db,
        "SELECT m.title FROM plan_milestones m JOIN plan_areas a ON a.id = m.area_id
          WHERE a.project_id = ?1 AND m.status != 'dropped'
         UNION ALL SELECT title FROM plan_loose_cards WHERE project_id = ?1",
        &[&project_id],
    )?;
    if !held.iter().any(|r| text(r, "title").is_some_and(|t| title_key(&t) == key)) {
        run(db, "DELETE FROM plan_version_comments WHERE project_id = ? AND title_key = ?", &[&project_id, &key])?;
    }
    Ok(())
}

/// Runs a write that may take these cards out of a version with no area.
pub(crate) fn leaving_loose_versions<S: AsRef<str>>(db: &Connection, task_ids: &[S], write: impl FnOnce() -> Result<()>) -> Result<()> {
    let ids = id_param(task_ids.iter().map(AsRef::as_ref));
    let left = rows(db, "SELECT DISTINCT project_id, title FROM plan_loose_cards WHERE task_id IN (SELECT value FROM json_each(?1))", &[&ids as &dyn ToSql])?;
    write()?;
    for row in &left {
        settle(db, &text(row, "project_id").unwrap_or_default(), &text(row, "title").unwrap_or_default())?;
    }
    Ok(())
}

/// Deletes a milestone no card is linked to, and settles its version.
pub(crate) fn drop_empty_milestone(db: &Connection, id: &str) -> Result<()> {
    let version = one(db, "SELECT a.project_id, m.title FROM plan_milestones m JOIN plan_areas a ON a.id = m.area_id WHERE m.id = ?", &[&id])?;
    run(db, "DELETE FROM plan_milestones WHERE id = ?1 AND NOT EXISTS (SELECT 1 FROM plan_task_links WHERE milestone_id = ?1)", &[&id])?;
    match version {
        Some(row) => settle(db, &text(&row, "project_id").unwrap_or_default(), &text(&row, "title").unwrap_or_default()),
        None => Ok(()),
    }
}
