//! The cleanup gate of each timed road as the server builds it
//! (`server/boot/delivery-audit.ts`, `dispatch-prep.ts`): the mode in force, the
//! system's Trash, the processes of the machine and the report folder.

use std::path::{Path, PathBuf};
use std::sync::Arc;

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

/// `None` where nobody can see and empty a Trash: no folder goes then.
pub fn trash_door() -> Option<wt::TrashDoor> {
    topics_server_files::has_trash(&process_env).then(|| -> wt::TrashDoor { Arc::new(|path: &Path| topics_server_files::move_to_trash(path)) })
}

/// The gate of the roads that are not the collector's (which builds its own).
pub fn cleanup_gate(db: &Db, road: wt::CleanupRoad) -> wt::CleanupGate {
    let (mode, held) = (db.clone(), db.clone());
    wt::CleanupGate::new(wt::GateOptions {
        road,
        mode: Box::new(move || cleanup_mode_now(&mode).mode),
        held: Box::new(move || cleanup_mode_now(&held).held),
        db: Some(db.clone()),
        trash: trash_door(),
        read_processes: Box::new(wt::read_open_paths),
        own_ignored: Box::new(|path, repo| find_own_ignored(path, Some(repo))),
        clock: js::now_ms,
        report_dir: Some(report_dir()),
    })
}
