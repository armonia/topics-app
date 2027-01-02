//! The landing audit wired to git and the board: the periodic pass and the
//! verdict on ONE card count the same way, or they could contradict each other.
//! Only the pass announces on the card; after a land the thread already says it.

use std::path::Path;
use topics_server_core::work_branch;
use std::cell::{Cell, RefCell};
use std::collections::HashMap;
use std::rc::Rc;
use std::sync::atomic::{AtomicBool, Ordering};

use serde_json::json;

use super::audit_memory::AuditMemory;
use super::landing_audit::{audit_landings, classify_landing_outcome, AuditSources, AuditSummary, AuditTask, OnMain};
use super::landing_verdict::{classify_branch_landing, classify_commit_landing, main_line_index, AgainstMain, LandingOutcome, MainLines};
use super::squash_landed::{squash_landed_with, Prints, SquashLanded};
use super::text::{filled, head, lines, parse_date, trim};
use super::Git;
use crate::api::{CommitStatus, LandingState};
use crate::ports::history::{AuditBoard, LandText, ProjectPaths, RepoReads};
use crate::ports::{timeouts, Command, Output, Runner};

pub struct AuditWiring<'a> {
    pub runner: &'a dyn Runner,
    pub repos: &'a dyn RepoReads,
    pub text: &'a dyn LandText,
    pub board: &'a dyn AuditBoard,
    pub projects: &'a dyn ProjectPaths,
    /// What the passes before this one told, and from what.
    pub memory: &'a AuditMemory,
}

type Candidates<'a> = Box<dyn Fn() -> Result<Vec<AuditTask>, String> + 'a>;

/// Notes when git did not answer: past its deadline, or not even started. Its "no" is
/// exit 1 in silence, or with its own `error:` (`apply --check`).
struct Heard<'a> {
    runner: &'a dyn Runner,
    unanswered: AtomicBool,
}

impl Runner for Heard<'_> {
    fn run(&self, command: &Command<'_>) -> Output {
        let out = self.runner.run(command);
        let said_no = out.code == 1 && (out.stderr.is_empty() || lines(&out.stderr).any(|line| line.starts_with("error:")));
        if out.code != 0 && !said_no {
            self.unanswered.store(true, Ordering::Relaxed);
        }
        out
    }
}

struct Pass<'a> {
    wiring: &'a AuditWiring<'a>,
    runner: Heard<'a>,
    /// When the card at hand began to be judged, the line index left out.
    began: Cell<i64>,
    list: Candidates<'a>,
    announce: bool,
    path_of: Box<dyn Fn(&str) -> Option<String> + 'a>,
    /// The line index costs a `git grep` of the whole tree: once per repo per pass.
    indexes: RefCell<HashMap<String, Rc<MainLines>>>,
    main_refs: RefCell<HashMap<String, String>>,
    /// The tips of each repo as they were when the pass met it, by full reference.
    tips: RefCell<HashMap<String, Rc<HashMap<String, String>>>>,
    /// A commit never changes: the same sixty of main were read again for every card.
    prints: Prints,
}

impl<'a> Pass<'a> {
    fn new(wiring: &'a AuditWiring<'a>, list: Candidates<'a>, announce: bool) -> Self {
        Self { wiring, runner: Heard { runner: wiring.runner, unanswered: AtomicBool::new(false) }, began: Cell::new(0), list, announce, path_of: wiring.projects.candidates(), indexes: RefCell::default(), main_refs: RefCell::default(), tips: RefCell::default(), prints: Prints::default() }
    }

    /// "Landed" means on origin's main where there is one, not on this disk.
    fn main_ref(&self, repo: &str) -> String {
        if let Some(known) = self.main_refs.borrow().get(repo) {
            return known.clone();
        }
        let found = self.wiring.repos.published_main_ref(repo);
        self.main_refs.borrow_mut().insert(repo.into(), found.clone());
        found
    }

    fn index(&self, repo: &str, main_ref: &str) -> Rc<MainLines> {
        if let Some(known) = self.indexes.borrow().get(repo) {
            return known.clone();
        }
        let asked = self.instant();
        let built = Rc::new(main_line_index(self.git(), repo, main_ref));
        self.began.set(self.began.get() + self.instant() - asked);
        self.indexes.borrow_mut().insert(repo.into(), built.clone());
        built
    }

