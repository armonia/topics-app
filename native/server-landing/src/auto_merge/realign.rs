//! Main brought INTO a card's branch, so the gates judge the tree that will land.
//!
//! Only on a clean tree, never by rewriting history, and undone when a gate says no.

use std::path::Path;

use super::dirt::worktree_real_dirt;
use super::renumber::{self, Renumbered};
use super::scripts::generated_baseline_script;
use super::service::MergePorts;
use super::text::{lines, parse_int, said, trim};
use super::types::*;
use crate::ports::{Answer, LandMerge, Output};

const MIGRATIONS_DIR: &str = "server/db/migrations";
const MANIFEST: &str = "server/db/migrations-embedded.ts";

/// The worktree `branch` is open in, when its folder still exists.
fn branch_worktree(ports: &MergePorts, repo: &str, branch: &str) -> Answer<Option<String>> {
    let listed = ports.git(repo, &["worktree", "list", "--porcelain"])?;
    if listed.code != 0 {
        return Ok(None);
    }
    let wanted = format!("branch refs/heads/{branch}");
    let mut path = None;
    for line in listed.stdout.split('\n').map(trim) {
        if let Some(at) = line.strip_prefix("worktree ") {
            path = Some(trim(at)).filter(|p| !p.is_empty());
        } else if line == wanted {
            return Ok(path.filter(|p| Path::new(p).exists()).map(str::to_owned));
        }
    }
    Ok(None)
}

pub(super) struct Realignment<'a> {
    pub ports: &'a MergePorts,
    pub repo: &'a str,
    /// What the branch must contain.
    pub base: &'a str,
    pub branch: &'a str,
    /// Pre-review only: a red gate leaves the merge in the agent's live worktree,
    /// where it can be fixed in the same turn.
    pub keep_merge_on_red: bool,
}

/// What happened: `blocked` stops the land, `note` says a merge was made.
#[derive(Default)]
pub(super) struct RealignRun {
    pub blocked: Option<AutoMergeResult>,
    pub note: Option<String>,
    pub commit: Option<String>,
}

impl RealignRun {
    fn blocked(code: LandSkipCode, reason: impl Into<String>) -> Self {
        Self {
            blocked: Some(AutoMergeResult::skipped(code, reason)),
            ..Self::default()
        }
    }
}

