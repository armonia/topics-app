//! The landing audit wired to git and the board: the periodic pass and the
//! verdict on ONE card count the same way, or they could contradict each other.
//! Only the pass announces on the card; after a land the thread already says it.

use std::cell::RefCell;
use std::collections::HashMap;
use std::rc::Rc;

use serde_json::json;

use super::landing_audit::{
    audit_landings, classify_landing_outcome, AuditSources, AuditSummary, AuditTask, OnMain,
};
use super::landing_verdict::{
    classify_branch_landing, classify_commit_landing, main_line_index, AgainstMain, LandingOutcome,
    MainLines,
};
use super::squash_landed::{squash_landed_on_main, SquashLanded};
use super::text::{filled, head};
use super::Git;
use crate::api::{CommitStatus, LandingState};
use crate::ports::history::{AuditBoard, LandText, ProjectPaths, RepoReads};
use crate::ports::Runner;

pub struct AuditWiring<'a> {
    pub runner: &'a dyn Runner,
    pub repos: &'a dyn RepoReads,
    pub text: &'a dyn LandText,
    pub board: &'a dyn AuditBoard,
    pub projects: &'a dyn ProjectPaths,
}

type Candidates<'a> = Box<dyn Fn() -> Result<Vec<AuditTask>, String> + 'a>;

struct Pass<'a> {
    wiring: &'a AuditWiring<'a>,
    list: Candidates<'a>,
    announce: bool,
    path_of: Box<dyn Fn(&str) -> Option<String> + 'a>,
    /// The line index costs a `git grep` of the whole tree: once per repo per pass.
    indexes: RefCell<HashMap<String, Rc<MainLines>>>,
    main_refs: RefCell<HashMap<String, String>>,
}

impl<'a> Pass<'a> {
    fn new(wiring: &'a AuditWiring<'a>, list: Candidates<'a>, announce: bool) -> Self {
        Self {
            wiring,
            list,
            announce,
            path_of: wiring.projects.candidates(),
            indexes: RefCell::default(),
            main_refs: RefCell::default(),
        }
    }

    /// "Landed" means on origin's main where there is one, not on this disk.
    fn main_ref(&self, repo: &str) -> String {
        if let Some(known) = self.main_refs.borrow().get(repo) {
            return known.clone();
        }
        let found = self.wiring.repos.published_main_ref(repo);
        self.main_refs
            .borrow_mut()
            .insert(repo.into(), found.clone());
        found
    }

    fn index(&self, repo: &str, main_ref: &str) -> Rc<MainLines> {
        if let Some(known) = self.indexes.borrow().get(repo) {
            return known.clone();
        }
        let built = Rc::new(main_line_index(
            Git::query(self.wiring.runner),
            repo,
            main_ref,
        ));
        self.indexes.borrow_mut().insert(repo.into(), built.clone());
        built
    }

    fn broadcast(&self, project_id: &str, frame: &serde_json::Value) {
        self.wiring
            .board
            .broadcast(json!({ "type": "task:updated", "projectId": project_id, "task": frame }));
    }
}

