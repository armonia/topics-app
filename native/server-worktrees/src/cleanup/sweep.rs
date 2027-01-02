//! `sweepWorktrees` of `server/services/worktree-gc.ts`: one pass over the
//! worktrees, asking [`CleanupPorts`] for every fact and every act.

use serde::Serialize;

use super::decide::*;
use super::holders::LIVE_SESSION_REASON;
use crate::ports::{CleanupPorts, GcWorktree, NoteKind, TaskRef};

#[derive(Debug, Clone, Default, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SweepSummary {
    pub total: usize,
    pub reaped: usize,
    pub archived: usize,
    pub abandoned: usize,
    pub unbound: usize,
    pub freed: usize,
    pub kept: usize,
    pub residue_committed: usize,
    pub slimmed: usize,
    pub slimmed_bytes: u64,
    pub errors: usize,
    /// In the order the reasons were first met.
    pub kept_reasons: Vec<(String, usize)>,
}

impl SweepSummary {
    fn keep(&mut self, reason: &str) {
        self.kept += 1;
        let key = normalize_keep_reason(reason);
        match self.kept_reasons.iter_mut().find(|(k, _)| *k == key) {
            Some(entry) => entry.1 += 1,
            None => self.kept_reasons.push((key, 1)),
        }
    }
}

/// A worktree made by another tool is left alone for a day.
pub fn registered_lately(wt: &GcWorktree, now_ms: i64) -> bool {
    match wt.source.as_deref() {
        None | Some("") | Some("topics") => false,
        Some(_) => wt.created_at_ms.is_none_or(|born| now_ms - born < MIN_REMOVAL_AGE_MS),
    }
}

struct Sweep<'a> {
    host: &'a dyn CleanupPorts,
    summary: SweepSummary,
}

