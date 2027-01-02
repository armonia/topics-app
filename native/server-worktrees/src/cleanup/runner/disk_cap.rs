//! The caps of a round: how many folders and, over them, how much disk.

use std::collections::{BTreeMap, BTreeSet, HashSet};
use std::path::{Path, PathBuf};

use serde::{Deserialize, Serialize};
use serde_json::json;
use topics_server_core::js;
use topics_server_files::paths;

use super::{GcRunner, PassHost};
use super::super::decide::TaskStatus;
use super::super::disk::{canonical_text, exists, surely_absent, HOUR_MS};
use super::super::gc_mode::write_state;
use super::super::own_size::own_bytes;
use super::super::passes::{plan_sweep, GcSettings, PlannedAction};
use crate::ports::*;

/// Weighing walks every file, seconds for one big folder: a round weighs no more
/// than this many, the weighings asked again before a removal included.
const WEIGH_PER_ROUND: usize = 20;
/// Younger than this a weight is not read again, except right before a removal.
const WEIGHT_GOOD_MS: i64 = 6 * HOUR_MS;
/// In the folder of the cleanup: the weights outlive a restart of the server.
const WEIGHTS_FILE: &str = "disk-weights.json";

/// The own bytes of one folder and when they were read.
#[derive(Clone, Copy, Serialize, Deserialize)]
struct Weight {
    bytes: u64,
    at: i64,
}

/// What one round knows about the folders it counts.
struct Scales {
    /// By path. A folder not in here has never been weighed.
    known: BTreeMap<String, Weight>,
    /// Weighed in this round.
    fresh: HashSet<String>,
}

impl Scales {
    /// A missing or broken file is no weight known. What is no longer counted drops out.
    fn load(dir: Option<&Path>, rows: &[StoredRow], strangers: &BTreeSet<String>) -> Scales {
        let raw = dir.and_then(|dir| std::fs::read(dir.join(WEIGHTS_FILE)).ok());
        let mut known: BTreeMap<String, Weight> = raw.and_then(|raw| serde_json::from_slice(&raw).ok()).unwrap_or_default();
        known.retain(|path, _| strangers.contains(path) || rows.iter().any(|r| r.abs_path == *path));
        Scales { known, fresh: HashSet::new() }
    }

    fn left(&self) -> usize {
        WEIGH_PER_ROUND.saturating_sub(self.fresh.len())
    }

    fn weigh(&mut self, path: &str) {
        let bytes = own_bytes(Path::new(path));
        self.known.insert(path.to_owned(), Weight { bytes, at: js::now_ms() });
        self.fresh.insert(path.to_owned());
    }

    fn total(&self) -> u64 {
        self.known.values().map(|w| w.bytes).sum()
    }
}

/// The folders under the roots that no row names, each to be weighed whole.
/// `held` are the canonical paths of the rows' folders and of the roots
/// themselves: never one of these, and what contains one is looked into.
/// Only read: links are not followed.
fn strangers_under(roots: &[String], held: &[PathBuf]) -> BTreeSet<String> {
    let mut found = BTreeSet::new();
    // (folder to look into, is it a root).
    let mut stack: Vec<(PathBuf, bool)> = roots.iter().map(|root| (PathBuf::from(root), true)).collect();
    while let Some((dir, is_root)) = stack.pop() {
        let Ok(entries) = std::fs::read_dir(&dir) else { continue };
        for entry in entries.flatten() {
            let path = entry.path();
            // The root's own dot folders are the bookkeeping of Topics.
            let skipped = is_root && entry.file_name().to_string_lossy().starts_with('.');
            if skipped || !entry.file_type().is_ok_and(|t| t.is_dir()) || held.contains(&path) {
                continue;
            }
            // At the first level a folder that is no checkout only groups others: a slug, `_cache`.
            let groups = is_root && surely_absent(&path.join(".git"));
            if groups || held.iter().any(|h| h.starts_with(&path)) {
                stack.push((path, false));
            } else {
                found.insert(paths::text(&path));
            }
        }
    }
    found
}

impl GcRunner {
    /// Frees what is over the cap, of one project or of all. Answers how many went.
    pub fn enforce_cap(&self, project_id: Option<&str>) -> usize {
        if self.host.settings().list_only {
            return 0;
        }
        let failed = |error: String| {
            self.host.warn(&format!("[worktree-gc] cap pass failed: {error}"));
            0
        };
        // The disk cap weighs every folder: left to the whole round, not to the birth of one.
        let pass = || {
            let counted = self.cap_pass(project_id).unwrap_or_else(failed);
            counted + project_id.map_or_else(|| self.others_went().and_then(|_| self.disk_cap_pass()).unwrap_or_else(failed), |_| 0)
        };
        self.cap.run(pass).unwrap_or(0)
    }