impl AuditSources for Pass<'_> {
    fn candidates(&self) -> Result<Vec<AuditTask>, String> {
        (self.list)()
    }

    fn repo_path(&self, project_id: &str) -> Option<String> {
        (self.path_of)(project_id)
    }

    fn commit_status(&self, repo: &str, commit: &str) -> Result<CommitStatus, String> {
        Ok(self
            .wiring
            .repos
            .commit_status(repo, commit, &self.main_ref(repo)))
    }

    fn debt_verdict(&self, task: &AuditTask, repo: &str) -> Option<LandingState> {
        let (repos, git) = (self.wiring.repos, Git::query(self.wiring.runner));
        let main_ref = self.main_ref(repo);
        let index = self.index(repo, &main_ref);
        let main = AgainstMain {
            main_ref: &main_ref,
            index: Some(&index),
        };
        // With the branch alive everything can be asked; once pruned, only the content.
        let branch =
            filled(task.delivery_branch.as_deref()).filter(|b| repos.branch_exists(repo, b));
        let commit = task.delivery_commit.as_deref().unwrap_or("");
        let verdict = match branch {
            Some(branch) => classify_branch_landing(git, repos, repo, branch, main),
            None => classify_commit_landing(git, repos, repo, commit, main),
        };
        let state = classify_landing_outcome(verdict.outcome);
        // A squash naming the card, or the same patch under another card's name, can
        // only RETIRE the accusation (or a "superseded" that is this very work).
        if state == LandingState::Unlanded || verdict.outcome == LandingOutcome::Superseded {
            let own = match branch {
                Some(branch) => repos
                    .own_commits(repo, branch, &main_ref)
                    .unwrap_or_default(),
                None if commit.is_empty() => vec![],
                None => vec![commit.to_owned()],
            };
            let input = SquashLanded {
                task_id: &task.id,
                branch: task.delivery_branch.as_deref(),
                own_commits: &own,
            };
            if squash_landed_on_main(git, self.wiring.text, repo, &input, &main_ref) {
                return Some(LandingState::Landed);
            }
        }
        Some(state)
    }

    fn landed_merge(&self, task: &AuditTask, repo: &str) -> Option<bool> {
        let repos = self.wiring.repos;
        let main_ref = self.main_ref(repo);
        let range = repos.landed_merge_range(repo, &task.id, &main_ref)?;
        let Some(sha) = range.split("..").nth(1).filter(|s| !s.is_empty()) else {
            return Some(true);
        };
        // A merge of an EARLIER round does not contain this delivery. Only a measured
        // "no" drops the proof: a pruned commit leaves the merge to decide.
        if let Some(commit) = filled(task.delivery_commit.as_deref()) {
            if repos.commit_is_ancestor(repo, commit, sha) == Some(false) {
                return None;
            }
        }
        // A merge that was reverted is not a land.
        Some(repos.change_undone_on(repo, &format!("{sha}^1"), sha, &main_ref) != Some(true))
    }

    fn local_only(&self, task: &AuditTask, repo: &str) -> bool {
        let Some(commit) = filled(task.delivery_commit.as_deref()) else {
            return false;
        };
        self.main_ref(repo) != "main"
            && self.wiring.repos.commit_status(repo, commit, "main") == CommitStatus::Merged
    }

    fn on_main(&self, repo: &str, commit: &str) -> OnMain {
        match self
            .wiring
            .repos
            .commit_is_ancestor(repo, commit, &self.main_ref(repo))
        {
            Some(true) => OnMain::Yes,
            Some(false) => OnMain::No,
            None => OnMain::Unknown,
        }
    }

    /// The frame leaves only when the state CHANGED: each one makes every client
    /// fetch the whole board again.
    fn record(&self, task_id: &str, state: LandingState, checked_at: &str) -> Result<(), String> {
        let board = self.wiring.board;
        let before = self.previous_state(task_id);
        board.record_landing_state(task_id, state, checked_at)?;
        if before != Some(state) {
            if let Some(card) = board.get(task_id) {
                self.broadcast(&card.project_id, &card.frame);
            }
        }
        Ok(())
    }

    fn previous_state(&self, task_id: &str) -> Option<LandingState> {
        self.wiring
            .board
            .get(task_id)
            .and_then(|card| card.landing_state)
    }

    fn newly_unlanded(&self, task: &AuditTask) {
        let board = self.wiring.board;
        // Not in review, where "not on main" is what the column means.
        if !self.announce
            || board
                .get(&task.id)
                .is_some_and(|card| card.status == "review")
        {
            return;
        }
        let branch = filled(task.delivery_branch.as_deref())
            .map(|b| format!(" ({b})"))
            .unwrap_or_default();
        // Bun prints `undefined` for a card with no commit.
        let commit = task
            .delivery_commit
            .as_deref()
            .map_or("undefined", |c| head(c, 8));
        let content =
            format!("Non è su main: `{commit}`{branch}. Landa il ramo prima che venga potato."); // allow-italian: comment on the card
        match board.add_service_comment(&task.id, &content) {
            Err(error) => board.warn(&format!("[landing-audit] comment failed {error}")),
            Ok(()) => {
                if let Some(card) = board.get(&task.id) {
                    self.broadcast(&task.project_id, &card.frame);
                }
            }
        }
    }

    fn now(&self) -> String {
        self.wiring.board.now()
    }

    fn log(&self, line: &str) {
        self.wiring.board.log(line);
    }
}

