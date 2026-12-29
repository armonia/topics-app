//! The cleanup gate of each timed road as the server builds it
//! (`server/boot/delivery-audit.ts`, `dispatch-prep.ts`): the mode in force, the
//! system's Trash, the processes of the machine and the report folder.

use std::path::PathBuf;

use topics_server_core::{js, Db};
use topics_server_shared::services::app_settings::get_app_settings;
use topics_server_worktrees::api as wt;
use topics_server_worktrees::cleanup::disk::process_env;

use super::host::find_own_ignored;

/// Where the cleanup leaves its reports, its marks and the trace of what it removed.
pub fn report_dir() -> PathBuf {
    wt::sweep_report_dir(&process_env)
}

/// The mode of a timed round, read again at every question. A failed read is not
/// "never set": neither the environment nor the default decides then.
pub fn cleanup_mode_now(db: &Db) -> wt::CleanupMode {
    let stored = db.read_blocking(|c| Ok(get_app_settings(c))).map_or(Some("list".to_owned()), |s| s.worktree_gc_mode);
    let chosen = wt::resolve_worktree_gc_mode(stored.as_deref(), &process_env);
    wt::cleanup_mode(&report_dir(), chosen, &process_env, js::now_ms())
}

/// The system's Trash, or Topics' own where there is none. `db` gives the card
/// of a worktree, for the label of Topics' own.
pub fn trash_door(db: &Db) -> wt::TrashDoor {
    wt::folder_trash(Some(db.clone()), process_env)
}

/// The gate of the roads that are not the collector's (which builds its own).
pub fn cleanup_gate(db: &Db, road: wt::CleanupRoad) -> wt::CleanupGate {
    let (mode, held) = (db.clone(), db.clone());
    wt::CleanupGate::new(wt::GateOptions {
        road,
        mode: Box::new(move || cleanup_mode_now(&mode).mode),
        held: Box::new(move || cleanup_mode_now(&held).held),
        db: Some(db.clone()),
        trash: Some(trash_door(db)),
        read_processes: Box::new(wt::read_open_paths),
        own_ignored: Box::new(|path, repo| find_own_ignored(path, Some(repo))),
        clock: js::now_ms,
        report_dir: Some(report_dir()),
    })
}
