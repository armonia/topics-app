//! The merge itself, and the checkout it happens in. The shared checkout can be
//! on main, on another branch, or full of somebody's uncommitted work: none of
//! that is ever moved, folded in or lost.

use std::path::Path;

use super::foreign::Probe;
use super::land::{stop, Landing, Stop};
use super::origin::worktree_on;
use super::text::{filled, head, lines, said, trim};
use super::types::*;
use crate::ports::{Advance, Answer, LandViaPr, LandViaPrRequest, LastLook, Output};

/// What came of handing the branch to the merge.
enum Handed {
    Merged { via_pr: bool },
    Refused(AutoMergeResult),
}

/// The files of a git answer, whatever its exit code.
fn listed(out: &Output) -> Vec<String> {
    lines(&out.stdout)
}

impl Landing<'_> {
    fn git(&self, cwd: &str, args: &[&str]) -> Answer<Output> {
        self.ports.git(cwd, args)
    }

    /// What the merge is given: the measured commit when there is one.
    fn merge_ref(&self) -> &str {
        self.pinned.as_deref().unwrap_or(&self.branch)
    }

    fn scratch(&self, more: &[&str]) -> Answer<String> {
        let checkouts = self.ports.checkouts.as_ref();
        let mut parts = vec![self.repo.as_str()];
        parts.extend_from_slice(more);
        Ok(Path::new(&checkouts.scratch_dir("land")?)
            .join(checkouts.scratch_id(&parts)?)
            .to_string_lossy()
            .into_owned())
    }

    /// Runs `work` in a throwaway worktree at `at`, which is gone afterwards.
    fn in_scratch(
        &mut self,
        cwd: &str,
        at: &[&str],
        failed: &str,
        work: impl FnOnce(&mut Self) -> Answer<AutoMergeResult>,
    ) -> Answer<AutoMergeResult> {
        // A leftover of a land that crashed would stop the new one.
        self.ports.checkouts.discard(&self.repo, cwd)?;
        let mut args = vec!["worktree", "add"];
        args.extend_from_slice(at);
        let add = self.git(&self.repo, &args)?;
        if add.code != 0 {
            return Ok(AutoMergeResult::skipped(
                LandSkipCode::WorktreeAddFailed,
                format!("{failed}: {}", said(&add, 200, "git worktree add fallito")),
            )); // allow-italian: shown on the card
        }
        let result = work(self);
        self.ports.checkouts.discard(&self.repo, cwd)?;
        result
    }

    pub(super) fn merge(&mut self) -> Answer<AutoMergeResult> {
        let checkout_branch = self.checkout_branch.clone();
        if checkout_branch.as_deref() == Some(self.main.as_str()) {
            let (repo, main) = (self.repo.clone(), self.main.clone());
            return self.merge_in_open_checkout(&repo, &main, true);
        }
        let shown = checkout_branch.unwrap_or_else(|| "detached HEAD".into());
        // Main open in a sibling worktree: git refuses to open it twice, and moving
        // the ref under that one would leave its index behind.
        let listing = self.git(&self.repo, &["worktree", "list", "--porcelain"])?;
        let open_at = if listing.code == 0 {
            worktree_on(&listing.stdout, &self.main)
        } else {
            None
        };
        if let Some(cwd) = open_at {
            return self.merge_in_open_checkout(&cwd, &shown, false);
        }
        // Somebody works on another branch in the shared checkout: main advances in a
        // throwaway worktree and nobody's branch moves. On main, but not live.
        let cwd = self.scratch(&[])?;
        let main = self.main.clone();
        let failed = format!("impossibile creare il worktree di land su '{main}'"); // allow-italian: shown on the card
                                                                                    // `worktree add <path> main` would CREATE a missing local main from origin's: detach instead.
        let base = self.base.clone();
        let at = if self.has_local_main {
            vec![cwd.as_str(), main.as_str()]
        } else {
            vec!["--detach", cwd.as_str(), base.as_str()]
        };
        self.in_scratch(&cwd, &at, &failed, |land| {
            if let Some(stopped) = land.sync_base(&cwd)? {
                return Ok(stopped);
            }
            if let Some(stopped) = land.foreign_commits(&cwd, false)? {
                return Ok(stopped);
            }
            if let Some(stopped) = land.last_look(&cwd)? {
                return Ok(stopped);
            }
            match land.merge_branch(&cwd)? {
                Handed::Merged { via_pr } => land.finished(&cwd, false, &shown, via_pr),
                Handed::Refused(result) => Ok(result),
            }
        })
    }

    /// Merges where main is already open. Work the merge would touch is
    /// photographed first and the merge is built elsewhere.
    fn merge_in_open_checkout(
        &mut self,
        cwd: &str,
        checkout_branch: &str,
        live: bool,
    ) -> Answer<AutoMergeResult> {
        let staged = listed(&self.git(cwd, &["diff", "--cached", "--name-only"])?);
        let mut carry = !staged.is_empty();
        if !carry {
            if let Some(stopped) = self.sync_base(cwd)? {
                return Ok(stopped);
            }
            let modified = listed(&self.git(cwd, &["diff", "--name-only"])?);
            let untracked =
                listed(&self.git(cwd, &["ls-files", "--others", "--exclude-standard"])?);
            if !modified.is_empty() || !untracked.is_empty() {
                let incoming = self.git(
                    cwd,
                    &[
                        "diff",
                        "--name-only",
                        &format!("HEAD...{}", self.merge_ref()),
                    ],
                )?;
                let files = listed(&incoming);
                // Not knowing what the merge brings, every edit is in its way.
                carry = if incoming.code == 0 {
                    modified.iter().any(|f| files.contains(f))
                } else {
                    !modified.is_empty()
                };
                carry = carry || untracked.iter().any(|f| files.contains(f));
            }
        }
        if carry {
            return self.land_carrying(cwd, checkout_branch, live, staged.is_empty());
        }
        // `cwd` can hold somebody's edits, just allowed through: the probe runs elsewhere.
        if let Some(stopped) = self.foreign_commits(cwd, true)? {
            return Ok(stopped);
        }
        if let Some(stopped) = self.last_look(cwd)? {
            return Ok(stopped);
        }
        match self.merge_branch(cwd)? {
            Handed::Merged { via_pr } => self.finished(cwd, live, checkout_branch, via_pr),
            Handed::Refused(result) => Ok(result),
        }
    }

    /// Lands under uncommitted work: a photograph of it in a ref, the merge in a
    /// throwaway worktree, and the live folder only fast-forwards to it.
    fn land_carrying(
        &mut self,
        cwd: &str,
        checkout_branch: &str,
        live: bool,
        synced: bool,
    ) -> Answer<AutoMergeResult> {
        let dirty = |reason: String| {
            Ok(AutoMergeResult::skipped(
                LandSkipCode::DirtyCheckout,
                reason,
            ))
        };
        let main = self.main.clone();
        let Some(photo) = self
            .ports
            .steps
            .photograph_work(cwd, self.task_id)?
            .filter(|p| !p.is_empty())
        else {
            return dirty(format!("il checkout {cwd} è su '{main}' con lavoro non committato e non sono riuscito a metterlo al sicuro prima di toccarlo: fai commit o pulisci, poi riprova"));
            // allow-italian: shown on the card
        };
        let at = self.git(cwd, &["rev-parse", "HEAD"])?;
        let commit = trim(&at.stdout).to_owned();
        if at.code != 0 || commit.is_empty() {
            return dirty(format!("il checkout {cwd} è su '{main}' con lavoro non committato (salvato in {photo}) e git non ha saputo dire dov'è HEAD"));
            // allow-italian: shown on the card
        }
        let scratch = self.scratch(&["carry", cwd])?;
        let failed = "impossibile creare il worktree di land"; // allow-italian: shown on the card
        self.in_scratch(&scratch, &["--detach", &scratch, &commit], failed, |land| {
            if !synced {
                if let Some(stopped) = land.sync_base(&scratch)? {
                    return Ok(stopped);
                }
            }
            if let Some(stopped) = land.foreign_commits(&scratch, false)? {
                return Ok(stopped);
            }
            if let Some(stopped) = land.last_look(&scratch)? {
                return Ok(stopped);
            }
            // BEFORE any merge: a pull request merged on GitHub cannot be taken back.
            let ready = land.ports.steps.precheck_live_checkout(cwd, land.merge_ref())?;
            if !ready.ok {
                return Ok(refused_by_live_work(cwd, &ready, &photo));
            }
            let via_pr = match land.merge_branch(&scratch)? {
                Handed::Merged { via_pr } => via_pr,
                Handed::Refused(result) => return Ok(result),
            };
            // Here, not in the live folder: an amend there would fold its staged files in.
            if !via_pr {
                let _ = land.ports.messages.neutralize_refused(&scratch, &format!("merge task {}", land.task_id));
            }
            let tip = land.git(&scratch, &["rev-parse", "HEAD"])?;
            let commit = trim(&tip.stdout);
            if tip.code != 0 || commit.is_empty() {
                return dirty(format!("git non ha saputo dire il commit del merge; il lavoro non committato di {cwd} è salvato in {photo}")); // allow-italian: shown on the card
            }
            let moved = land.ports.steps.advance_live_checkout(cwd, commit)?;
            if !moved.ok {
                return Ok(refused_by_live_work(cwd, &moved, &photo));
            }
            if !moved.kept.is_empty() {
                land.ports.log(&format!("[automerge] {}: {} rewritten in {cwd} during the land; their earlier live edits are in {photo}", land.task_id, moved.kept.join(", ")));
            }
            land.finished(cwd, live, checkout_branch, true)
        })
    }

    /// Origin's main into the landing checkout, before the branch. A conflict here
    /// is the local main's problem: the card must not pay for it.
    fn sync_base(&self, cwd: &str) -> Answer<Stop> {
        if self.base == self.main {
            return Ok(None);
        }
        let merge = self.git(cwd, &["merge", "--no-edit", &self.base])?;
        if merge.code == 0 {
            return Ok(None);
        }
        let _ = self.git(cwd, &["merge", "--abort"]);
        stop(
            LandSkipCode::BaseDiverged,
            format!(
                "'{}' non si fonde con '{}' locale: {}. Riconcilia a mano, poi riprova il land",
                self.base,
                self.main,
                said(&merge, 200, "merge fallito")
            ), // allow-italian: shown on the card
        )
    }

    fn foreign_commits(&mut self, cwd: &str, isolated: bool) -> Answer<Stop> {
        let Some(mixed) = &self.mixed else {
            return Ok(None);
        };
        let probe = Probe {
            ports: self.ports,
            repo: &self.repo,
            task_id: self.task_id,
            main: &self.main_ref,
            branch: &self.branch,
        };
        let missing = if isolated {
            probe.not_on_main_isolated(cwd, mixed)?
        } else {
            probe.not_on_main(cwd, mixed)?
        };
        let refused = probe.refusal(cwd, mixed, missing)?;
        if refused.is_some() && self.lands_by_pull_request()? {
            return Ok(None);
        }
        Ok(refused)
    }

    /// The automatic land's last word, a moment before the merge.
    fn last_look(&self, cwd: &str) -> Answer<Stop> {
        let Some(pinned) = self.pinned.as_deref().filter(|_| self.delivery.no_realign) else {
            return Ok(None);
        };
        let look = LastLook {
            cwd,
            branch: &self.branch,
            pinned,
            before_merge: self.delivery.before_merge.as_ref(),
        };
        Ok(self
            .ports
            .steps
            .last_look(look)?
            .map(|s| AutoMergeResult::skipped(s.code, s.reason)))
    }

    /// GitHub merges the branch's pull request when it can; a local merge otherwise,
    /// but never in place of a red, a queue or a conflict GitHub has spoken about.
    fn merge_branch(&mut self, cwd: &str) -> Answer<Handed> {
        let tip = match &self.pinned {
            Some(pinned) => Some(pinned.clone()),
            None => self.ports.word(
                cwd,
                &[
                    "rev-parse",
                    "--verify",
                    &format!("{}^{{commit}}", self.branch),
                ],
            )?,
        };
        // No local main: the repo merges by its own procedure, which may check
        // more than GitHub does, so the board merges nothing, here or on GitHub.
        if !self.has_local_main {
            const SCRIPT: &str = "scripts/unisci-se-verde.sh";
            let has_script = self
                .git(cwd, &["cat-file", "-e", &format!("{}:{SCRIPT}", self.base)])?
                .code
                == 0;
            let named = if has_script {
                format!(" ({SCRIPT})")
            } else {
                String::new()
            };
            let reason = format!("il checkout non ha '{}' in locale e '{}' porta commit che non sono su '{}': la board non unisce. Unisci la sua pull request con la procedura del repo{named}, poi premi di nuovo «Landa su main»", self.main, self.branch, self.base); // allow-italian: shown on the card
            return Ok(Handed::Refused(AutoMergeResult::skipped(
                LandSkipCode::PullRequestWaitingCi,
                reason,
            )));
        }
        if let Some(tip) = tip {
            // GitHub writes that merge commit, so the pre-push hook is asked about its message first.
            let refused = self
                .ports
                .messages
                .refused(cwd, &tip, &self.merge_message)
                .unwrap_or(true);
            let neutral = format!("merge task {}", self.task_id);
            let message = if refused {
                &neutral
            } else {
                &self.merge_message
            };
            let answer = self.ports.steps.land_via_pull_request(LandViaPrRequest {
                cwd,
                branch: &self.branch,
                merge_message: message,
                expected_head: &tip,
            })?;
            if let Some(handed) = self.github_said(cwd, &tip, answer)? {
                return Ok(handed);
            }
        }
        if self.pr_only {
            let realigned = self
                .realigned
                .as_deref()
                .map(|why| format!(" ({why})"))
                .unwrap_or_default();
            let reason = format!("'{}' porta commit che non risultano solo di questa card, quindi atterra solo dalla sua pull request, e GitHub adesso non l'ha presa{realigned}. Riprova il land", self.branch); // allow-italian: shown on the card
            return Ok(Handed::Refused(AutoMergeResult::skipped(
                LandSkipCode::PullRequestLandFailed,
                reason,
            )));
        }
        let merge = self.git(
            cwd,
            &[
                "merge",
                "--no-ff",
                "-m",
                &self.merge_message,
                self.merge_ref(),
            ],
        )?;
        if merge.code == 0 {
            return Ok(Handed::Merged { via_pr: false });
        }
        // Read before the abort, which clears the unmerged entries.
        let unmerged = self
            .git(cwd, &["diff", "--diff-filter=U", "--name-only"])
            .ok()
            .filter(|out| out.code == 0);
        let files: Vec<String> = unmerged
            .map(|out| {
                out.stdout
                    .lines()
                    .filter_map(|f| filled(Some(f)))
                    .map(str::to_owned)
                    .collect()
            })
            .unwrap_or_default();
        let _ = self.git(cwd, &["merge", "--abort"]);
        if !files.is_empty() {
            return Ok(Handed::Refused(AutoMergeResult::Conflict {
                branch: self.branch.clone(),
                conflict_files: None,
                merge_conflict_files: Some(files),
                realign_conflict: None,
            }));
        }
        let why = said(&merge, 300, &format!("git merge exited {}", merge.code));
        self.ports.log(&format!(
            "[automerge] local merge failed with no unmerged file for {}: {why}",
            self.task_id
        ));
        Ok(Handed::Refused(AutoMergeResult::skipped(
            LandSkipCode::MergeFailed,
            format!(
                "the merge into '{}' failed with no conflicting file, nothing was landed: {why}",
                self.main
            ),
        )))
    }

    /// `None` = nothing GitHub can merge as it is: the local merge goes on.
    fn github_said(&mut self, cwd: &str, tip: &str, answer: LandViaPr) -> Answer<Option<Handed>> {
        let refused = |code, reason: String, note: Option<String>| {
            // An empty reason says nothing: Bun reads it as a conflict.
            let result = if reason.is_empty() {
                AutoMergeResult::conflict(&self.branch)
            } else {
                AutoMergeResult::Skipped(Skipped {
                    reason,
                    code: Some(code),
                    note: note.filter(|n| !n.is_empty()),
                })
            };
            Ok(Some(Handed::Refused(result)))
        };
        let (waiting, failed) = (
            LandSkipCode::PullRequestWaitingCi,
            LandSkipCode::PullRequestLandFailed,
        );
        match answer {
            LandViaPr::Merged { base_moved } => {
                if let Some(moved) = base_moved {
                    self.realigned = Some(format!("merged on a new base: main moved from {} to {} while GitHub waited, so the merged tree is not the tested one and main will rerun the CI", head(&moved.expected, 9), head(&moved.actual, 9)));
                }
                Ok(Some(Handed::Merged { via_pr: true }))
            }
            // Auto-merge stays on: a later land finds it merged, and the queue is not held.
            LandViaPr::WaitingCi { pr } => refused(waiting, format!("in attesa della CI della PR #{pr}: il land si riprende al verdetto e arma l'unione solo col verde"), None), // allow-italian: shown on the card
            // Never a local merge in its place: it would put a red tree on main.
            LandViaPr::CiNotGreen { pr } => refused(failed, format!("la CI della PR #{pr} non è verde (rossa, annullata o senza check): niente merge, né su GitHub né in locale"), None), // allow-italian: shown on the card
            LandViaPr::Queued { pr, requeued } => {
                let note = requeued.map(|r| self.ports.steps.requeue_note(pr, &r)).transpose()?;
                refused(waiting, format!("PR #{pr} in merge queue: la card atterra quando GitHub la unisce"), note) // allow-italian: shown on the card
            }
            // Not knowing whether main has a queue is never "no queue".
            LandViaPr::QueueUnknown { reason } => {
                self.ports.log(&format!("[automerge] land-via-pull-request queue-unknown for {}: {reason}", self.task_id));
                refused(waiting, reason, None)
            }
            LandViaPr::Failed { reason, no_local_merge, own_red, conflict } => {
                self.ports.log(&format!("[automerge] land-via-pull-request failed for {}: {reason}", self.task_id));
                if conflict {
                    let files = self.conflicts_with_main(cwd, tip)?;
                    return Ok(Some(Handed::Refused(AutoMergeResult::Conflict { branch: self.branch.clone(), conflict_files: Some(files), merge_conflict_files: None, realign_conflict: None })));
                }
                // Behind a merge queue a local merge could never reach origin.
                if no_local_merge {
                    return refused(if own_red { LandSkipCode::MergeGroupRed } else { failed }, reason, None);
                }
                let lower = reason.to_ascii_lowercase();
                if lower.contains("conflict") || lower.contains("not mergeable") {
                    return refused(failed, reason, None);
                }
                self.realigned = Some(format!("GitHub did not take the pull request ({}), so the land merged locally and main will rerun the CI", head(&reason, 200)));
                Ok(None)
            }
            LandViaPr::NoPr | LandViaPr::HeadDiffers | LandViaPr::MainAhead | LandViaPr::BaseDiffers => Ok(None),
        }
    }

    /// The files that conflict when `tip` merges into main, read without touching
    /// a tree. Empty when git cannot tell.
    fn conflicts_with_main(&self, cwd: &str, tip: &str) -> Answer<Vec<String>> {
        let _ = self.git(cwd, &["fetch", "origin", &self.main]);
        for base in [&format!("origin/{}", self.main), &self.main] {
            match self.git(
                cwd,
                &[
                    "merge-tree",
                    "--write-tree",
                    "--name-only",
                    "--no-messages",
                    base,
                    tip,
                ],
            ) {
                // After the tree, the names, up to an empty line.
                Ok(out) if out.code == 1 => {
                    return Ok(out
                        .stdout
                        .split('\n')
                        .take_while(|l| !l.is_empty())
                        .skip(1)
                        .filter_map(|l| filled(Some(l)))
                        .map(str::to_owned)
                        .collect())
                }
                _ => continue,
            }
        }
        Ok(Vec::new())
    }

    /// What this land put on main. `via_pr`: the message was settled before.
    fn finished(
        &self,
        cwd: &str,
        live: bool,
        checkout_branch: &str,
        via_pr: bool,
    ) -> Answer<AutoMergeResult> {
        if !via_pr {
            let _ = self
                .ports
                .messages
                .neutralize_refused(cwd, &format!("merge task {}", self.task_id));
        }
        let commit = self
            .ports
            .word(cwd, &["rev-parse", "--short", "HEAD"])?
            .unwrap_or_default();
        let diff = self.git(cwd, &["diff", "--name-only", "HEAD^1", "HEAD"])?;
        let touched =
            |test: &dyn Fn(&str) -> bool| diff.code == 0 && diff.stdout.split('\n').any(test);
        Ok(AutoMergeResult::Merged(Merged {
            commit,
            branch: self.branch.clone(),
            repo_path: self.repo.clone(),
            touched_client: touched(&|f| f.starts_with("client/")),
            touched_server: touched(&|f| f.starts_with("server/") || f == "server.ts"),
            touched_native: touched(&|f| f.starts_with("desktop-tauri/")),
            landed_not_live: !live,
            checkout_branch: checkout_branch.to_owned(),
            delivery_drift: self.drift(),
            realigned: self.realigned.clone(),
        }))
    }
}

