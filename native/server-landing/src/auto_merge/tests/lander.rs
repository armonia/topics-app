use std::collections::HashSet;
use std::sync::{Arc, Barrier, Condvar, Mutex};
use std::thread::ThreadId;
use std::time::Duration;
use topics_server_core::step_owners::StepOwners;

use super::world::{OTHER, TIP};
use crate::auto_merge::*;
use crate::conflict::git::BranchHead;
use crate::ports::*;

/// A card whose land would go through; a test changes one thing.
#[derive(Clone)]
struct Board {
    card: AutoLandCard,
    board: AutoLandBoard,
    thread: Vec<ThreadComment>,
    unreadable: bool,
    files: Option<Vec<String>>,
    named: Option<Vec<String>>,
    paths: Option<Vec<PersonPath>>,
    turns: Answer<Option<u64>>,
    own_turn: bool,
    delegated: bool,
    needs_person: bool,
    agent_asks: bool,
    held: bool,
    head: BranchHead,
}

struct Deps {
    now: Mutex<Board>,
    lands: Mutex<Vec<BeforeMerge>>,
    said: Mutex<Vec<String>>,
    logged: Mutex<Vec<String>>,
    /// Two asks are sent together: the threads that have read the card so far.
    pair: Mutex<Option<HashSet<ThreadId>>>,
    seen: Condvar,
}

fn row(cmd: &str) -> CardCheck {
    CardCheck {
        ok: true,
        cmd: Some(cmd.into()),
        skipped: None,
    }
}

impl Default for Board {
    fn default() -> Self {
        let card = AutoLandCard {
            status: "review".into(),
            labels: vec![CardLabel {
                label: "invisibile".into(),
            }], // allow-italian: the label's own name
            checks_state: Some("pass".into()),
            checks_commit: Some(TIP.into()),
            checks: Some(vec![row("test"), row(&scheduled_review_cmd(TIP))]),
            delivery_branch: Some("topics/card".into()),
            delivery_commit: Some(TIP.into()),
            ..AutoLandCard::default()
        };
        Self {
            card,
            board: AutoLandBoard {
                auto_merge: true,
                declared_checks: 1,
                scheduled_review: None,
                require_verdict: true,
            },
            thread: Vec::new(),
            unreadable: false,
            files: Some(vec!["server/a.ts".into()]),
            named: Some(Vec::new()),
            paths: Some(Vec::new()),
            turns: Ok(Some(0)),
            own_turn: false,
            delegated: false,
            needs_person: false,
            agent_asks: false,
            held: false,
            head: BranchHead::At(TIP.into()),
        }
    }
}

impl Deps {
    fn now(&self) -> Board {
        self.now.lock().expect("the board").clone()
    }
    fn change(&self, change: impl FnOnce(&mut Board)) {
        change(&mut self.now.lock().expect("the board"));
    }
    /// The first of the two to decide holds here until the other is inside its
    /// ask: without this, one can be over before the other has started.
    fn until_both_ask(&self) {
        let pair = self.pair.lock().expect("the pair");
        let alone =
            |readers: &mut Option<HashSet<ThreadId>>| readers.as_ref().is_some_and(|r| r.len() < 2);
        let (pair, wait) = self
            .seen
            .wait_timeout_while(pair, Duration::from_secs(10), alone)
            .expect("the pair");
        drop(pair);
        assert!(!wait.timed_out(), "the second ask never arrived");
    }
    fn lands(&self) -> usize {
        self.lands.lock().expect("lands").len()
    }
    /// What the last queued land answers a moment before merging `sha`.
    fn recheck(&self, sha: &str) -> Option<String> {
        let last = self
            .lands
            .lock()
            .expect("lands")
            .last()
            .cloned()
            .expect("a queued land");
        last(Some(sha)).expect("an answer")
    }
}