    fn git(&self) -> Git<'_> {
        Git::query(&self.runner)
    }

    fn instant(&self) -> i64 {
        parse_date(&self.now()).unwrap_or(0)
    }

    /// Did git answer everything the verdict at hand was made from? One that did not reads
    /// as "not on main", and remembered it would accuse a landed card for a day. The reads
    /// behind [`RepoReads`] do not say it: a card judged in less than a deadline met none.
    fn answered(&self) -> bool {
        let took = self.instant() - self.began.get();
        !self.runner.unanswered.load(Ordering::Relaxed) && (0..timeouts::QUERY.as_millis() as i64).contains(&took)
    }

    fn tips(&self, repo: &str) -> Rc<HashMap<String, String>> {
        if let Some(known) = self.tips.borrow().get(repo) {
            return known.clone();
        }
        let out = self.git().run(repo, &["for-each-ref", "--format=%(objectname) %(refname)", "refs/heads/", "refs/remotes/"]);
        let found: HashMap<String, String> = if out.code == 0 {
            lines(&out.stdout).filter_map(|line| line.split_once(' ')).map(|(tip, name)| (name.to_owned(), tip.to_owned())).collect()
        } else {
            HashMap::new()
        };
        let found = Rc::new(found);
        self.tips.borrow_mut().insert(repo.into(), found.clone());
        found
    }

    /// Everything a verdict of "not on main" is made from, and the instant; `None` when a
    /// part cannot be told: then the card is judged.
    fn made_from(&self, task: &AuditTask) -> Option<(String, i64)> {
        let commit = filled(task.delivery_commit.as_deref())?;
        let repo = (self.path_of)(&task.project_id).filter(|r| !r.is_empty())?;
        let tips = self.tips(&repo);
        // The published main comes with its full name, the local one without.
        let tip = |name: &str| tips.get(name).or_else(|| tips.get(&format!("refs/heads/{name}")));
        let main = tip(trim(&self.main_ref(&repo)))?;
        // The local main too: a land that did not leave this disk reads `unpushed`.
        let work = tip(&work_branch::of(Path::new(&repo)))?;
        let branch = task.delivery_branch.as_deref().and_then(|b| tips.get(&format!("refs/heads/{b}"))).map_or("gone", String::as_str);
        Some((format!("{main} {work} {branch} {commit} {}", task.status), parse_date(&self.now())?))
    }

    fn broadcast(&self, project_id: &str, frame: &serde_json::Value) {
        self.wiring.board.broadcast(json!({ "type": "task:updated", "projectId": project_id, "task": frame }));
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
        Ok(self.wiring.repos.commit_status(repo, commit, &self.main_ref(repo)))
    }

    fn debt_verdict(&self, task: &AuditTask, repo: &str) -> Option<LandingState> {
        let (repos, git) = (self.wiring.repos, self.git());
        let main_ref = self.main_ref(repo);
        let index = self.index(repo, &main_ref);
        // Read once for the whole pass: unread, no card of this one is sure.
        let mut unread = index.is_empty();
        let main = AgainstMain { main_ref: &main_ref, index: Some(&index) };
        // With the branch alive everything can be asked; once pruned, only the content.
        let branch = filled(task.delivery_branch.as_deref()).filter(|b| repos.branch_exists(repo, b));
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
                Some(branch) => repos.own_commits(repo, branch, &main_ref).unwrap_or_else(|| {
                    unread = true;
                    vec![]
                }),
                None if commit.is_empty() => vec![],
                None => vec![commit.to_owned()],
            };
            let input = SquashLanded { task_id: &task.id, branch: task.delivery_branch.as_deref(), own_commits: &own };
            if squash_landed_with(git, self.wiring.text, repo, &input, &main_ref, &self.prints) {
                return Some(LandingState::Landed);
            }
        }
        if unread {
            self.runner.unanswered.store(true, Ordering::Relaxed);
        }
        Some(state)
    }

    fn landed_merge(&self, task: &AuditTask, repo: &str) -> Option<bool> {
        let repos = self.wiring.repos;
        let main_ref = self.main_ref(repo);
        let range = repos.landed_merge_range(repo, &task.id, &main_ref)?;
        let Some(sha) = range.split("..").nth(1).filter(|s| !s.is_empty()) else { return Some(true) };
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
        let Some(commit) = filled(task.delivery_commit.as_deref()) else { return false };
        let work = work_branch::of(Path::new(repo));
        self.main_ref(repo) != work && self.wiring.repos.commit_status(repo, commit, &work) == CommitStatus::Merged
    }

    fn on_main(&self, repo: &str, commit: &str) -> OnMain {
        match self.wiring.repos.commit_is_ancestor(repo, commit, &self.main_ref(repo)) {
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
        self.wiring.board.get(task_id).and_then(|card| card.landing_state)
    }

    fn unchanged(&self, task: &AuditTask) -> bool {
        self.made_from(task).is_some_and(|(from, now)| self.wiring.memory.unchanged(&task.id, &from, now))
    }

    fn judging(&self) {
        self.runner.unanswered.store(false, Ordering::Relaxed);
        self.began.set(self.instant());
    }

    fn judged(&self, task: &AuditTask, state: LandingState) {
        // Only an accusation is remembered: a card told as landed has a rule of its own.
        let stands = state == LandingState::Unlanded && self.answered();
        if let Some((from, now)) = self.made_from(task) {
            self.wiring.memory.note(&task.id, stands.then_some(from), now);
        }
    }

    fn newly_unlanded(&self, task: &AuditTask) {
        let board = self.wiring.board;
        // Not in review, where "not on main" is what the column means.
        if !self.announce || board.get(&task.id).is_some_and(|card| card.status == "review") {
            return;
        }
        let branch = filled(task.delivery_branch.as_deref()).map(|b| format!(" ({b})")).unwrap_or_default();
        // Bun prints `undefined` for a card with no commit.
        let commit = task.delivery_commit.as_deref().map_or("undefined", |c| head(c, 8));
        let content = format!("Non è su main: `{commit}`{branch}. Landa il ramo prima che venga potato."); // allow-italian: comment on the card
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
pub fn run_landing_audit(wiring: &AuditWiring<'_>, list: &dyn Fn() -> Result<Vec<AuditTask>, String>) -> Option<AuditSummary> {
    if let Err(error) = wiring.board.backfill() {
        wiring.board.warn(&format!("[landing-audit] backfill failed {error}"));
    }
    let told = audit_landings(&Pass::new(wiring, Box::new(list), true))
        .map_err(|error| wiring.board.warn(&format!("[landing-audit] sweep failed {error}")))
        .ok();
    if let Err(error) = wiring.memory.save(parse_date(&wiring.board.now()).unwrap_or(0)) {
        wiring.board.warn(&format!("[landing-audit] verdicts not kept for the next start: {error}"));
    }
    told
}

/// The DEDUCED verdict on one card, asked by a land that did not see the outcome.
pub fn audit_one_landing(wiring: &AuditWiring<'_>, task_id: &str) {
    let Some(card) = wiring.board.get(task_id) else { return };
    // Nothing delivered and nothing to withdraw.
    if filled(card.delivery_commit.as_deref()).is_none() && card.landing_state != Some(LandingState::Unlanded) {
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
        wiring.board.warn(&format!("[landing-audit] verdetto singolo fallito {error}")); // allow-italian: the log line of Bun
    }
}

#[cfg(test)]
mod tests {
    use serde_json::Value;
    use topics_server_core::js::iso_time;

    use super::super::fakes::{Repo, Repos, Text};
    use super::*;
    use crate::ports::history::AuditCard;
    use crate::testing::LocalRunner;

    struct Board {
        card: RefCell<AuditCard>,
        comments: RefCell<Vec<String>>,
        frames: RefCell<Vec<Value>>,
        /// The clock, and how far each look at it moves it.
        clock: Cell<(i64, i64)>,
    }

    /// A git that never answers one of its commands.
    struct Stuck(&'static str);

    impl Runner for Stuck {
        fn run(&self, command: &Command<'_>) -> Output {
            if command.argv.get(3) == Some(&self.0) { Output { code: 124, ..Output::default() } } else { LocalRunner.run(command) }
        }
    }

    impl AuditBoard for Board {
        fn get(&self, id: &str) -> Option<AuditCard> {
            (id == "abcdef12-3").then(|| self.card.borrow().clone())
        }
        fn record_landing_state(&self, _: &str, state: LandingState, _: &str) -> Result<(), String> {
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
            let (at, step) = self.clock.get();
            self.clock.set((at + step, step));
            iso_time(at)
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
        pass_after(repo, status, before, &AuditMemory::default()).0
    }

    /// The same, after the passes `memory` knows of; with the cards that stood as they were.
    fn pass_after(repo: &Repo, status: &str, before: Option<LandingState>, memory: &AuditMemory) -> (Board, usize) {
        pass_with(repo, status, before, memory, &LocalRunner, 1)
    }

    fn pass_with(repo: &Repo, status: &str, before: Option<LandingState>, memory: &AuditMemory, runner: &dyn Runner, step: i64) -> (Board, usize) {
        thread_local!(static CLOCK: Cell<i64> = const { Cell::new(1_767_225_600_000) });
        // A pass comes half an hour after the one before.
        let began = CLOCK.get() + 31 * 60_000;
        CLOCK.set(began);
        // With the branch pruned, the commit is found by its subject: it outlives the branch.
        let mut tip = repo.git(&["for-each-ref", "--format=%(objectname)", "refs/heads/topics/x"]);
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
        let board = Board { card: RefCell::new(card.clone()), comments: RefCell::default(), frames: RefCell::default(), clock: Cell::new((began, step)) };
        let wiring = AuditWiring { runner, repos: &Repos, text: &Text, board: &board, projects: &Paths(repo.path()), memory };
        let task = AuditTask { id: "abcdef12-3".into(), project_id: "p".into(), delivery_branch: card.delivery_branch, delivery_commit: card.delivery_commit, status: status.into() };
        let told = run_landing_audit(&wiring, &|| Ok(vec![task.clone()])).unwrap();
        assert_eq!(told.checked, 1);
        (board, told.unchanged)
    }

    fn state(board: &Board) -> Option<LandingState> {
        board.card.borrow().landing_state
    }

    fn delivered(name: &str) -> Repo {
        let repo = Repo::new(name);
        repo.git(&["switch", "-qc", "topics/x"]);
        let work: String = (0..5).map(|i| format!("export const work{i} = \"a long line that only this delivery writes, {i}\";\n")).collect();
        repo.commit("a.ts", &work, "work");
        repo.git(&["switch", "-q", "main"]);
        repo
    }

    #[test]
    fn work_outside_main_is_said_once_and_not_in_review() {
        let repo = delivered("pass-outside");
        let first = pass(&repo, "done", None);
        assert_eq!((state(&first), first.comments.borrow().len(), first.frames.borrow().len()), (Some(LandingState::Unlanded), 1, 2));
        let again = pass(&repo, "done", Some(LandingState::Unlanded));
        assert_eq!((again.comments.borrow().len(), again.frames.borrow().len()), (0, 0));
        let review = pass(&repo, "review", None);
        assert_eq!((review.comments.borrow().len(), review.frames.borrow().len()), (0, 1));
    }

    /// @covers PERF-ROUNDS-02
    #[test]
    fn a_card_is_judged_again_only_when_something_moved() {
        stands_until_something_moves(false);
        // As every repository with a remote: its main has another name, a full one.
        stands_until_something_moves(true);
    }

    fn stands_until_something_moves(published: bool) {
        let repo = delivered(if published { "pass-stands-origin" } else { "pass-stands" });
        let advance = |text: &str, message: &str| {
            repo.commit("other", text, message);
            if published {
                repo.git(&["update-ref", "refs/remotes/origin/main", "main"]);
            }
        };
        advance(&"a line of main as long as the ones looked for, ".repeat(2), "main has something to read");
        let file = repo.dir.join("judged.json");
        let unlanded = Some(LandingState::Unlanded);
        let again = |status: &str, before| {
            // Read from the disk each time, as after a restart.
            let (board, unchanged) = pass_after(&repo, status, before, &AuditMemory::at(file.clone()));
            (state(&board), unchanged)
        };
        assert_eq!(again("done", None), (unlanded, 0));
        assert_eq!(again("done", unlanded), (unlanded, 1), "nothing moved");
        // The row lost its verdict: a land that asks anew is never answered from memory.
        assert_eq!(again("done", None), (unlanded, 0));
        assert_eq!(again("review", unlanded), (unlanded, 0), "the card moved");
        assert_eq!(again("review", unlanded), (unlanded, 1));
        advance(&"another line of main, as long as the ones looked for, ".repeat(2), "main moves, without the work");
        assert_eq!(again("review", unlanded), (unlanded, 0), "main moved");
        advance("y", "adapted by hand (card abcdef12)");
        assert_eq!(again("done", unlanded), (Some(LandingState::Landed), 0), "and the work arrived");
    }

    /// @covers PERF-ROUNDS-02
    #[test]
    fn a_git_that_did_not_answer_accuses_nobody_for_a_day() {
        let repo = delivered("pass-stuck");
        repo.commit("other", &"a line of main as long as the ones looked for, ".repeat(2), "adapted by hand (card abcdef12)");
        repo.git(&["update-ref", "refs/remotes/origin/main", "main"]);
        let (accused, memory) = (Some(LandingState::Unlanded), AuditMemory::default());
        let (board, _) = pass_with(&repo, "done", None, &memory, &Stuck("log"), 1);
        assert_eq!(state(&board), accused, "the squash was not found: nobody answered");
        let (board, unchanged) = pass_after(&repo, "done", accused, &memory);
        assert_eq!((state(&board), unchanged), (Some(LandingState::Landed), 0), "asked again at the next pass");

        // Work that is outside for real, told by a pass that had no clean answer.
        let repo = delivered("pass-late");
        repo.commit("other", &"a line of main as long as the ones looked for, ".repeat(2), "main");
        let late = timeouts::QUERY.as_millis() as i64;
        for (what, runner, step) in [("the lines of main", &Stuck("grep") as &dyn Runner, 1), ("a read that does not say so", &LocalRunner, late)] {
            let memory = AuditMemory::default();
            assert_eq!(state(&pass_with(&repo, "done", None, &memory, runner, step).0), accused);
            assert_eq!(pass_after(&repo, "done", accused, &memory).1, 0, "{what}");
            assert_eq!(pass_after(&repo, "done", accused, &memory).1, 1, "{what}: then it stands");
        }
    }

    #[test]
    fn a_squash_naming_the_card_retires_the_accusation() {
        let repo = delivered("pass-squash");
        repo.commit("other", "x", "adapted by hand (card abcdef12)");
        assert_eq!(state(&pass(&repo, "done", Some(LandingState::Unlanded))), Some(LandingState::Landed));
    }

    #[test]
    fn a_land_that_never_left_this_disk_is_unpushed() {
        let repo = delivered("pass-unpushed");
        repo.git(&["update-ref", "refs/remotes/origin/main", "main"]);
        repo.git(&["merge", "-q", "--no-ff", "-m", "merge task abcdef12-3: x", "topics/x"]);
        // Bun's answer too: a live branch has no commit of its own beyond origin's
        // main once the local main holds it, so a done card reads landed.
        assert_eq!(state(&pass(&repo, "done", None)), Some(LandingState::Landed));
        assert_eq!(state(&pass(&repo, "review", None)), Some(LandingState::Unpushed));
        repo.git(&["branch", "-qD", "topics/x"]);
        assert_eq!(state(&pass(&repo, "done", None)), Some(LandingState::Unpushed));
        repo.git(&["update-ref", "refs/remotes/origin/main", "main"]);
        assert_eq!(state(&pass(&repo, "review", None)), Some(LandingState::Landed));
    }

    #[test]
    fn the_merge_of_an_earlier_round_does_not_land_the_new_delivery() {
        let repo = delivered("pass-round");
        repo.git(&["merge", "-q", "--no-ff", "-m", "merge task abcdef12-3: x", "topics/x"]);
        repo.git(&["switch", "-q", "topics/x"]);
        repo.commit("b", "short", "second round");
        repo.git(&["switch", "-q", "main"]);
        assert_eq!(state(&pass(&repo, "review", None)), Some(LandingState::Unverifiable));
    }
}