/// The live checkout cannot take the card now: not the branch's conflict, and the
/// work is safe in `photo`.
fn refused_by_live_work(cwd: &str, refusal: &Advance, photo: &str) -> AutoMergeResult {
    let files = refusal
        .files
        .iter()
        .take(5)
        .map(String::as_str)
        .collect::<Vec<_>>()
        .join(", ");
    let code = refusal.code.unwrap_or(LandSkipCode::DirtyCheckout);
    let reason = match code {
        LandSkipCode::UntrackedCollision => format!("il checkout {cwd} ha un file non tracciato ({files}) dove la card ne aggiunge uno: spostalo o toglilo, poi riprova (il lavoro non committato è salvato in {photo})"), // allow-italian: shown on the card
        LandSkipCode::DirtyOverlap => {
            let detail = if refusal.detail.is_empty() { String::new() } else { format!(" ({})", refusal.detail) };
            format!("il checkout {cwd} ha modifiche non committate ({files}) a file che il land cambia e che non si fondono con la card. Il lavoro è salvato in {photo}; non è un conflitto del ramo: fai commit di quei file, o lasciali, poi riprova{detail}") // allow-italian: shown on the card
        }
        _ => {
            let files = if files.is_empty() { files } else { format!(" ({files})") };
            let detail = if refusal.detail.is_empty() { "git ha rifiutato" } else { &refusal.detail }; // allow-italian: shown on the card
            format!("il checkout {cwd} non si è lasciato portare avanti col lavoro non committato{files}: {detail} (lavoro salvato in {photo})") // allow-italian: shown on the card
        }
    };
    AutoMergeResult::skipped(code, reason)
}
