//! The cleanup gate of each timed road as the server builds it
//! (`server/boot/delivery-audit.ts`, `dispatch-prep.ts`): the mode in force, the
//! system's Trash, the processes of the machine and the report folder.

use std::path::{Path, PathBuf};
use std::sync::Arc;

use topics_server_core::{js, Db};
use topics_server_shared::services::app_settings::get_app_settings;
use topics_server_worktrees::api as wt;
use topics_server_worktrees::cleanup::disk::{process_env, topics_home};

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

/// Whether the folders go to the system's Trash. The e2e server says no.
pub fn uses_system_trash() -> bool {
    topics_server_files::has_trash(&process_env)
}

fn topics_trash_dir() -> PathBuf {
    wt::topics_trash_dir(&topics_home(&process_env))
}

/// The one door of every automatic removal (WORKTREE-09): the system's Trash, or Topics'
/// own where there is none. `db` only says which card a folder came from.
pub fn trash_door(db: &Db) -> wt::TrashDoor {
    if uses_system_trash() {
        return Arc::new(|path: &Path| topics_server_files::move_to_trash(path));
    }
    let (db, dir) = (db.clone(), topics_trash_dir());
    Arc::new(move |path: &Path| {
        let mut origin = wt::origin_of(path);
        let folder = path.to_string_lossy().into_owned();
        // The card is a label, not a condition.
        origin.task = db.read_blocking(|c| Ok(wt::task_of_folder(c, &folder))).ok().flatten();
        let how = wt::Move { dir: &dir, now_ms: js::now_ms(), device_of: &wt::device_of, rename: &|from, to| std::fs::rename(from, to) };
        wt::move_to_topics_trash(path, &origin, &how).map(drop)
    })
}

/// The round that empties Topics' own Trash, on the collector's timer: never a folder
/// whose work is published nowhere. `list` does not
/// stop it, like the ends of a card that fill it; the switch-off file does.
pub fn empty_topics_trash(db: &Db) {
    if wt::idle_sweep_off_reason(&process_env, &report_dir()).is_some() {
        return;
    }
    let written = db.read_blocking(|c| Ok(get_app_settings(c))).ok().and_then(|s| s.worktree_disk_floor_gb.as_ref().and_then(|v| v.as_f64()));
    let dir = topics_trash_dir();
    let free = || wt::read_volume(&dir.to_string_lossy(), &wt::volume_stat).map(|v| v.free_gb);
    let (now, memo) = (js::now_ms(), wt::SavedMemo::default());
    let kept = |entry: &wt::TrashEntry| wt::unpublished_entry(db, &dir, entry, now, &memo);
    wt::expire_topics_trash(&dir, now, wt::clamp_into(written, wt::DISK_FLOOR_GB) as f64, &free, &kept);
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