/// The periodic pass: backfill, then every candidate of `list`. `None`: the
/// candidates could not be read.
pub fn run_landing_audit(
    wiring: &AuditWiring<'_>,
    list: &dyn Fn() -> Result<Vec<AuditTask>, String>,
) -> Option<AuditSummary> {
    if let Err(error) = wiring.board.backfill() {
        wiring
            .board
            .warn(&format!("[landing-audit] backfill failed {error}"));
    }
    audit_landings(&Pass::new(wiring, Box::new(list), true))
        .map_err(|error| {
            wiring
                .board
                .warn(&format!("[landing-audit] sweep failed {error}"))
        })
        .ok()
}

/// The DEDUCED verdict on one card, asked by a land that did not see the outcome.
pub fn audit_one_landing(wiring: &AuditWiring<'_>, task_id: &str) {
    let Some(card) = wiring.board.get(task_id) else {
        return;
    };
    // Nothing delivered and nothing to withdraw.
    if filled(card.delivery_commit.as_deref()).is_none()
        && card.landing_state != Some(LandingState::Unlanded)
    {
        return;
    }
    let one = AuditTask {
        id: task_id.into(),
        project_id: card.project_id,
        delivery_branch: card.delivery_branch,
        delivery_commit: card.delivery_commit,
        status: card.status,
    };
    let list = Box::new(move || Ok(vec![one.clone()]));
    if let Err(error) = audit_landings(&Pass::new(wiring, list, false)) {
        wiring
            .board
            .warn(&format!("[landing-audit] verdetto singolo fallito {error}"));
        // allow-italian: the log line of Bun
    }
}

#[cfg(test)]
mod tests {
    use serde_json::Value;

    use super::super::fakes::{Repo, Repos, Text};
    use super::*;
    use crate::ports::history::AuditCard;
    use crate::testing::LocalRunner;

    struct Board {
        card: RefCell<AuditCard>,
        comments: RefCell<Vec<String>>,
        frames: RefCell<Vec<Value>>,
    }

    impl AuditBoard for Board {
        fn get(&self, id: &str) -> Option<AuditCard> {
            (id == "abcdef12-3").then(|| self.card.borrow().clone())
        }
        fn record_landing_state(
            &self,
            _: &str,
            state: LandingState,
            _: &str,
        ) -> Result<(), String> {
            self.card.borrow_mut().landing_state = Some(state);
            Ok(())
        }
        fn add_service_comment(&self, _: &str, content: &str) -> Result<(), String> {
            self.comments.borrow_mut().push(content.into());
            Ok(())
        }
        fn broadcast(&self, frame: Value) {
            self.frames.borrow_mut().push(frame);
        }
        fn backfill(&self) -> Result<(), String> {
            Err("not today".into())
        }
        fn now(&self) -> String {
            "2026-01-01T00:00:00.000Z".into()
        }
        fn log(&self, _: &str) {}
        fn warn(&self, _: &str) {}
    }