impl AutoLandDeps for Deps {
    fn read(&self, _: &str, _: &str) -> Answer<Option<CardReading>> {
        let second = match self.pair.lock().expect("the pair").as_mut() {
            Some(readers) => readers.insert(std::thread::current().id()) && readers.len() == 2,
            None => false,
        };
        if second {
            self.seen.notify_all();
            // Its verdict comes late: the first may be done deciding by then.
            std::thread::sleep(Duration::from_millis(2));
        }
        let now = self.now();
        if now.unreadable {
            return Err(Thrown("locked".into()));
        }
        Ok(Some(CardReading {
            task: now.card,
            comments: now.thread,
        }))
    }
    fn board(&self, _: &str) -> Answer<AutoLandBoard> {
        Ok(self.now().board)
    }
    fn land(&self, _: &str, _: &str, recheck: BeforeMerge) -> Answer<()> {
        self.lands.lock().expect("lands").push(recheck);
        Ok(())
    }
    fn note(&self, _: &str, _: &str) -> Answer<()> {
        self.said.lock().expect("notes").push("landed alone".into());
        Ok(())
    }
    fn note_stale_checks(&self, _: &str, _: Option<&str>, _: &str) -> Answer<()> {
        self.said.lock().expect("notes").push("stale checks".into());
        Ok(())
    }
    fn log(&self, line: &str) {
        self.logged.lock().expect("log").push(line.into());
    }
    fn files(&self, _: &str, _: &str) -> Answer<Option<Vec<String>>> {
        self.until_both_ask();
        Ok(self.now().files)
    }
    fn referenced(&self, _: &str, _: &str, _: &[String]) -> Answer<Option<Vec<String>>> {
        Ok(self.now().named)
    }
    fn live_turns(&self, _: bool) -> Answer<Option<u64>> {
        self.now().turns
    }
    fn card_turn_live(&self, _: &str) -> Answer<bool> {
        Ok(self.now().own_turn)
    }
    fn head(&self, _: &str) -> Answer<BranchHead> {
        Ok(self.now().head)
    }
    fn head_moved(&self, _: &str) {
        self.said
            .lock()
            .expect("notes")
            .push("captured again".into());
    }
    fn left_to_person(&self, _: &str, commit: &str) {
        self.said
            .lock()
            .expect("notes")
            .push(format!("left to a person: {commit}"));
    }
    fn sight_delegated(&self, _: &str, _: &str) -> Answer<bool> {
        Ok(self.now().delegated)
    }
    fn person_paths(&self, _: &str) -> Answer<Vec<PersonPath>> {
        self.now().paths.ok_or(Thrown("unreadable".into()))
    }
}

/// One thing that is different on the board.
type Change = fn(&mut Board);

/// The rules of the thread, as the test's board has them.
struct Rules(Arc<Deps>);

impl ThreadRules for Rules {
    fn ask_needs_person(&self, _: &str, _: Option<&str>) -> bool {
        self.0.now().needs_person
    }
    fn agent_asks(&self, _: &[ThreadComment]) -> bool {
        self.0.now().agent_asks
    }
    fn held_by_bounce_cap(&self, _: Option<&str>) -> bool {
        self.0.now().held
    }
    fn closes_alone(&self, labels: &[String], state: Option<&str>) -> bool {
        labels.iter().any(|l| l == "invisibile") && state == Some("pass") // allow-italian: the label's own name
    }
    fn is_ci_evidence(&self, cmd: &str) -> bool {
        cmd.starts_with("github-ci:")
    }
    fn is_thread_speech(&self, comment: &ThreadComment) -> bool {
        comment.kind.is_none()
    }
    fn is_person_speech(&self, comment: &ThreadComment) -> bool {
        comment.author.as_deref() == Some("user")
    }
    fn author_kind(&self, author: Option<&str>) -> String {
        author.unwrap_or("agent").to_owned()
    }
}

struct Never;

impl StallCounter for Never {
    fn round(&self, _: &str, stalled: bool, now: i64) -> StallRound {
        // Gives up on the clock the test passes.
        StallRound {
            retry: !stalled || now < 100,
            rounds: None,
            since: None,
        }
    }
    fn keep_only(&self, _: &[String]) {}
}

fn lander(board: Board) -> (AutoLander, Arc<Deps>) {
    let deps = Arc::new(Deps {
        now: Mutex::new(board),
        lands: Mutex::default(),
        said: Mutex::default(),
        logged: Mutex::default(),
        pair: Mutex::default(),
        seen: Condvar::new(),
    });
    let options = AutoLandOptions {
        poll: Duration::from_millis(5),
        max_wait: Duration::from_secs(60),
    };
    (
        AutoLander::new(
            deps.clone(),
            Arc::new(Rules(deps.clone())),
            Arc::new(Never),
            options,
        ),
        deps,
    )
}

/// Two threads ask about the same card at the same instant.
fn both(lander: &AutoLander, deps: &Deps) -> Vec<AutoLandOutcome> {
    let start = Barrier::new(2);
    *deps.pair.lock().expect("the pair") = Some(HashSet::new());
    let mut answers: Vec<AutoLandOutcome> = std::thread::scope(|scope| {
        let ask = || {
            start.wait();
            lander
                .try_land("p", "0123456789", false)
                .expect("an outcome")
        };
        let asks = [scope.spawn(ask), scope.spawn(ask)];
        asks.map(|a| a.join().expect("an ask")).into()
    });
    *deps.pair.lock().expect("the pair") = None;
    answers.sort_by_key(|a| *a != AutoLandOutcome::Queued);
    answers
}

