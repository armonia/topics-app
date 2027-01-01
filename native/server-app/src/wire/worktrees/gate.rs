//! The cleanup gate of each timed road as the server builds it
//! (`server/boot/delivery-audit.ts`, `dispatch-prep.ts`): the mode in force, the
//! Trash, the processes of the machine and the report folder.

use std::path::{Path, PathBuf};
use std::sync::Arc;

use topics_server_core::rusqlite::OptionalExtension;
use topics_server_core::{js, Db, DbError};
use topics_server_shared::services::app_settings::get_app_settings;
use topics_server_worktrees::api as wt;
use topics_server_worktrees::cleanup::disk::process_env;
use topics_server_worktrees::lifecycle::{clamp_into, DISK_FLOOR_GB};

use super::host::find_own_ignored;

pub mod removed_folders;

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
    Arc::new(move |path: &Path| {
        // Without its card the entry would be deleted while the card is open: the folder stays where it is.
        let card = card_of_folder(&db, path).map_err(|error| format!("la card della cartella non si legge: {error}"))?;
        wt::move_to_own_trash(path, &dir, card, js::now_ms())
    })
}

/// The card an entry answers to: the evidence folder says it in its path, a checkout in
/// its chat or in any attempt, a discarded one included. Of several, an open one.
fn card_of_folder(db: &Db, path: &Path) -> Result<Option<String>, DbError> {
    let parent = path.parent();
    let named = |dir: Option<&Path>, name: &str| dir.and_then(Path::file_name).is_some_and(|found| found == name);
    if named(parent, "card-evidence") && named(parent.and_then(Path::parent), "media") {
        return Ok(path.file_name().map(|id| id.to_string_lossy().into_owned()));
    }
    let path = path.to_string_lossy();
    db.read_blocking(|c| {
        c.query_row(
            "WITH folder AS (SELECT id FROM worktrees WHERE abs_path = ?)
             SELECT id FROM tasks
              WHERE assigned_topic_id IN (SELECT id FROM topics WHERE worktree_id IN (SELECT id FROM folder))
                 OR id IN (SELECT task_id FROM task_attempts WHERE worktree_id IN (SELECT id FROM folder))
              ORDER BY status <> 'done' AND COALESCE(archived, 0) = 0 DESC, updated_at DESC LIMIT 1",
            [&*path],
            |r| r.get(0),
        )
        .optional()
    })
}

/// What is over its time leaves Topics' own Trash for good, never a folder whose card
/// is open or whose work is published nowhere. `list` does not stop it, like the ends
/// of a card that fill it; the switch-off file in `reports` does.
pub fn empty_own_trash(db: &Db, dir: &Path, clock: &wt::OwnTrashClock, reports: &Path) {
    if wt::idle_sweep_off_reason(&process_env, reports).is_some() {
        return;
    }
    let written = db.read_blocking(|c| Ok(get_app_settings(c))).ok().and_then(|s| s.worktree_disk_floor_gb?.as_f64());
    let floor = clamp_into(written, DISK_FLOOR_GB) as f64;
    let (now, memo) = (js::now_ms(), wt::SavedMemo::default());
    let free = || wt::read_volume(&dir.to_string_lossy(), &wt::volume_stat).map(|volume| volume.free_gb);
    wt::expire_own_trash(dir, clock, now, floor, &free, &|entry| wt::why_entry_stays(db, dir, entry, now, &memo));
}

/// Topics' own Trash as the owner is shown it, each entry with what the round would say.
pub fn listed_own_trash(db: &Db, dir: &Path, clock: &wt::OwnTrashClock, reports: &Path) -> Vec<wt::OwnTrashListed> {
    let (now, memo) = (js::now_ms(), wt::SavedMemo::default());
    let off = wt::idle_sweep_off_reason(&process_env, reports).map(|why| format!("la pulizia è spenta: {why}"));
    wt::list_own_trash(dir, clock, now, off, &|entry| wt::why_entry_stays(db, dir, entry, now, &memo))
}

/// `restore_own_trash` in the Trash of this server.
pub fn restore_own_folder(id: &str) -> Result<Option<PathBuf>, String> {
    wt::restore_own_trash(&wt::own_trash_dir(&process_env), id, js::now_ms())
}

/// Why a folder stays because a person has just taken it back from there.
pub fn given_back(path: &Path) -> Option<String> {
    wt::given_back(&wt::own_trash_dir(&process_env), path, js::now_ms())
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
        given_back: Box::new(given_back),
        read_processes: Box::new(wt::read_open_paths),
        own_ignored: Box::new(|path, repo| find_own_ignored(path, Some(repo))),
        clock: js::now_ms,
        report_dir: Some(report_dir()),
    })
}
