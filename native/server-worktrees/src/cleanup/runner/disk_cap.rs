//! The caps of a round: how many folders and, over them, how much disk.

use std::collections::HashMap;
use std::path::Path;

use topics_server_core::js;

use super::{lock, GcRunner};
use super::super::decide::TaskStatus;
use super::super::disk::{exists, HOUR_MS};
use super::super::own_size::own_bytes;
use crate::ports::*;

const SIZE_TTL_MS: i64 = 6 * HOUR_MS;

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
            counted + project_id.map_or_else(|| self.disk_cap_pass().unwrap_or_else(failed), |_| 0)
        };
        self.cap.run(pass).unwrap_or(0)
    }

    /// Weighing walks every file: an answer is good for some hours.
    fn weighed(&self, path: &str) -> u64 {
        let now = js::now_ms();
        if let Some((at, bytes)) = lock(&self.sizes).get(path) {
            if now - at < SIZE_TTL_MS {
                return *bytes;
            }
        }
        let bytes = own_bytes(Path::new(path));
        lock(&self.sizes).insert(path.to_owned(), (now, bytes));
        bytes
    }

    /// Over the disk cap the finished folders go, the oldest first, through the
    /// same sweep: an open card, somebody inside or unsaved work keeps a folder.
    /// What cannot go is only reported.
    fn disk_cap_pass(&self) -> Result<usize, String> {
        let settings = self.host.settings();
        let Some(max) = settings.max_bytes else { return Ok(0) };
        let mut rows: Vec<StoredRow> = self.rows()?.into_iter().filter(|r| self.is_ours(&r.abs_path) && exists(&r.abs_path)).collect();
        let weights: HashMap<String, u64> = rows.iter().map(|r| (r.id.clone(), self.weighed(&r.abs_path))).collect();
        let mut held: u64 = weights.values().sum();
        if held <= max {
            return Ok(0);
        }
        self.refresh_holders();
        rows.sort_by_key(|r| r.created_at_ms.unwrap_or(0));
        let (mut freed, mut left) = (0, rows.len());
        for row in rows {
            if held <= max {
                break;
            }
            if self.ports.task_of(&row.id)?.is_some_and(|t| t.status != TaskStatus::Done || self.host.is_in_flight(&t.task_id)) {
                continue;
            }
            self.sweep(&[row.as_gc()], &settings);
            if !exists(&row.abs_path) {
                held -= weights.get(&row.id).copied().unwrap_or(0);
                lock(&self.sizes).remove(&row.abs_path);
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
}
