//! The cleanup gate of each timed road as the server builds it
//! (`server/boot/delivery-audit.ts`, `dispatch-prep.ts`): the mode in force, the
//! Trash, the processes of the machine and the report folder.

use std::path::{Path, PathBuf};
use std::sync::Arc;

use topics_server_core::rusqlite::OptionalExtension;
use topics_server_core::{js, Db};
use topics_server_shared::services::app_settings::get_app_settings;
use topics_server_worktrees::api as wt;
use topics_server_worktrees::cleanup::disk::process_env;
use topics_server_worktrees::lifecycle::{clamp_into, DISK_FLOOR_GB};

use super::host::{card_row_of, find_own_ignored};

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

/// False where nobody could see and empty one: the folders go to Topics' own then.
pub fn has_system_trash() -> bool {
    topics_server_files::has_trash(&process_env)
}

/// The one door of every automatic removal.
pub fn trash_door(db: &Db) -> wt::TrashDoor {
    if has_system_trash() {
        return Arc::new(|path: &Path| topics_server_files::move_to_trash(path));
    }
    own_trash_door(db, wt::own_trash_dir(&process_env))
}

pub(super) fn own_trash_door(db: &Db, dir: PathBuf) -> wt::TrashDoor {
    let db = db.clone();
    Arc::new(move |path: &Path| wt::move_to_own_trash(path, &dir, card_of_folder(&db, path), js::now_ms()))
}

fn card_of_folder(db: &Db, path: &Path) -> Option<String> {
    let path = path.to_string_lossy();
    let found = db.read_blocking(|c| {
        let row: Option<String> = c.query_row("SELECT id FROM worktrees WHERE abs_path = ?", [&*path], |r| r.get(0)).optional()?;
        row.map_or(Ok(None), |row| card_row_of(c, &row))
    });
    found.ok().flatten().map(|(id, ..)| id)
}

/// What is over its time leaves Topics' own Trash for good, never a folder whose
/// work is published nowhere.
pub fn empty_own_trash(db: &Db, dir: &Path) {
    let written = db.read_blocking(|c| Ok(get_app_settings(c))).ok().and_then(|s| s.worktree_disk_floor_gb?.as_f64());
    let floor = clamp_into(written, DISK_FLOOR_GB) as f64;
    let (now, memo) = (js::now_ms(), wt::SavedMemo::default());
    let free = || wt::read_volume(&dir.to_string_lossy(), &wt::volume_stat).map(|volume| volume.free_gb);
    wt::expire_own_trash(dir, now, floor, &free, &|entry| wt::why_entry_stays(db, dir, entry, now, &memo));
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