impl Sweep<'_> {
    fn name(wt: &GcWorktree) -> &str {
        wt.branch_name.as_deref().unwrap_or(&wt.id)
    }

    fn free_checkout(&mut self, wt: &GcWorktree, task: Option<&str>, reason: &str, note: Option<String>) -> Result<bool, String> {
        if !self.host.can_free_checkout() {
            return Ok(false);
        }
        let branch = wt.branch_name.as_deref().filter(|b| !b.is_empty());
        // A folder moved to another branch: the note names it, and a stored branch
        // that no longer exists is neither stamped nor offered as the way back.
        let moved = task.and_then(|_| self.host.folder_branch(wt));
        let stored_gone = moved.as_ref().is_some_and(|m| m.stored_gone);
        if let (Some(task), Some(branch), false) = (task, branch, stored_gone) {
            if let Err(error) = self.host.stamp_delivery_branch(task, branch) {
                self.host.log(&format!("[worktree-gc] timbro del ramo fallito per {task}: {error}"));
            }
        }
        if !self.host.free_checkout(&wt.id)? {
            return Ok(false);
        }
        self.summary.freed += 1;
        self.host.log(&format!("[worktree-gc] checkout liberato {} — {reason} (branch conservato)", Self::name(wt))); // allow-emdash: log line kept identical to Bun
        if let (Some(task), Some(moved)) = (task, &moved) {
            let also = match branch.filter(|_| !moved.stored_gone) {
                Some(branch) => format!(" Resta anche il ramo della card, `{branch}`."),
                None => String::new(),
            };
            let other = &moved.branch;
            let note = format!(
                "Cartella del worktree liberata per fare spazio: {reason}. Era sul ramo `{other}`, che è intatto e non risulta su main (`git switch {other}` per riprenderlo).{also}"
            );
            self.host.note_on_task(task, &note, NoteKind::Plain);
        } else if let (Some(task), Some(branch)) = (task, branch) {
            let note = note.unwrap_or_else(|| {
                format!(
                    "🧹 Cartella del worktree liberata per fare spazio: {reason}. \
                     Il lavoro NON è perso: vive sul branch `{branch}`, che è intatto \
                     (`git log main..{branch}` per vederlo, `git switch {branch}` per riprenderlo)."
                )
            });
            self.host.note_on_task(task, &note, NoteKind::Plain);
        }
        Ok(true)
    }

    fn slim_kept(&mut self, wt: &GcWorktree, status: Option<TaskStatus>, archived: bool, present: bool) {
        if !self.host.can_slim() || !present || !should_slim_on_keep(status, archived) {
            return;
        }
        match self.host.slim(wt) {
            Ok(0) => {}
            Ok(bytes) => {
                self.summary.slimmed += 1;
                self.summary.slimmed_bytes += bytes;
            }
            Err(error) => self.host.log(&format!("[worktree-gc] slim fallito su {}: {error}", Self::name(wt))),
        }
    }

    /// Why the folder must stay for what only it has; a failed read keeps it, a missing folder holds none.
    fn own_file(&self, wt: &GcWorktree) -> Option<String> {
        if !self.host.disk_present(&wt.abs_path) {
            return None;
        }
        self.host.own_ignored(wt).unwrap_or_else(|_| Some("file ignorati illeggibili".into()))
    }

    /// Somebody holds the folder right now.
    fn held_now(&self, wt: &GcWorktree) -> Option<String> {
        self.host.disk_present(&wt.abs_path).then(|| self.host.held_now(wt)).flatten()
    }

    fn one(&mut self, wt: &GcWorktree, now_ms: i64) -> Result<(), String> {
        let host = self.host;
        let name = Self::name(wt).to_owned();
        if let Some(inside) = host.live_inside(wt) {
            self.summary.keep(if inside.is_empty() { LIVE_SESSION_REASON } else { &inside });
            return Ok(());
        }
        let held = if host.foreign(wt) {
            Some("cartella fuori dai worktree di Topics")
        } else if host.locked_by_others(wt) {
            Some("worktree bloccato da un altro (git worktree lock)")
        } else if registered_lately(wt, now_ms) {
            Some("made by another tool less than 24 h ago")
        } else {
            None
        };
        if let Some(reason) = held {
            self.summary.keep(reason);
            return Ok(());
        }
        let task = host.resolve_task(&wt.id)?;
        let task_id = task.as_ref().map(|t| t.task_id.as_str());
        if task_id.is_some_and(|id| host.is_busy(id)) {
            self.summary.keep("turno in corso sul task");
            return Ok(());
        }
        let status = task.as_ref().map(|t: &TaskRef| t.status);
        let archived = task.as_ref().is_some_and(|t| t.archived);
        // A probe that fails reads as "not merged".
        let branch = if wt.mode == Mode::Branch {
            host.branch_status(wt).unwrap_or(BranchState::Unmerged)
        } else {
            host.head_status(wt).unwrap_or(BranchState::Unmerged)
        };
        let landed = |id: &str| host.delivery_landed(id, wt).unwrap_or(None);
        if wt.mode == Mode::Branch && branch == BranchState::Gone {
            if let Some(stays) = self.held_now(wt).or_else(|| self.own_file(wt)) {
                self.summary.keep(&stays);
                return Ok(());
            }
            let landed = task_id.and_then(landed);
            let ghost = decide_ghost_row(status, archived, landed);
            if let (Some(id), GhostAction::Park, true) = (task_id, ghost.task, host.can_abandon()) {
                if host.abandon(id, wt, ghost.reason)? {
                    self.summary.abandoned += 1;
                    let status = status.map_or("", TaskStatus::as_str);
                    host.log(&format!("[worktree-gc] abbandonato {name} — branch sparito sotto un task '{status}'")); // allow-emdash: log line kept identical to Bun
                } else {
                    self.summary.keep("parcheggio fallito su branch sparito");
                }
                return Ok(());
            }
            if let (Some(id), GhostAction::Unbind, true) = (task_id, ghost.task, host.can_unbind()) {
                if host.unbind(id, wt, ghost.reason, landed == Some(true))? {
                    self.summary.unbound += 1;
                    let status = status.map_or("", TaskStatus::as_str);
                    host.log(&format!("[worktree-gc] slegato {name} — {} (task '{status}' fermo dov'era)", ghost.reason)); // allow-emdash: log line kept identical to Bun
                } else {
                    self.summary.keep("scioglimento fallito su branch sparito");
                }
                return Ok(());
            }
            if task_id.is_some() && ghost.task != GhostAction::None {
                let verb = if ghost.task == GhostAction::Park { "parcheggiare" } else { "slegare" };
                self.summary.keep(&format!("branch sparito ma l'host non sa {verb}"));
                return Ok(());
            }
            if host.reap(&wt.id)? {
                self.summary.reaped += 1;
                host.log(&format!("[worktree-gc] reaped {name} — branch già sparito (riga fantasma)")); // allow-emdash: log line kept identical to Bun
            } else {
                self.summary.errors += 1;
            }
            return Ok(());
        }
        let present = host.disk_present(&wt.abs_path);
        let probe = if present { host.real_dirt(&wt.abs_path).unwrap_or_default() } else { crate::ports::Dirt { ok: true, ..Default::default() } };
        if probe.no_git {
            self.summary.keep("worktree rotto: manca .git");
            host.log(&format!("[worktree-gc] {name}: la cartella {} non ha .git, worktree rotto, lasciato intatto", wt.abs_path));
            if let Some(id) = task_id {
                host.note_on_task(
                    id,
                    &format!("⚠️ Worktree `{name}` rotto: la cartella non ha più il suo .git (path: `{}`). Non lo tocco e non lo leggo attraverso un repo genitore.", wt.abs_path),
                    NoteKind::ServiceOnce,
                );
            }
            return Ok(());
        }
        let unregistered = probe.unregistered;
        let landed_unregistered = match task_id {
            Some(id) if unregistered && branch != BranchState::Merged => landed(id),
            _ => None,
        };
        let idle_days = match task_id {
            Some(id) if status == Some(TaskStatus::InProgress) => host.idle_days(id),
            _ => None,
        };
        let mut decided = decide_worktree_reap(&ReapInput {
            task_status: status,
            task_archived: archived,
            can_commit_residue: host.can_commit_residue(),
            has_real_dirt: !probe.ok || !probe.paths.is_empty(),
            unregistered,
            merged_into_main: branch == BranchState::Merged || landed_unregistered == Some(true),
            branch_gone: branch == BranchState::Gone,
            mode: wt.mode,
            idle_days,
            abandon_after_days: host.abandon_after_days(),
        });
        // Every action but `keep` ends with the folder gone: asked before anything is
        // committed, archived or parked for it. Held by somebody: not even slimmed.
        if decided.action != ReapAction::Keep {
            if let Some(holder) = self.held_now(wt) {
                self.summary.keep(&holder);
                return Ok(());
            }
            if let Some(own) = self.own_file(wt) {
                decided = ReapDecision { action: ReapAction::Keep, reason: own };
            }
        }
        if decided.action == ReapAction::CommitResidue {
            if host.commit_residue(wt).unwrap_or(false) {
                self.summary.residue_committed += 1;
                host.log(&format!("[worktree-gc] residuo salvato sul branch {name} — la cartella non è più l'unica copia")); // allow-emdash: log line kept identical to Bun
                if self.free_checkout(wt, task_id, "modifiche non committate salvate sul branch", None)? {
                    return Ok(());
                }
            }
            decided = ReapDecision { action: ReapAction::Keep, reason: "modifiche non committate (junk escluso)".into() };
        }
        let reason = decided.reason;
        match decided.action {
            ReapAction::Keep => {
                self.summary.keep(&reason);
                if let (Some(id), true) = (task_id, reason.contains("non committate")) {
                    let note = if !probe.ok {
                        format!("⚠️ Worktree `{name}` tenuto: la sonda git non ha risposto (path: `{}`). Verificare a mano: potrebbe contenere lavoro non committato.", wt.abs_path)
                    } else {
                        format!("⚠️ Worktree `{name}` tenuto per modifiche non committate (path: `{}`). Il lavoro non si perde, ma non e' su nessun commit: committare o salvare prima di eliminare il worktree.", wt.abs_path)
                    };
                    host.note_on_task(id, &note, NoteKind::ServiceOnce);
                }
                self.slim_kept(wt, status, archived, present);
            }
            ReapAction::FreeCheckout => {
                let mut note = None;
                if reason == REVIEW_ON_MAIN_REASON {
                    let branch = wt.branch_name.as_deref().unwrap_or("null");
                    note = Some(format!(
                        "🧹 Cartella del worktree liberata: il ramo `{branch}` è già in origin/main, la cartella era una copia in più. Per ripartire: `git switch {branch}` (il ramo è intatto)."
                    ));
                }
                if !self.free_checkout(wt, task_id, &reason, note)? {
                    self.summary.keep(&reason);
                    self.slim_kept(wt, status, archived, present);
                }
            }
            ReapAction::Abandon => match task_id {
                Some(id) if host.can_abandon() => {
                    if host.abandon(id, wt, &reason)? {
                        self.summary.abandoned += 1;
                        host.log(&format!("[worktree-gc] abbandonato {name} — {reason} (branch conservato)")); // allow-emdash: log line kept identical to Bun
                    } else {
                        self.summary.keep("parcheggio del task abbandonato fallito");
                    }
                }
                Some(_) => self.summary.keep("da abbandonare ma l'host non sa parcheggiare"),
                None => self.summary.keep("da abbandonare ma senza task a cui agganciarsi"),
            },
            ReapAction::ArchiveThenFree => {
                let Some(id) = task_id else {
                    if wt.mode == Mode::Branch && branch != BranchState::Gone && self.free_checkout(wt, None, "orfano: nessun task a cui landare, branch conservato", None)? {
                        return Ok(());
                    }
                    self.summary.keep("commit non su main e nessun task a cui landarli (orfano)");
                    self.slim_kept(wt, status, archived, present);
                    return Ok(());
                };
                let saved = host.archive_branch(id, wt).unwrap_or(false);
                if saved {
                    self.summary.archived += 1;
                    host.log(&format!("[worktree-gc] archived {name} under the task's archive ref (not merged into main)"));
                }
                let why = match host.merged_pr_note(wt) {
                    Some(differs) => format!("task chiuso, {differs}; commit archiviati"),
                    None => "task chiuso con commit non su main: archiviati, NON uniti a main".into(),
                };
                if saved && self.free_checkout(wt, task_id, &why, None)? {
                    return Ok(());
                }
                self.summary.keep(if saved { "archiviato ma checkout non liberabile" } else { "commit non su main e archivio non riuscito" });
                self.slim_kept(wt, status, archived, present);
            }
            ReapAction::Reap | ReapAction::CommitResidue => {
                if host.reap(&wt.id)? {
                    self.summary.reaped += 1;
                    host.log(&format!("[worktree-gc] reaped {name} — {reason}")); // allow-emdash: log line kept identical to Bun
                    if let (true, Some(id)) = (unregistered, task_id) {
                        host.note_on_task(
                            id,
                            &format!("🧹 Cartella del worktree `{name}` non più registrata in git, rimossa (path: `{}`). Il lavoro è su main.", wt.abs_path),
                            NoteKind::ServiceOnce,
                        );
                    }
                } else {
                    self.summary.errors += 1;
                }
            }
        }
        Ok(())
    }
}

