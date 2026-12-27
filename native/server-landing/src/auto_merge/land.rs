//! One land, from the branch to the moment before the merge: every question
//! whose wrong answer would publish something nobody approved.

use super::foreign::Mixed;
use super::on_main;
use super::origin;
use super::realign::Realignment;
use super::service::MergePorts;
use super::text::{count, filled, head, one_line, trim};
use super::types::*;
use super::words;
use crate::api::CommitStatus;
use crate::ports::{Answer, DeclaredDelivery};

/// The gates answer `Some` to stop the land.
pub(super) type Stop = Option<AutoMergeResult>;

pub(super) fn stop(code: LandSkipCode, reason: impl Into<String>) -> Answer<Stop> {
    Ok(Some(AutoMergeResult::skipped(code, reason)))
}

/// The ref "is it on main?" is asked of: the local integration branch, or
/// `origin/<branch>` in a checkout that has no local one (a repo that only
/// merges through pull requests). Only a definite "no such ref" switches.
pub(super) fn comparable_main(ports: &MergePorts, repo: &str, branch: &str) -> Answer<String> {
    let local = ports.git(
        repo,
        &[
            "show-ref",
            "--verify",
            "--quiet",
            &format!("refs/heads/{branch}"),
        ],
    )?;
    Ok(if local.code == 1 {
        format!("origin/{branch}")
    } else {
        branch.to_owned()
    })
}

pub(super) struct Landing<'a> {
    pub ports: &'a MergePorts,
    pub task_id: &'a str,
    pub title: &'a str,
    pub delivery: &'a DeliverySnapshot,
    declared: Option<DeclaredDelivery>,
    pub repo: String,
    /// Where the result lands.
    pub main: String,
    /// What the branch is compared with: `origin/<main>` when there is one.
    pub base: String,
    /// What "already on main" is asked of: `main`, or `base` when this
    /// checkout has no local one.
    pub main_ref: String,
    pub has_local_main: bool,
    /// The branch the shared checkout is on; `None` = a detached HEAD.
    pub checkout_branch: Option<String>,
    /// The branch really published, once `resolve_branch` has chosen it.
    pub branch: String,
    drift: Option<String>,
    pub realigned: Option<String>,
    /// The commit the checks measured (automatic land only). The merge takes this,
    /// never the branch name, which would be read again.
    pub pinned: Option<String>,
    pub merge_message: String,
    /// GitHub's queue is asked once per land.
    queue_answer: Option<Stop>,
    pub mixed: Option<Mixed>,
    /// The branch's tip before a realign made here moved it.
    tip_before_realign: Option<String>,
    /// Set when the land may only go through the card's pull request: no local merge
    /// in its place.
    pub(super) pr_only: bool,
}

impl<'a> Landing<'a> {
    pub fn new(
        ports: &'a MergePorts,
        task_id: &'a str,
        title: &'a str,
        delivery: &'a DeliverySnapshot,
        declared: Option<DeclaredDelivery>,
        target: TaskMergeTarget,
    ) -> Self {
        Self {
            ports,
            task_id,
            title,
            delivery,
            declared,
            repo: target.repo_path,
            base: target.default_branch.clone(),
            main_ref: target.default_branch.clone(),
            has_local_main: true,
            main: target.default_branch,
            checkout_branch: None,
            branch: target.branch,
            drift: None,
            realigned: None,
            pinned: None,
            merge_message: head(&one_line(&format!("merge task {task_id}: {title}")), 200),
            queue_answer: None,
            mixed: None,
            tip_before_realign: None,
            pr_only: false,
        }
    }