impl Realignment<'_> {
    fn git(&self, cwd: &str, args: &[&str]) -> Answer<Output> {
        self.ports.git(cwd, args)
    }

    fn head(&self, cwd: &str) -> Answer<Option<String>> {
        self.ports.word(cwd, &["rev-parse", "HEAD"])
    }

    fn scratch(&self) -> Answer<String> {
        let dir = self.ports.checkouts.scratch_dir("realign")?;
        let id = self.ports.checkouts.scratch_id(&[self.repo, self.branch])?;
        Ok(Path::new(&dir).join(id).to_string_lossy().into_owned())
    }

    /// `queue_hold`: GitHub's merge queue owns this branch, nothing may move it.
    pub fn run(
        &self,
        queue_hold: &mut dyn FnMut() -> Answer<Option<AutoMergeResult>>,
    ) -> Answer<RealignRun> {
        let (repo, base, branch) = (self.repo, self.base, self.branch);
        if self
            .ports
            .holds(repo, &["merge-base", "--is-ancestor", base, branch])?
        {
            return self.already_aligned();
        }
        let counted = self.git(repo, &["rev-list", "--count", &format!("{branch}..{base}")])?;
        // Not a number: git did not answer, and the land has its own gates to say so.
        let Some(behind) = parse_int(&counted.stdout).filter(|n| *n > 0) else {
            return Ok(RealignRun::default());
        };
        if let Some(held) = queue_hold()? {
            return Ok(RealignRun {
                blocked: Some(held),
                ..RealignRun::default()
            });
        }
        let live = branch_worktree(self.ports, repo, branch)?;
        if let Some(cwd) = &live {
            let dirt =
                worktree_real_dirt(self.ports.git.as_ref(), self.ports.checkouts.as_ref(), cwd)?;
            if !dirt.is_empty() {
                let shown = dirt
                    .iter()
                    .take(3)
                    .map(String::as_str)
                    .collect::<Vec<_>>()
                    .join(", ");
                return Ok(RealignRun::blocked(
                    LandSkipCode::RealignBlocked,
                    format!("il ramo '{branch}' è indietro di {behind} commit su '{base}' e va riallineato, ma il suo worktree ({cwd}) ha {} file non committati ({shown}): riportare main dentro il ramo li ingloberebbe nella fusione. Committa o scarta quel lavoro, poi rilancia il land", dirt.len()), // allow-italian: shown on the card
                ));
            }
            return self.merge_base_in(cwd, behind, true);
        }
        let cwd = self.scratch()?;
        self.ports.checkouts.discard(repo, &cwd)?;
        let add = self.git(repo, &["worktree", "add", &cwd, branch])?;
        if add.code != 0 {
            return Ok(RealignRun::blocked(
                LandSkipCode::RealignBlocked,
                format!("il ramo '{branch}' è indietro di {behind} commit su '{base}' e va riallineato, ma non si è potuto creare un worktree su cui fonderlo: {}", said(&add, 200, "git worktree add fallito")), // allow-italian: shown on the card
            ));
        }
        let run = self.merge_base_in(&cwd, behind, false);
        self.ports.checkouts.discard(repo, &cwd)?;
        run
    }

    /// Main is already in: only what a merge made by hand can leave behind.
    fn already_aligned(&self) -> Answer<RealignRun> {
        let mut run = RealignRun::default();
        if self.repair_manifest_order()? {
            // The reorder commit is the new head: the caller counts again and pins on it.
            let head = self.git(self.repo, &["rev-parse", self.branch])?;
            run.commit =
                Some(trim(&head.stdout).to_owned()).filter(|sha| head.code == 0 && !sha.is_empty());
            run.note = Some(format!("il manifest delle migration era fuori ordine dopo una fusione a mano di '{}' nel ramo: l'ho riordinato con un commit", self.base));
            // allow-italian: shown on the card
        }
        if let Some(clash) =
            self.ports
                .commits
                .spec_id_collision(self.repo, self.branch, self.base)?
        {
            run.blocked = Some(AutoMergeResult::skipped(
                LandSkipCode::RealignSpecIdCollision,
                clash,
            ));
        }
        Ok(run)
    }

    fn merge_base_in(&self, cwd: &str, behind: i64, live: bool) -> Answer<RealignRun> {
        let (base, branch) = (self.base, self.branch);
        let before = self.head(cwd)?;
        let message = format!("Riporta {base} nel ramo prima del land"); // allow-italian: commit message of the board
        let merge = self.git(cwd, &["merge", "--no-edit", "-m", &message, base])?;
        if merge.code != 0 {
            let unmerged = self.git(cwd, &["diff", "--diff-filter=U", "--name-only"])?;
            let files = if unmerged.code == 0 {
                lines(&unmerged.stdout)
            } else {
                Vec::new()
            };
            // Only when EVERY conflict is a generated file: next to a code conflict
            // the whole merge goes back to the agent.
            if !files.is_empty()
                && files.iter().all(|f| generated_baseline_script(f).is_some())
                && self.settle_baselines(cwd, &files)?
            {
                self.refresh_manifest(cwd)?;
                let which = if files.len() == 1 {
                    "una baseline generata".to_owned()
                } else {
                    format!("{} baseline generate", files.len())
                }; // allow-italian: shown on the card
                let note = format!("il ramo era indietro di {behind} commit su '{base}': ci ho riportato main dentro; l'unico conflitto era su {which} ({}), che ho rigenerato dallo script che la scrive prima di valutare i cancelli", files.join(", ")); // allow-italian: shown on the card
                let commit = self.head(cwd)?;
                return Ok(RealignRun {
                    blocked: self.red_gates(cwd, before.as_deref(), behind, live)?,
                    note: Some(note),
                    commit,
                });
            }
            let _ = self.git(cwd, &["merge", "--abort"]);
            // A merge that never started has no marks to look for: it goes to a person.
            if files.is_empty() {
                return Ok(RealignRun::blocked(
                    LandSkipCode::RealignBlocked,
                    format!("il ramo '{branch}' è indietro di {behind} commit su '{base}' e riportare main dentro il ramo non è nemmeno partito (nessun file in conflitto): {}", said(&merge, 300, "git merge fallito")), // allow-italian: shown on the card
                ));
            }
            let conflict = AutoMergeResult::Conflict {
                branch: branch.to_owned(),
                conflict_files: None,
                merge_conflict_files: None,
                realign_conflict: Some(RealignConflict { behind, files }),
            };
            return Ok(RealignRun {
                blocked: Some(conflict),
                ..RealignRun::default()
            });
        }
        self.refresh_manifest(cwd)?;
        let mut note = format!("il ramo era indietro di {behind} commit su '{base}': ci ho riportato main dentro (fusione pulita, nessun conflitto) prima di valutare i cancelli"); // allow-italian: shown on the card
        if let Some(before) = &before {
            // Two cards that took the same "next free number": settled here, not a CI round later.
            if let Some(clash) = self
                .ports
                .commits
                .migration_collision(self.repo, branch, base)?
            {
                return self.taken_back(
                    cwd,
                    before,
                    live,
                    LandSkipCode::RealignMigrationCollision,
                    clash,
                );
            }
            match renumber::duplicate_spec_ids(self.ports, cwd, before, base)? {
                Renumbered::Ambiguous { id, free_id, file } => {
                    let reason = format!("la fusione di '{base}' nel ramo porta due definizioni di `{id}` in {file} e non riesco a dire con certezza quale sia quella del ramo. Rinumerala tu nel primo id libero (`{free_id}`), aggiorna i suoi @covers/riferimenti, poi rimetti in review"); // allow-italian: shown on the card
                    return self.taken_back(
                        cwd,
                        before,
                        live,
                        LandSkipCode::RealignDuplicateIdAmbiguous,
                        reason,
                    );
                }
                Renumbered::Done(more) => {
                    // What is left is an id taken by an active change: not the branch's to keep.
                    if let Some(clash) = self.ports.commits.spec_id_collision(cwd, "HEAD", base)? {
                        return self.taken_back(
                            cwd,
                            before,
                            live,
                            LandSkipCode::RealignSpecIdCollision,
                            clash,
                        );
                    }
                    if let Some(more) = more {
                        note = format!("{note}; {more}");
                    }
                }
            }
        }
        let commit = self.head(cwd)?;
        Ok(RealignRun {
            blocked: self.red_gates(cwd, before.as_deref(), behind, live)?,
            note: Some(note),
            commit,
        })
    }

    /// The merge undone, or a sentence on why it stayed.
    fn undo(&self, cwd: &str, before: &str, live: bool) -> Answer<Option<String>> {
        let undone = self.ports.steps.undo_merge(LandMerge {
            cwd,
            branch: self.branch,
            default_branch: self.base,
            before,
            live,
        })?;
        Ok(undone
            .filter(|why| !why.is_empty())
            .map(|why| format!(". La fusione è rimasta nel worktree: {why}"))) // allow-italian: shown on the card
    }

    fn taken_back(
        &self,
        cwd: &str,
        before: &str,
        live: bool,
        code: LandSkipCode,
        reason: String,
    ) -> Answer<RealignRun> {
        let left = self.undo(cwd, before, live)?.unwrap_or_default();
        Ok(RealignRun::blocked(code, reason + &left))
    }

    /// The static gates on the merged tree. Not green = the branch goes back, so
    /// the next land measures again and nothing red is ever pushed.
    fn red_gates(
        &self,
        cwd: &str,
        before: Option<&str>,
        behind: i64,
        live: bool,
    ) -> Answer<Option<AutoMergeResult>> {
        let Some(verdict) = self.ports.scripts.static_gates(cwd)? else {
            return Ok(None);
        };
        let unmeasured = verdict.kind == GateKind::Unmeasured;
        let kept = !unmeasured && live && self.keep_merge_on_red;
        let left = match before {
            Some(before) if !kept => self.undo(cwd, before, live)?,
            _ => None,
        };
        let code = match (unmeasured, kept) {
            (true, _) => LandSkipCode::RealignGatesUnmeasured,
            (false, true) => LandSkipCode::RealignGatesRedKept,
            (false, false) => LandSkipCode::RealignGatesRed,
        };
        let what = if unmeasured {
            "i cancelli statici non hanno potuto misurare la fusione"
        } else {
            "la fusione fa uscire rosso un cancello statico"
        }; // allow-italian: shown on the card
        let end = match left {
            _ if kept => "La fusione è rimasta nel tuo worktree".to_owned(), // allow-italian: shown on the card
            Some(left) => format!("Non ho spinto niente{left}"), // allow-italian: shown on the card
            None => "Non ho spinto niente, il ramo è com'era".to_owned(), // allow-italian: shown on the card
        };
        let reason = format!(
            "il ramo '{}' era indietro di {behind} commit su '{}' e {what}: {}. {end}",
            self.branch, self.base, verdict.detail
        ); // allow-italian: shown on the card
        Ok(Some(AutoMergeResult::skipped(code, reason)))
    }

    /// Main's copy of each generated file, recorded again by its own script, and
    /// the merge completed. `false` = something did not go, the caller aborts.
    fn settle_baselines(&self, cwd: &str, files: &[String]) -> Answer<bool> {
        for file in files {
            if !self
                .ports
                .holds(cwd, &["checkout", self.base, "--", file])?
            {
                return Ok(false);
            }
            let rewrite = self.ports.scripts.regenerate_baseline(cwd, file)?;
            if rewrite.code != 0 {
                self.ports.log(&format!(
                    "[automerge] {file}: rigenerazione fallita nel worktree {cwd}: {}",
                    said(&rewrite, 300, "")
                )); // allow-italian: the line Bun logs
                return Ok(false);
            }
        }
        let mut add = vec!["add", "--"];
        add.extend(files.iter().map(String::as_str));
        if !self.ports.holds(cwd, &add)? {
            return Ok(false);
        }
        let left = self.git(cwd, &["diff", "--diff-filter=U", "--name-only"])?;
        if left.code != 0 || !trim(&left.stdout).is_empty() {
            return Ok(false);
        }
        self.ports.holds(cwd, &["commit", "--no-edit"])
    }

    /// The migrations manifest merges as `union`, without a conflict and without
    /// an order: its script writes it again inside our own merge commit.
    fn refresh_manifest(&self, cwd: &str) -> Answer<()> {
        let touched = self.git(
            cwd,
            &[
                "diff",
                "--name-only",
                "HEAD^1",
                "HEAD^2",
                "--",
                MIGRATIONS_DIR,
                MANIFEST,
            ],
        )?;
        if touched.code != 0 || trim(&touched.stdout).is_empty() {
            return Ok(());
        }
        let made = self.ports.scripts.regenerate_manifest(cwd)?;
        if made.code != 0 {
            self.ports.log(&format!(
                "[automerge] manifest delle migration non rigenerato in {cwd}: {}",
                said(&made, 300, "")
            )); // allow-italian: the line Bun logs
            return Ok(());
        }
        let changed = self.git(cwd, &["status", "--porcelain", "--", MANIFEST])?;
        if changed.code != 0 || trim(&changed.stdout).is_empty() {
            return Ok(());
        }
        self.git(cwd, &["add", "--", MANIFEST])?;
        self.git(cwd, &["commit", "--amend", "--no-edit"])?;
        Ok(())
    }

    /// `repairManifestOrder`: a manifest left out of order by a merge made by hand.
    /// `true` only when a commit was added to the branch.
    fn repair_manifest_order(&self) -> Answer<bool> {
        let shown = self.git(self.repo, &["show", &format!("{}:{MANIFEST}", self.branch)])?;
        if shown.code != 0 || !self.ports.commits.manifest_out_of_order(&shown.stdout)? {
            return Ok(false);
        }
        if let Some(cwd) = branch_worktree(self.ports, self.repo, self.branch)? {
            if !worktree_real_dirt(self.ports.git.as_ref(), self.ports.checkouts.as_ref(), &cwd)?
                .is_empty()
            {
                return Ok(false);
            }
            return self.reorder_manifest(&cwd);
        }
        let cwd = self.scratch()?;
        self.ports.checkouts.discard(self.repo, &cwd)?;
        if !self
            .ports
            .holds(self.repo, &["worktree", "add", &cwd, self.branch])?
        {
            return Ok(false);
        }
        let done = self.reorder_manifest(&cwd);
        self.ports.checkouts.discard(self.repo, &cwd)?;
        done
    }

    fn reorder_manifest(&self, cwd: &str) -> Answer<bool> {
        let made = self.ports.scripts.regenerate_manifest(cwd)?;
        if made.code != 0 {
            self.ports.log(&format!(
                "[automerge] manifest delle migration non rigenerato in {cwd}: {}",
                said(&made, 300, "")
            )); // allow-italian: the line Bun logs
            return Ok(false);
        }
        if !self.ports.holds(
            cwd,
            &[
                "commit",
                "-m",
                "Reorder the migrations manifest after the merge",
                "--",
                MANIFEST,
            ],
        )? {
            self.git(cwd, &["checkout", "--", MANIFEST])?;
            self.ports.log(&format!("[automerge] manifest delle migration riordinato ma non committato in {cwd}: ripristinato")); // allow-italian: the line Bun logs
            return Ok(false);
        }
        Ok(true)
    }
}