/// As in Bun: the second of two finds the first in flight and says nothing.
#[test]
fn of_two_asks_at_once_one_queues_and_the_other_waits_without_a_word() {
    for round in 0..300 {
        let (lander, deps) = lander(Board::default());
        assert_eq!(
            both(&lander, &deps),
            [AutoLandOutcome::Queued, AutoLandOutcome::Waiting],
            "round {round}"
        );
        assert_eq!(deps.lands(), 1, "round {round}");
        assert!(deps.logged.lock().expect("log").is_empty(), "round {round}");
    }
}

/// The first is turned away before it is ever in flight: in Bun the second is
/// asked like any other, and both say why.
#[test]
fn two_asks_at_once_about_an_offered_commit_are_both_refused_aloud() {
    for round in 0..300 {
        let (lander, deps) = lander(Board::default());
        lander
            .try_land("p", "0123456789", false)
            .expect("an outcome");
        // Nobody gets to the files here, so nobody waits for the other.
        assert_eq!(
            both(&lander, &deps),
            [AutoLandOutcome::Refused; 2],
            "round {round}"
        );
        let line =
            "[auto-land] 01234567 resta in review: this commit was already offered to the land"; // allow-italian: the line Bun logs
        assert_eq!(
            *deps.logged.lock().expect("log"),
            [line, line],
            "round {round}"
        );
    }
}

fn outcome(change: impl FnOnce(&mut Board)) -> AutoLandOutcome {
    let mut board = Board::default();
    change(&mut board);
    let (lander, deps) = lander(board);
    let outcome = lander
        .try_land("p", "0123456789", false)
        .expect("an outcome");
    assert_eq!(
        deps.lands(),
        usize::from(outcome == AutoLandOutcome::Queued)
    );
    outcome
}

fn eventually(what: impl Fn() -> bool) {
    for _ in 0..1000 {
        if what() {
            return;
        }
        std::thread::sleep(Duration::from_millis(5));
    }
    panic!("it never happened");
}

#[test]
fn a_technical_card_with_a_green_bar_lands_alone() {
    assert_eq!(outcome(|_| ()), AutoLandOutcome::Queued);
}

/// One line per protection of the verdict and of the paths.
#[test]
fn every_protection_alone_keeps_the_card_in_review() {
    let refusals: [(&str, Change); 36] = [
        ("not in review", |b| b.card.status = "in_progress".into()),
        ("archived", |b| b.card.archived = Some(true)),
        ("the card says no", |b| {
            b.card.auto_merge_intent = Some("no".into())
        }),
        ("the card asks after the verdict", |b| {
            b.card.auto_merge_intent = Some("ai_ask".into())
        }),
        ("a person took it", |b| b.card.held = Some(true)),
        ("the approval is a person's", |b| {
            b.card.owners = Some(StepOwners {
                approval: "person".into(),
                ..StepOwners::default()
            })
        }),
        ("the work waits for a yes", |b| {
            b.card.owners = Some(StepOwners {
                work: "ai_ask".into(),
                ..StepOwners::default()
            })
        }),
        ("the AI resolved a conflict and asks", |b| {
            b.card.conflict_asked = Some(true)
        }),
        ("the review is a person's and not cleared", |b| {
            b.card.owners = Some(StepOwners {
                review: "person".into(),
                ..StepOwners::default()
            });
            b.card.person_review_ok = Some(OTHER.into());
        }),
        ("the switch is off", |b| b.board.auto_merge = false),
        ("no bar declared", |b| b.board.declared_checks = 0),
        ("a visible card", |b| b.card.labels.clear()),
        ("the bar is running", |b| {
            b.card.checks_state = Some("running".into())
        }),
        ("a declared check is missing", |b| {
            b.board.declared_checks = 2
        }),
        ("a row is red", |b| {
            b.card.checks = Some(vec![
                row("test"),
                CardCheck {
                    ok: false,
                    ..row("e2e")
                },
            ])
        }),
        ("a yes without the board's own CI", |b| {
            b.board.auto_merge = false;
            b.card.auto_merge_intent = Some("yes".into());
        }),
        ("no delivery commit", |b| b.card.delivery_commit = None),
        ("no delivery branch", |b| b.card.delivery_branch = None),
        ("the scheduled review has not cleared it", |b| {
            b.board = AutoLandBoard {
                scheduled_review: Some(true),
                require_verdict: false,
                ..b.board.clone()
            };
            b.card.checks = Some(vec![row("test")]);
        }),
        ("no reviewer saw it", |b| {
            b.card.checks = Some(vec![row("test")])
        }),
        ("a reviewer cleared another commit", |b| {
            b.card.checks = Some(vec![row("test"), row(&scheduled_review_cmd(OTHER))])
        }),
        ("the head of the branch cannot be read", |b| {
            b.head = BranchHead::Unreadable
        }),
        ("the bar measured another commit", |b| {
            b.card.checks_commit = Some(OTHER.into())
        }),
        ("a question for a person", |b| b.needs_person = true),
        ("held by the bounce cap", |b| b.held = true),
        ("the run ended on an error", |b| {
            b.card.dispatch_error = Some("quota".into())
        }),
        ("a person wrote last", |b| {
            b.thread = vec![ThreadComment {
                author: Some("user".into()),
                ..ThreadComment::default()
            }]
        }),
        ("the agent asks", |b| b.agent_asks = true),
        ("open steps", |b| b.card.subtask_count = Some(1)),
        ("the card cannot be read", |b| b.unreadable = true),
        ("unknown files", |b| b.files = None),
        ("unknown board paths", |b| b.paths = None),
        ("unknown judge", |b| b.named = None),
        ("a person's place", |b| {
            b.files = Some(vec!["client/App.tsx".into()])
        }),
        ("a place of the board", |b| {
            b.paths = Some(vec![PersonPath {
                pattern: "server/*.ts".into(),
                why: "x".into(),
            }])
        }),
        ("a file that judges", |b| {
            b.named = Some(vec!["server/a.ts".into()])
        }),
    ];
    for (what, change) in refusals {
        assert_eq!(outcome(change), AutoLandOutcome::Refused, "{what}");
    }
}

