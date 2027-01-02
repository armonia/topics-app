//! The caps of a round: how many folders and, over them, how much disk.

use std::collections::{BTreeMap, HashSet};
use std::path::Path;

use serde::{Deserialize, Serialize};
use serde_json::json;
use topics_server_core::js;

use super::{GcRunner, PassHost};
use super::super::decide::TaskStatus;
use super::super::disk::{exists, HOUR_MS};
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
    fn load(dir: Option<&Path>, rows: &[StoredRow]) -> Scales {
        let raw = dir.and_then(|dir| std::fs::read(dir.join(WEIGHTS_FILE)).ok());
        let mut known: BTreeMap<String, Weight> = raw.and_then(|raw| serde_json::from_slice(&raw).ok()).unwrap_or_default();
        known.retain(|path, _| rows.iter().any(|r| r.abs_path == *path));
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

    /// The disk cap of a round. The never weighed come first, the oldest folders
    /// ahead; the folders go only once every one has a weight; what is left of the
    /// limit reads the old weights again, the oldest first.
    fn disk_cap_pass(&self) -> Result<usize, String> {
        let settings = self.host.settings();
        let Some(max) = settings.max_bytes else { return Ok(0) };
        let mut rows: Vec<StoredRow> = self.rows()?.into_iter().filter(|r| self.is_ours(&r.abs_path) && exists(&r.abs_path)).collect();
        rows.sort_by_key(|r| r.created_at_ms.unwrap_or(0));
        let dir = self.host.report_dir();
        let mut scales = Scales::load(dir.as_deref(), &rows);
        for row in &rows {
            if scales.left() > 0 && !scales.known.contains_key(&row.abs_path) {
                scales.weigh(&row.abs_path);
            }
        }
        // With one folder unweighed the total says nothing: nothing goes.
        let every_one = rows.iter().all(|r| scales.known.contains_key(&r.abs_path));
        let freed = if every_one { self.free_down_to(max, &rows, &mut scales, &settings) } else { Ok(0) };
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
    /// What cannot go is only reported.
    fn free_down_to(&self, max: u64, rows: &[StoredRow], scales: &mut Scales, settings: &GcSettings) -> Result<usize, String> {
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
            self.host.warn(&format!(
                "[worktree-gc] over the disk cap: {} MB held by {left} worktrees, cap {} MB; the rest is open, in use or not saved",
                held >> 20,
                max >> 20
            ));
        }
        Ok(freed)
    }

    /// What the sweep answers about this folder, without touching it.
    fn would_go(&self, row: &StoredRow, settings: &GcSettings) -> bool {
        let population = [row.as_gc()];
        let host = PassHost { runner: self, population: &population, settings, preview: true, asked: None };
        let planned = plan_sweep(&host, &population, js::now_ms());
        planned.iter().any(|(_, outcome)| !matches!(outcome.action, PlannedAction::Keep | PlannedAction::Error))
    }
}