    fn delivered(&self) -> Option<&'a str> {
        filled(self.delivery.commit.as_deref())
    }

    /// Runs inside the repository's queue.
    pub fn run(&mut self) -> Answer<AutoMergeResult> {
        if let Some(stopped) = self.before_the_merge()? {
            return Ok(stopped);
        }
        self.merge()
    }

    fn before_the_merge(&mut self) -> Answer<Stop> {
        let ports = self.ports;
        let fresh = ports.checkouts.landing_base(&self.repo, &self.main)?;
        self.base = fresh.reference;
        // Against a stale trunk every commit main gained would look like the branch's own.
        if fresh.stale {
            let why = fresh.fetch_error.as_deref().unwrap_or("undefined");
            return stop(
                LandSkipCode::BaseUnrefreshed,
                format!("base non aggiornata: il fetch di '{}' non è riuscito ({why}), e contro una copia vecchia i commit di '{}' non ancora visti sembrerebbero di '{}'. Non giudico il ramo: riprovo al prossimo giro", self.base, self.main, self.branch), // allow-italian: shown on the card
            );
        }
        self.has_local_main = comparable_main(ports, &self.repo, &self.main)? == self.main;
        if !self.has_local_main {
            // `base` is still the bare name when origin has no such branch either.
            if self.base == self.main {
                return stop(
                    LandSkipCode::MainMissing,
                    format!("il ramo principale '{}' non esiste né in locale né su origin: non ho niente con cui confrontare '{}'", self.main, self.branch), // allow-italian: shown on the card
                );
            }
            self.main_ref = self.base.clone();
        }
        self.checkout_branch =
            ports.word(&self.repo, &["symbolic-ref", "--short", "-q", "HEAD"])?;
        if let Some(stopped) = self.arrived()? {
            return Ok(Some(stopped));
        }
        self.resolve_branch()?;
        if let Some(stopped) = self.pin()? {
            return Ok(Some(stopped));
        }
        let ahead = self.ahead()?;
        if ahead.code != 0 {
            return self.branch_is_gone().map(Some);
        }
        if trim(&ahead.stdout) == "0" {
            return self.nothing_to_land().map(Some);
        }
        // Squash-merged on GitHub: its commits are not on main, its content is.
        if ports
            .commits
            .content_is_on_main(&self.repo, &self.branch, &self.main_ref)?
        {
            eprintln!(
                "[task-automerge] {}: content already on {} (squash-merged), nothing to land",
                self.branch, self.main_ref
            );
            return self.nothing_to_land().map(Some);
        }
        if ports
            .commits
            .content_was_on_main(&self.repo, &self.branch, &self.base)?
        {
            eprintln!("[task-automerge] {}: content already in {} history (squash-merged), nothing to land", self.branch, self.base);
            return Ok(Some(AutoMergeResult::Nothing {
                branch: self.branch.clone(),
                delivery_drift: self.drift.clone(),
                on_main: None,
            }));
        }
        // In GitHub's queue the merge group decides: no realign, no local gate, no push.
        if let Some(held) = self.queue_hold()? {
            return Ok(Some(held));
        }
        if let Some(stopped) = self.refuse_behind()? {
            return Ok(Some(stopped));
        }
        let mut total = count(&ahead.stdout);
        // With no local main the pull request is merged outside the board, on the
        // head GitHub has: a realign commit made here would never reach it.
        self.tip_before_realign = ports.word(
            &self.repo,
            &[
                "rev-parse",
                "--verify",
                "--quiet",
                &format!("{}^{{commit}}", self.branch),
            ],
        )?;
        if self.has_local_main {
            if let Some(stopped) = self.realign()? {
                return Ok(Some(stopped));
            }
        }
        if self.realigned.is_some() {
            // The branch moved: everything below counts the commits it has now.
            let ahead = self.ahead()?;
            if ahead.code != 0 {
                return stop(
                    LandSkipCode::BranchMissing,
                    format!(
                        "branch '{}' non più confrontabile con '{}' dopo il riallineamento",
                        self.branch, self.main_ref
                    ), // allow-italian: shown on the card
                );
            }
            total = count(&ahead.stdout);
        }
        // Two migrations with one number: the second would never be applied, in silence.
        if let Some(reason) =
            ports
                .commits
                .migration_collision(&self.repo, &self.branch, &self.main_ref)?
        {
            return Ok(Some(AutoMergeResult::Skipped(Skipped {
                reason,
                code: None,
                note: None,
            })));
        }
        self.only_its_own(total)
    }

    /// "To land" = neither on origin nor on the local main.
    fn ahead(&self) -> Answer<crate::ports::Output> {
        self.ports.git(
            &self.repo,
            &[
                "rev-list",
                "--count",
                &format!("{}..{}", self.base, self.branch),
                &format!("^{}", self.main_ref),
            ],
        )
    }

    /// Is the delivery here, and the branch no older than on origin.
    fn arrived(&self) -> Answer<Stop> {
        let mut stale = origin::fetch_branch(self.ports, &self.repo, &self.branch)?;
        if stale.is_none() {
            if let Some(delivered) =
                filled(self.delivery.branch.as_deref()).filter(|b| *b != self.branch)
            {
                stale = origin::fetch_branch(self.ports, &self.repo, delivered)?;
            }
        }
        if let Some(reason) = stale {
            return stop(LandSkipCode::BranchStale, reason);
        }
        // A commit this checkout never saw: the branch here is the round BEFORE it.
        if let Some(sha) = self.delivered() {
            if !self.ports.holds(
                &self.repo,
                &["cat-file", "-e", &format!("{sha}^{{commit}}")],
            )? {
                return stop(
                    LandSkipCode::DeliveryAbsent,
                    format!("il commit consegnato `{}` non è in questo checkout: la consegna non è arrivata, e `{}` è il lavoro di un giro precedente", head(sha, 8), self.branch), // allow-italian: shown on the card
                );
            }
        }
        Ok(None)
    }

    /// The DELIVERED branch when it exists, not the one of the live worktree: a
    /// card can have had many. Every difference from what was approved is said.
    fn resolve_branch(&mut self) -> Answer<()> {
        let mut notes: Vec<String> = Vec::new();
        if let Some(delivered) =
            filled(self.delivery.branch.as_deref()).filter(|b| *b != self.branch)
        {
            let found = self.ports.git(
                &self.repo,
                &[
                    "rev-parse",
                    "--verify",
                    "--quiet",
                    &format!("{delivered}^{{commit}}"),
                ],
            )?;
            if found.code == 0 && !trim(&found.stdout).is_empty() {
                notes.push(format!("pubblico il ramo CONSEGNATO `{delivered}`, non `{}` a cui punta il worktree vivo della card: la card ha avuto più rami e quello approvato è il primo", self.branch)); // allow-italian: board comment
                self.branch = delivered.to_owned();
            } else {
                notes.push(format!("il ramo consegnato `{delivered}` non esiste più (potato o rinominato): pubblico `{}`, il ramo del worktree vivo. Se la consegna aveva commit solo lì, NON sono su main", self.branch));
                // allow-italian: board comment
            }
        }
        if let Some(sha) = self.delivered() {
            if self.ports.holds(
                &self.repo,
                &["merge-base", "--is-ancestor", sha, &self.branch],
            )? {
                // Main's own commits, brought in by a realign, were not added by anybody.
                let range = format!("{sha}..{}", self.branch);
                let mut after = self.ports.git(
                    &self.repo,
                    &["rev-list", "--count", "--no-merges", &range, "^origin/main"],
                )?;
                if after.code != 0 {
                    after = self
                        .ports
                        .git(&self.repo, &["rev-list", "--count", "--no-merges", &range])?;
                }
                if let Some(n) = count(&after.stdout).filter(|n| after.code == 0 && *n > 0) {
                    notes.push(words::added_after_delivery(n));
                }
            } else {
                notes.push(words::DELIVERY_NOT_ON_BRANCH.to_owned());
            }
        }
        self.drift = (!notes.is_empty()).then(|| notes.join("; "));
        Ok(())
    }

    /// The automatic land publishes EXACTLY the commit the bar measured, or nothing.
    fn pin(&mut self) -> Answer<Stop> {
        if !self.delivery.no_realign {
            return Ok(None);
        }
        let commit_of = |name: &str| {
            self.ports.git(
                &self.repo,
                &[
                    "rev-parse",
                    "--verify",
                    "--quiet",
                    &format!("{name}^{{commit}}"),
                ],
            )
        };
        let wanted = self.delivered();
        let tip = commit_of(&self.branch)?;
        let measured = wanted.map(commit_of).transpose()?;
        let not_as_measured = |why: &str| {
            stop(
                LandSkipCode::NotAsMeasured,
                format!("{why}: l'atterraggio automatico pubblica solo il commit che la barra ha misurato. Guardalo e premi «Landa su main»"), // allow-italian: shown on the card
            )
        };
        if filled(self.delivery.branch.as_deref()) != Some(self.branch.as_str()) {
            return not_as_measured(
                "il ramo consegnato non esiste più o non è quello che atterrerebbe",
            ); // allow-italian: shown on the card
        }
        match measured {
            Some(measured)
                if measured.code == 0
                    && tip.code == 0
                    && trim(&tip.stdout) == trim(&measured.stdout) =>
            {
                self.pinned = filled(Some(&measured.stdout)).map(str::to_owned);
                Ok(None)
            }
            _ => {
                let wanted = wanted.map_or_else(|| "sconosciuto".to_owned(), |w| head(w, 8)); // allow-italian: shown on the card
                not_as_measured(&format!(
                    "la punta di '{}' non è più il commit consegnato ({wanted})",
                    self.branch
                )) // allow-italian: shown on the card
            }
        }
    }

    /// Every "nothing to land" closes the card: refused while the delivered commit is not on main.
    fn nothing_to_land(&self) -> Answer<AutoMergeResult> {
        let mut on_main = None;
        if let Some(sha) = self.delivered() {
            if let Some(reason) = on_main::missing(
                self.ports,
                &self.repo,
                sha,
                &self.main_ref,
                Some(&self.branch),
            )? {
                on_main = self.ports.steps.content_proof(
                    &self.repo,
                    sha,
                    &self.main_ref,
                    self.task_id,
                )?;
                if on_main.is_none() {
                    return Ok(AutoMergeResult::skipped(LandSkipCode::NotOnMain, reason));
                }
            }
        }
        Ok(AutoMergeResult::Nothing {
            branch: self.branch.clone(),
            delivery_drift: self.drift.clone(),
            on_main,
        })
    }

    /// A branch is pruned after a good land, so a missing one is not a loss by
    /// itself: the delivered commit, the land's own merge and the card's title are
    /// looked for on main before saying so.
    fn branch_is_gone(&self) -> Answer<AutoMergeResult> {
        let commits = self.ports.commits.as_ref();
        if let Some(sha) = self.delivered() {
            if commits.commit_is_in(&self.repo, sha, &self.main_ref)? == Some(true) {
                return self.nothing_to_land();
            }
            // Only a commit whose files git can list may be called "already there".
            let touched = self.ports.git(
                &self.repo,
                &["diff", "--name-only", &format!("{sha}^"), sha],
            )?;
            if touched.code == 0
                && !trim(&touched.stdout).is_empty()
                && commits.commit_status(&self.repo, sha, &self.main_ref)? == CommitStatus::Merged
            {
                return self.nothing_to_land();
            }
        }
        if commits.landed_merge_exists(&self.repo, self.task_id, &self.main_ref)? {
            return self.nothing_to_land();
        }
        // To the letter (`-F`), and never an empty title, which every commit matches.
        if let Some(title) = filled(Some(self.title)) {
            let named = self.ports.git(
                &self.repo,
                &[
                    "log",
                    &self.main_ref,
                    "-n",
                    "1",
                    "-F",
                    &format!("--grep={title}"),
                    "--format=%H",
                ],
            )?;
            if named.code == 0 && !trim(&named.stdout).is_empty() {
                return self.nothing_to_land();
            }
        }
        Ok(AutoMergeResult::skipped(
            LandSkipCode::BranchMissing,
            format!(
                "branch '{}' non trovato o non confrontabile con '{}'",
                self.branch, self.main_ref
            ),
        )) // allow-italian: shown on the card
    }

    fn queue_hold(&mut self) -> Answer<Stop> {
        if let Some(answer) = &self.queue_answer {
            return Ok(answer.clone());
        }
        let answer =
            self.ports
                .held_by_merge_queue(&self.repo, &self.branch, Some(self.task_id))?;
        self.queue_answer = Some(answer.clone());
        Ok(answer)
    }

    /// The automatic land never realigns. Both tips count: the merge lands on the
    /// LOCAL main, which can hold commits origin has not seen.
    fn refuse_behind(&self) -> Answer<Stop> {
        if !self.delivery.no_realign {
            return Ok(None);
        }
        let mut tips = vec![self.base.as_str()];
        if self.main_ref != self.base {
            tips.push(&self.main_ref);
        }
        for tip in tips {
            if !self.ports.holds(
                &self.repo,
                &["merge-base", "--is-ancestor", tip, &self.branch],
            )? {
                return stop(
                    LandSkipCode::RealignNeeded,
                    format!("il ramo '{}' è indietro su '{tip}' e l'atterraggio automatico non lo riallinea: i check hanno misurato il commit consegnato, non una fusione con main. Guardalo e premi «Landa su main»", self.branch), // allow-italian: shown on the card
                );
            }
        }
        Ok(None)
    }

    fn realign(&mut self) -> Answer<Stop> {
        let (ports, repo, base, branch) = (
            self.ports,
            self.repo.clone(),
            self.base.clone(),
            self.branch.clone(),
        );
        let realignment = Realignment {
            ports,
            repo: &repo,
            base: &base,
            branch: &branch,
            keep_merge_on_red: false,
        };
        let run = realignment.run(&mut || self.queue_hold())?;
        self.realigned = run.note;
        Ok(run.blocked)
    }

    /// Does the branch carry ONLY this card's work. An inherited commit is
    /// reachable from another branch too; "could not tell" never reads as "none".
    fn only_its_own(&mut self, total: Option<i64>) -> Answer<Stop> {
        let ports = self.ports;
        let mut own_refs = ports.card.own_branches(self.task_id).unwrap_or_default();
        own_refs.extend(
            self.declared
                .iter()
                .flat_map(|d| d.own_refs.iter().cloned()),
        );
        // Rounds of this card that never entered review are not written on it.
        let own_prefixes = [format!("claude/card-{}-", head(self.task_id, 8))];
        let mut others = ports.commits.other_local_branches(
            &self.repo,
            &self.branch,
            &self.base,
            &own_refs,
            &own_prefixes,
        )?;
        if others.is_none() && self.lands_by_pull_request()? {
            others = Some(Vec::new());
        }
        let Some(mut others) = others else {
            return stop(
                LandSkipCode::Unisolable,
                format!("non ho potuto elencare i branch di '{}', quindi non so quali commit di '{}' siano di questa card: non pubblico un ramo che potrebbe portare lavoro di un'altra sessione", self.repo, self.branch), // allow-italian: shown on the card
            );
        };
        if !others.is_empty() || (self.delivery.no_realign && !self.pr_only) {
            let mine =
                ports
                    .commits
                    .count_own_commits(&self.repo, &self.branch, &self.base, &others)?;
            let none_of_its_own = mine == Some(0) && total.is_some_and(|total| total > 0);
            if !others.is_empty()
                && (mine.is_none() || none_of_its_own)
                && self.lands_by_pull_request()?
            {
                // The whole range lands, so the attribution gate below reads all of it.
                others.clear();
                return self.attribution(&others);
            }
            if let Some(stopped) = self.shared_with(&others, mine, total)? {
                return Ok(Some(stopped));
            }
        }
        self.attribution(&others)
    }

    /// «Which commits are this card's?» is never asked back to the agent when its pull
    /// request is open and green on this very tip: the card is approved, so GitHub merges
    /// that head. From then on nothing is merged locally: only what the request's CI saw.
    pub(super) fn lands_by_pull_request(&mut self) -> Answer<bool> {
        if self.pr_only {
            return Ok(true);
        }
        let Some(tip) = self.tip_before_realign.clone().filter(|t| !t.is_empty()) else {
            return Ok(false);
        };
        let Some(head) =
            self.ports
                .steps
                .green_pull_request_head(&self.repo, &self.branch, &tip)?
        else {
            return Ok(false);
        };
        self.pr_only = true;
        // A realign commit made just now is not on the pull request: its head is what lands.
        self.pinned = Some(head);
        Ok(true)
    }

    fn shared_with(
        &mut self,
        others: &[String],
        mine: Option<i64>,
        total: Option<i64>,
    ) -> Answer<Stop> {
        let (branch, base) = (&self.branch, &self.base);
        if others.is_empty() {
            // The own count leaves out the commit of a pruning, the merge would carry it.
            if mine.is_some() && mine == total {
                return Ok(None);
            }
            let how_many = match (mine, total) {
                (None, _) => "conteggio non leggibile".to_owned(), // allow-italian: shown on the card
                (Some(mine), Some(total)) => format!("{} su {total}", total - mine), // allow-italian: shown on the card
                (Some(_), None) => "NaN su NaN".to_owned(), // allow-italian: shown on the card
            };
            return stop(
                LandSkipCode::NotAsMeasured,
                format!("'{branch}' porta commit che non risultano suoi ({how_many}, ad esempio un residuo di potatura): l'albero che atterrerebbe non è quello misurato. Guardalo e premi «Landa su main»"), // allow-italian: shown on the card
            );
        }
        let Some(mine) = mine else {
            return stop(
                LandSkipCode::Unisolable,
                format!("git non ha saputo dire quali dei commit di '{branch}' siano di questa card: non pubblico un ramo che non so leggere"), // allow-italian: shown on the card
            );
        };
        let Some(total) = total else { return Ok(None) };
        if total > 0 && mine == 0 {
            return stop(
                LandSkipCode::Unisolable,
                format!("il branch '{branch}' porta {total} commit che '{base}' non ha, ma togliendo quelli raggiungibili dagli altri {} branch locali non ne resta NESSUNO: non è «niente da portare» (quello sarebbe zero commit avanti), è «non so quali siano i suoi». Succede quando il ramo della card è raggiungibile anche da un altro ramo. Guarda con `git log --oneline {base}..{branch}`, poi cancella il ramo di troppo o cherry-picka a mano", others.len()), // allow-italian: shown on the card
            );
        }
        if total <= mine {
            return Ok(None);
        }
        let (branch, base) = (self.branch.clone(), self.base.clone());
        let _ = &base;
        if self.pr_only {
            return Ok(None);
        }
        if self.delivery.no_realign && !self.lands_by_pull_request()? {
            return stop(
                LandSkipCode::NotAsMeasured,
                format!("'{branch}' porta anche commit di altre card ({} su {total}): per atterrare solo i suoi andrebbero ricopiati, e il risultato non sarebbe l'albero misurato. Guardalo e premi «Landa su main»", total - mine), // allow-italian: shown on the card
            );
        }
        // Whether main lacks them is asked on a clean checkout, right before the merge.
        self.mixed = Some(Mixed {
            total,
            mine,
            others: others.to_vec(),
        });
        Ok(None)
    }

    /// No commit may credit an assistant or carry a foreign author.
    fn attribution(&mut self, others: &[String]) -> Answer<Stop> {
        let exclude: Vec<String> = others
            .iter()
            .map(|o| {
                if o.starts_with("refs/") {
                    o.clone()
                } else {
                    format!("refs/heads/{o}")
                }
            })
            .collect();
        let reading =
            self.ports
                .steps
                .attribution(&self.repo, &self.branch, &self.base, &exclude)?;
        if let Some(tip) = reading
            .new_tip
            .filter(|tip| self.pinned.is_some() && !tip.is_empty())
        {
            self.pinned = Some(tip);
        }
        let Some(violations) = reading.violations else {
            return stop(
                LandSkipCode::Unisolable,
                format!("git non ha saputo leggere gli autori e i messaggi dei commit di '{}': non pubblico un ramo che non so leggere", self.branch), // allow-italian: shown on the card
            );
        };
        if violations.is_empty() {
            return Ok(None);
        }
        let list = violations
            .iter()
            .take(5)
            .map(|v| format!("{}: {}", v.sha, v.why))
            .collect::<Vec<_>>()
            .join("; ");
        stop(
            LandSkipCode::Attribution,
            format!("{} commit di '{}' con attribuzione non voluta ({list}). Nessuna riscrittura automatica: ricrea quei commit sul ramo", violations.len(), self.branch), // allow-italian: shown on the card
        )
    }

    pub fn drift(&self) -> Option<String> {
        self.drift.clone()
    }
}
