//! `isReconcilerOn` of `server/services/bounce-rounds.ts`.

use rusqlite::{Connection, OptionalExtension};

/// The board's card reconciler acts. A reduced test schema has none.
pub fn is_reconciler_on(db: &Connection, project_id: &str) -> bool {
    let mode = db.query_row("SELECT mode FROM reconciler_boards WHERE project_id = ?", [project_id], |r| r.get::<_, Option<String>>(0)).optional();
    matches!(mode, Ok(Some(Some(mode))) if mode == "on")
}