pub fn sweep_worktrees(host: &dyn CleanupPorts, worktrees: &[GcWorktree], now_ms: i64) -> SweepSummary {
    let mut summary = SweepSummary { total: worktrees.len(), ..SweepSummary::default() };
    for wt in worktrees {
        judge(host, wt, now_ms, &mut summary);
    }
    tell(host, &summary);
    summary
}

/// One worktree, decided and acted on; what came of it is added to `summary`.
pub(super) fn judge(host: &dyn CleanupPorts, wt: &GcWorktree, now_ms: i64, summary: &mut SweepSummary) {
    let mut sweep = Sweep { host, summary: std::mem::take(summary) };
    if let Err(error) = sweep.one(wt, now_ms) {
        sweep.summary.errors += 1;
        host.log(&format!("[worktree-gc] error on {}: {error}", wt.id));
    }
    *summary = sweep.summary;
}

/// The lines a sweep leaves in the log.
pub(super) fn tell(host: &dyn CleanupPorts, s: &SweepSummary) {
    if s.reaped + s.archived + s.abandoned + s.freed + s.residue_committed + s.slimmed + s.errors > 0 {
        host.log(&format!(
            "[worktree-gc] sweep done: {} reaped, {} archived, {} checkout liberati, {} residui salvati, {} abbandonati, {} snelliti ({:.0} MB), {} kept, {} errors (of {})",
            s.reaped, s.archived, s.freed, s.residue_committed, s.abandoned, s.slimmed, s.slimmed_bytes as f64 / 1_048_576.0, s.kept, s.errors, s.total
        ));
    }
    let mut reasons = s.kept_reasons.clone();
    reasons.sort_by(|a, b| b.1.cmp(&a.1));
    if !reasons.is_empty() {
        let listed: Vec<String> = reasons.iter().map(|(r, n)| format!("{n}× {r}")).collect();
        host.log(&format!("[worktree-gc] {} tenuti (di {}) — {}", s.kept, s.total, listed.join("; "))); // allow-emdash: log line kept identical to Bun
    }
}