/// A person's "reviewed" on this commit, or a delegated ok, stands in for the reviewer's row.
#[test]
fn a_person_who_cleared_the_commit_is_an_independent_review() {
    let reviewed = |by: &'static str| {
        outcome(move |b| {
            b.card.checks = Some(vec![row("test")]);
            b.card.owners = Some(StepOwners {
                review: by.into(),
                ..StepOwners::default()
            });
            b.card.person_review_ok = Some(TIP.into());
        })
    };
    assert_eq!(
        (reviewed("person"), reviewed("ai")),
        (AutoLandOutcome::Queued, AutoLandOutcome::Refused)
    );
    assert_eq!(
        outcome(|b| {
            b.card.checks = Some(vec![row("test")]);
            b.delegated = true;
        }),
        AutoLandOutcome::Queued
    );
}

#[test]
fn a_branch_that_moved_is_captured_again_and_a_persons_place_is_said() {
    let said = |change: Change| {
        let mut board = Board::default();
        change(&mut board);
        let (lander, deps) = lander(board);
        assert_eq!(
            lander
                .try_land("p", "0123456789", true)
                .expect("an outcome"),
            AutoLandOutcome::Refused
        );
        let said = deps.said.lock().expect("notes").clone();
        said
    };
    assert_eq!(
        said(|b| b.head = BranchHead::At(OTHER.into())),
        ["captured again"]
    );
    assert_eq!(
        said(|b| b.files = Some(vec!["client/App.tsx".into()])),
        [format!("left to a person: {TIP}")]
    );
    // A host with no checkout has nothing to compare against.
    assert_eq!(
        outcome(|b| b.head = BranchHead::Unknown),
        AutoLandOutcome::Queued
    );
}

#[test]
fn a_delegated_ok_lifts_the_interface_and_nothing_else() {
    let with = |files: &[&str]| {
        let files: Vec<String> = files.iter().map(|f| (*f).to_owned()).collect();
        outcome(|b| {
            b.delegated = true;
            b.files = Some(files);
        })
    };
    assert_eq!(with(&["client/App.tsx"]), AutoLandOutcome::Queued);
    assert_eq!(
        with(&["client/App.tsx", "server/auth.ts"]),
        AutoLandOutcome::Refused
    );
}

#[test]
fn a_persons_word_after_review_counts_and_an_older_one_does_not() {
    let wrote = |at: &str| {
        let comment = ThreadComment {
            author: Some("user".into()),
            created_at: Some(at.into()),
            ..ThreadComment::default()
        };
        outcome(|b| {
            b.card.review_at = Some("2026-01-02T00:00:00.000Z".into());
            b.thread = vec![comment];
        })
    };
    assert_eq!(wrote("2026-01-01T00:00:00.000Z"), AutoLandOutcome::Queued);
    assert_eq!(wrote("2026-01-02T00:00:00.000Z"), AutoLandOutcome::Refused);
}