    struct Paths<'a>(&'a str);

    impl ProjectPaths for Paths<'_> {
        fn candidates(&self) -> Box<dyn Fn(&str) -> Option<String> + '_> {
            Box::new(|_| Some(self.0.to_owned()))
        }
    }

    /// The board after one pass over a card delivered on `topics/x`.
    fn pass(repo: &Repo, status: &str, before: Option<LandingState>) -> Board {
        // With the branch pruned, the commit is found by its subject: it outlives the branch.
        let mut tip = repo.git(&[
            "for-each-ref",
            "--format=%(objectname)",
            "refs/heads/topics/x",
        ]);
        if tip.is_empty() {
            tip = repo.git(&["log", "--all", "--format=%H", "--grep=^work$"]);
        }
        let card = AuditCard {
            project_id: "p".into(),
            status: status.into(),
            landing_state: before,
            delivery_branch: Some("topics/x".into()),
            delivery_commit: Some(tip),
            frame: json!({ "id": "abcdef12-3" }),
        };
        let board = Board {
            card: RefCell::new(card.clone()),
            comments: RefCell::default(),
            frames: RefCell::default(),
        };
        let wiring = AuditWiring {
            runner: &LocalRunner,
            repos: &Repos,
            text: &Text,
            board: &board,
            projects: &Paths(repo.path()),
        };
        let task = AuditTask {
            id: "abcdef12-3".into(),
            project_id: "p".into(),
            delivery_branch: card.delivery_branch,
            delivery_commit: card.delivery_commit,
            status: status.into(),
        };
        assert_eq!(
            run_landing_audit(&wiring, &|| Ok(vec![task.clone()])).map(|s| s.checked),
            Some(1)
        );
        board
    }

    fn state(board: &Board) -> Option<LandingState> {
        board.card.borrow().landing_state
    }

    fn delivered(name: &str) -> Repo {
        let repo = Repo::new(name);
        repo.git(&["switch", "-qc", "topics/x"]);
        let work: String = (0..5)
            .map(|i| {
                format!(
                    "export const work{i} = \"a long line that only this delivery writes, {i}\";\n"
                )
            })
            .collect();
        repo.commit("a.ts", &work, "work");
        repo.git(&["switch", "-q", "main"]);
        repo
    }

    #[test]
    fn work_outside_main_is_said_once_and_not_in_review() {
        let repo = delivered("pass-outside");
        let first = pass(&repo, "done", None);
        assert_eq!(
            (
                state(&first),
                first.comments.borrow().len(),
                first.frames.borrow().len()
            ),
            (Some(LandingState::Unlanded), 1, 2)
        );
        let again = pass(&repo, "done", Some(LandingState::Unlanded));
        assert_eq!(
            (again.comments.borrow().len(), again.frames.borrow().len()),
            (0, 0)
        );
        let review = pass(&repo, "review", None);
        assert_eq!(
            (review.comments.borrow().len(), review.frames.borrow().len()),
            (0, 1)
        );
    }

    #[test]
    fn a_squash_naming_the_card_retires_the_accusation() {
        let repo = delivered("pass-squash");
        repo.commit("other", "x", "adapted by hand (card abcdef12)");
        assert_eq!(
            state(&pass(&repo, "done", Some(LandingState::Unlanded))),
            Some(LandingState::Landed)
        );
    }

    #[test]
    fn a_land_that_never_left_this_disk_is_unpushed() {
        let repo = delivered("pass-unpushed");
        repo.git(&["update-ref", "refs/remotes/origin/main", "main"]);
        repo.git(&[
            "merge",
            "-q",
            "--no-ff",
            "-m",
            "merge task abcdef12-3: x",
            "topics/x",
        ]);
        // Bun's answer too: a live branch has no commit of its own beyond origin's
        // main once the local main holds it, so a done card reads landed.
        assert_eq!(
            state(&pass(&repo, "done", None)),
            Some(LandingState::Landed)
        );
        assert_eq!(
            state(&pass(&repo, "review", None)),
            Some(LandingState::Unpushed)
        );
        repo.git(&["branch", "-qD", "topics/x"]);
        assert_eq!(
            state(&pass(&repo, "done", None)),
            Some(LandingState::Unpushed)
        );
        repo.git(&["update-ref", "refs/remotes/origin/main", "main"]);
        assert_eq!(
            state(&pass(&repo, "review", None)),
            Some(LandingState::Landed)
        );
    }

    #[test]
    fn the_merge_of_an_earlier_round_does_not_land_the_new_delivery() {
        let repo = delivered("pass-round");
        repo.git(&[
            "merge",
            "-q",
            "--no-ff",
            "-m",
            "merge task abcdef12-3: x",
            "topics/x",
        ]);
        repo.git(&["switch", "-q", "topics/x"]);
        repo.commit("b", "short", "second round");
        repo.git(&["switch", "-q", "main"]);
        assert_eq!(
            state(&pass(&repo, "review", None)),
            Some(LandingState::Unverifiable)
        );
    }
}
