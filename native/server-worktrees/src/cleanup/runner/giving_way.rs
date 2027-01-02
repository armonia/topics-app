//! The long parts of a round, which let the rounds in line go between one folder and the next
//! (`topics_server_core::background`). What was read before a pause never decides after it.

use std::collections::{HashMap, HashSet};

use topics_server_core::js;

use super::{lock, GcRunner, PassHost, GC_INTERVAL};
use super::super::decide::TaskStatus;
use super::super::disk::exists;
use super::super::sweep::{judge, tell, SweepSummary};
use crate::lifecycle::{plan_over_cap, CapRow};
use crate::ports::*;

impl GcRunner {
    /// Between two folders of a long round: the rounds in line go first. True when they went.
    /// Who was where and which locks are not ours are read again here; the rows and the
    /// settings are for who asked, and no decision may come from those of before.
    pub(super) fn others_went(&self) -> Result<bool, String> {
        if !topics_server_core::background::give_way() {
            return Ok(false);
        }
        self.refresh_holders();
        if let Some(root) = self.root_pass(&self.host.settings()).preview()? {
            *lock(&self.locked_by_others) = root.locked_by_others;
        }
        Ok(true)
    }

    /// Every row, one at a time. One that came while others had their turn waits for the next
    /// round, one that went is not looked for, and a `list` written meanwhile ends the sweep.
    pub(super) fn sweep_rows(&self) -> Result<SweepSummary, String> {
        let mut settings = self.host.settings();
        let mut population = self.population(true)?;
        let ids: Vec<String> = population.iter().map(|wt| wt.id.clone()).collect();
        let mut summary = SweepSummary { total: ids.len(), ..SweepSummary::default() };
        for (n, id) in ids.iter().enumerate() {
            if n > 0 && self.others_went()? {
                settings = self.host.settings();
                population = self.population(true)?;
            }
            if settings.list_only {
                break;
            }
            let Some(wt) = population.iter().find(|wt| wt.id == *id) else { continue };
            let host = PassHost { runner: self, population: &population, settings: &settings, preview: false, asked: None };
            judge(&host, wt, js::now_ms(), &mut summary);
            self.note_judged(id);
        }
        tell(&PassHost { runner: self, population: &population, settings: &settings, preview: false, asked: None }, &summary);
        Ok(summary)
    }

    /// What a round has judged stays judged until the next one. The cap asks the same rule the
    /// sweep asks: over it for good, it judged every folder again after each sweep and at the
    /// birth of each checkout, hundreds of them and always with the same answer.
    fn judged_lately(&self, id: &str) -> bool {
        let good = GC_INTERVAL.as_millis() as i64;
        lock(&self.judged).get(id).is_some_and(|at| (self.clock)() - at < good)
    }

    fn note_judged(&self, id: &str) {
        let (now, good) = ((self.clock)(), GC_INTERVAL.as_millis() as i64);
        let mut judged = lock(&self.judged);
        judged.retain(|_, at| now - *at < good);
        judged.insert(id.to_owned(), now);
    }

    /// The cap on the number of folders. After others had their turn it is worked out from the
    /// start, for the folders not yet tried.
    pub(super) fn cap_pass(&self, project_id: Option<&str>) -> Result<usize, String> {
        let (mut slimmed, mut freed) = (HashSet::new(), 0);
        loop {
            let (gone, interrupted) = self.cap_stretch(project_id, &mut slimmed)?;
            freed += gone;
            if !interrupted {
                return Ok(freed);
            }
        }
    }

    /// How many went, and whether others had their turn before the end.
    fn cap_stretch(&self, project_id: Option<&str>, slimmed: &mut HashSet<String>) -> Result<(usize, bool), String> {
        let settings = self.host.settings();
        if settings.list_only {
            return Ok((0, false));
        }
        let max = settings.max_per_project;
        let rows = self.rows()?;
        let counts = |row: &StoredRow| row.status.as_deref() != Some("error");
        let in_root: Vec<bool> = rows
            .iter()
            .map(|r| project_id.is_none_or(|p| p == r.project_id) && self.is_ours(&r.abs_path) && exists(&r.abs_path))
            .collect();
        let mut counted: HashMap<&str, usize> = HashMap::new();
        for (row, _) in rows.iter().zip(&in_root).filter(|(row, inside)| **inside && counts(row)) {
            *counted.entry(&row.project_id).or_default() += 1;
        }
        if counted.values().all(|n| *n <= max) {
            return Ok((0, false));
        }
        self.refresh_holders();
        let reads = self.burst_reads(true);
        let mut cap_rows = Vec::new();
        for (row, inside) in rows.iter().zip(&in_root) {
            let mut exempt = false;
            if *inside && counted.get(row.project_id.as_str()).is_some_and(|n| *n > max) {
                let working = self.ports.task_of(&row.id)?.is_some_and(|t| t.status == TaskStatus::InProgress || self.host.is_in_flight(&t.task_id));
                exempt = working || self.seen(&reads, &row.abs_path, Self::row_at(&reads, &row.abs_path)).is_some();
            }
            cap_rows.push(CapRow {
                id: row.id.clone(),
                project_id: row.project_id.clone(),
                created_at_ms: row.created_at_ms.unwrap_or(0),
                status: row.status.clone().unwrap_or_else(|| "ready".into()),
                in_root: *inside,
                exempt,
            });
        }
        let mut freed = 0;
        for plan in plan_over_cap(&cap_rows, max) {
            let candidates: Vec<&StoredRow> = plan.reap.iter().filter_map(|id| rows.iter().rev().find(|r| r.id == *id)).collect();
            for row in &candidates {
                if !settings.saved_only && slimmed.insert(row.id.clone()) && !self.something_runs_inside(&row.id, &row.abs_path) {
                    self.slim(&row.abs_path);
                    if self.others_went()? {
                        return Ok((freed, true));
                    }
                }
            }
            let mut gone = 0;
            for row in candidates {
                if gone >= plan.excess {
                    break;
                }
                if self.judged_lately(&row.id) {
                    continue;
                }
                let s = self.sweep(&[row.as_gc()], &settings);
                self.note_judged(&row.id);
                gone += s.reaped + s.freed + s.abandoned + s.unbound;
                if self.others_went()? {
                    return Ok((freed + gone, true));
                }
            }
            freed += gone;
        }
        Ok((freed, false))
    }
}