    /// What takes room under the roots without being in the table: counted, never touched.
    fn strangers(&self) -> Result<BTreeSet<String>, String> {
        let Some(roots) = self.host.roots() else { return Ok(BTreeSet::new()) };
        let roots: Vec<String> = roots.all().iter().map(|root| canonical_text(root)).collect();
        let rows = self.host.rows()?.into_iter().filter(|r| exists(&r.abs_path)).map(|r| canonical_text(&r.abs_path));
        let held: Vec<PathBuf> = rows.chain(roots.iter().cloned()).map(PathBuf::from).collect();
        Ok(strangers_under(&roots, &held))
    }

    /// The disk cap of a round. The never weighed come first, the oldest folders
    /// ahead and those without a row last; the folders go only once every one with
    /// a row has a weight; what is left of the limit reads the old weights again,
    /// the oldest first.
    fn disk_cap_pass(&self) -> Result<usize, String> {
        let settings = self.host.settings();
        let Some(max) = settings.max_bytes else { return Ok(0) };
        let mut rows: Vec<StoredRow> = self.rows()?.into_iter().filter(|r| self.is_ours(&r.abs_path) && exists(&r.abs_path)).collect();
        rows.sort_by_key(|r| r.created_at_ms.unwrap_or(0));
        let dir = self.host.report_dir();
        let strangers = self.strangers()?;
        let mut scales = Scales::load(dir.as_deref(), &rows, &strangers);
        for path in rows.iter().map(|r| &r.abs_path).chain(&strangers) {
            if scales.left() > 0 && !scales.known.contains_key(path) {
                scales.weigh(path);
            }
        }
        // With one worktree unweighed the total says nothing: nothing goes. A
        // folder without a row and without a weight only makes the total a floor.
        let every_one = rows.iter().all(|r| scales.known.contains_key(&r.abs_path));
        let freed = if every_one { self.free_down_to(max, &rows, &strangers, &mut scales, &settings) } else { Ok(0) };
        let old = js::now_ms() - WEIGHT_GOOD_MS;
        let mut oldest: Vec<(i64, String)> = scales.known.iter().filter(|(_, w)| w.at <= old).map(|(path, w)| (w.at, path.clone())).collect();
        oldest.sort();
        for (_, path) in oldest.into_iter().take(scales.left()) {
            scales.weigh(&path);
        }
        if let Some(Err(error)) = dir.map(|dir| write_state(&dir, WEIGHTS_FILE, &json!(scales.known))) {
            self.host.warn(&format!("[worktree-gc] the weights of the worktrees were not saved: {error}"));
        }
        freed
    }

    /// Over the disk cap the finished folders go, the oldest first, through the
    /// same sweep: an open card, somebody inside or unsaved work keeps a folder.
    /// What cannot go is only reported, the `strangers` always.
    fn free_down_to(&self, max: u64, rows: &[StoredRow], strangers: &BTreeSet<String>, scales: &mut Scales, settings: &GcSettings) -> Result<usize, String> {
        let mut held = scales.total();
        if held <= max {
            return Ok(0);
        }
        self.refresh_holders();
        let (mut freed, mut left) = (0, rows.len());
        for row in rows {
            if held <= max {
                break;
            }
            if self.ports.task_of(&row.id)?.is_some_and(|t| t.status != TaskStatus::Done || self.host.is_in_flight(&t.task_id)) {
                continue;
            }
            // Asked before weighing, or the folders that stay would use up every round.
            if !self.would_go(row, settings) {
                continue;
            }
            // A stored weight can be hours old: read again right before the removal.
            if !scales.fresh.contains(&row.abs_path) {
                if scales.left() == 0 {
                    break;
                }
                scales.weigh(&row.abs_path);
                held = scales.total();
                if held <= max {
                    break;
                }
            }
            self.sweep(&[row.as_gc()], settings);
            if !exists(&row.abs_path) {
                held -= scales.known.remove(&row.abs_path).map_or(0, |w| w.bytes);
                freed += 1;
                left -= 1;
            }
        }
        if held > max {
            let unknown: u64 = strangers.iter().filter_map(|path| scales.known.get(path)).map(|w| w.bytes).sum();
            self.host.warn(&format!(
                "[worktree-gc] over the disk cap: {} MB held by {left} worktrees and {} folders Topics does not know ({} MB, never removed), cap {} MB; the rest is open, in use or not saved",
                held >> 20,
                strangers.len(),
                unknown >> 20,
                max >> 20
            ));
        }
        Ok(freed)
    }

    /// What the sweep answers about this folder, without touching it.
    fn would_go(&self, row: &StoredRow, settings: &GcSettings) -> bool {
        let population = [row.as_gc()];
        let host = PassHost { runner: self, population: &population, settings, preview: true };
        let planned = plan_sweep(&host, &population, js::now_ms());
        planned.iter().any(|(_, outcome)| !matches!(outcome.action, PlannedAction::Keep | PlannedAction::Error))
    }
}