#[test]
fn a_commit_is_offered_once() {
    let (lander, deps) = lander(Board::default());
    let ask = || {
        lander
            .try_land("p", "0123456789", true)
            .expect("an outcome")
    };
    assert_eq!(
        (ask(), ask(), deps.lands()),
        (AutoLandOutcome::Queued, AutoLandOutcome::Refused, 1)
    );
    lander.forget_except(&["0123456789".into()]);
    assert_eq!(ask(), AutoLandOutcome::Refused);
    lander.forget_except(&[]);
    assert_eq!(ask(), AutoLandOutcome::Queued);
    // A base that could not be fetched is asked again, until the counter gives up.
    lander.stale_base_round("0123456789", true, Some(1));
    assert_eq!(ask(), AutoLandOutcome::Queued);
    lander.stale_base_round("0123456789", true, Some(100));
    assert_eq!(ask(), AutoLandOutcome::Refused);
}

#[test]
fn the_decision_is_taken_again_a_moment_before_the_merge() {
    let queued = || {
        let (lander, deps) = lander(Board::default());
        lander
            .try_land("p", "0123456789", false)
            .expect("an outcome");
        deps
    };
    let deps = queued();
    assert_eq!(deps.recheck(TIP), None);
    assert_eq!(*deps.said.lock().expect("notes"), ["landed alone"]);
    let changes: [(&str, Change); 5] = [
        ("archived", |b| b.card.archived = Some(true)),
        ("moved on", |b| {
            b.card.delivery_commit = Some(OTHER.into());
            b.card.checks_commit = Some(OTHER.into());
        }),
        ("other paths", |b| {
            b.files = Some(vec!["client/App.tsx".into()])
        }),
        ("a turn is open", |b| b.turns = Ok(Some(1))),
        ("its own turn", |b| b.own_turn = true),
    ];
    for (what, change) in changes {
        let deps = queued();
        deps.change(change);
        assert!(deps.recheck(TIP).is_some(), "{what}");
        assert!(
            !deps
                .said
                .lock()
                .expect("notes")
                .contains(&"landed alone".to_owned()),
            "{what}"
        );
    }
    let deps = queued();
    assert!(deps
        .recheck(OTHER)
        .is_some_and(|why| why.contains("another commit")));
}

#[test]
fn a_land_waits_for_the_open_turns_and_then_goes() {
    let (lander, deps) = lander(Board {
        turns: Ok(Some(2)),
        ..Board::default()
    });
    let ask = || {
        lander
            .try_land("p", "0123456789", false)
            .expect("an outcome")
    };
    assert_eq!(
        (ask(), ask()),
        (AutoLandOutcome::Waiting, AutoLandOutcome::Waiting)
    );
    assert!(lander.is_waiting("0123456789") && deps.lands() == 0);
    // Not knowing is a reason to wait.
    deps.change(|b| b.turns = Err(Thrown("x".into())));
    std::thread::sleep(Duration::from_millis(50));
    assert_eq!(deps.lands(), 0);
    deps.change(|b| b.turns = Ok(Some(0)));
    eventually(|| deps.lands() == 1);
    assert!(!lander.is_waiting("0123456789"));
}

#[test]
fn a_card_that_changes_during_the_wait_does_not_land() {
    let (lander, deps) = lander(Board {
        own_turn: true,
        ..Board::default()
    });
    lander
        .try_land("p", "0123456789", false)
        .expect("an outcome");
    deps.change(|b| {
        b.agent_asks = true;
        b.own_turn = false;
    });
    eventually(|| !lander.is_waiting("0123456789"));
    assert_eq!(deps.lands(), 0);
}

#[test]
fn only_a_diff_of_the_server_waits_for_other_turns() {
    assert_eq!(
        outcome(|b| {
            b.turns = Ok(Some(3));
            b.files = Some(vec!["docs/a.md".into()]);
        }),
        AutoLandOutcome::Queued
    );
}

#[test]
fn a_bar_on_another_commit_is_said_on_the_card() {
    let mut board = Board::default();
    board.card.checks_commit = Some(OTHER.into());
    let (lander, deps) = lander(board);
    lander
        .try_land("p", "0123456789", true)
        .expect("an outcome");
    assert_eq!(*deps.said.lock().expect("notes"), ["stale checks"]);
}
