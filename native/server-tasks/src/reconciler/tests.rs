//! `tests/unit/reconciler-pass.test.ts`: the core against a simulated world and a
//! real database file: a restart in the middle of every step, and facts that
//! cannot be read.

use std::sync::atomic::{AtomicI64, AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};

use topics_server_core::rusqlite::Connection;
use topics_server_core::Db;

use super::*;

const C1: &str = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
const C2: &str = "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";
const SCHEMA: &str = concat!(
    include_str!("../../../../server/db/migrations/20261223100000-reconciler.sql"),
    include_str!("../../../../server/db/migrations/20261224090000-reconciler-pulls.sql")
);

fn checks(state: ChecksState, commit: Option<&str>, attempt: i64) -> Fact<ChecksFact> {
    Fact::Known(ChecksFact { attempt, ..ChecksFact::own(state, commit.map(str::to_string)) })
}
fn review(state: ReviewState, commit: Option<&str>) -> Fact<ReviewFact> {
    Fact::Known(ReviewFact { state, commit: commit.map(str::to_string) })
}
fn pr(state: PrState, behind: bool) -> Fact<PrFact> {
    Fact::Known(PrFact { state, conflicting: false, behind, head: None })
}
fn branch(on_main: bool) -> Fact<BranchFact> {
    Fact::Known(BranchFact { exists: true, on_main, outside: None })
}

fn card() -> CardFacts {
    CardFacts {
        card_id: "card-1".into(),
        project_id: "p".into(),
        status: Status::Review,
        archived: false,
        round: 1,
        commit: Some(C1.into()),
        holds: Holds::default(),
        policy: Policy { dispatch_on: true, checks_declared: true, review_required: true, merge_approved: true, ..Policy::default() },
        turn: Fact::Known(TurnState::None),
        machine: Fact::Known(None),
        quota: Fact::Known(None),
        branch: branch(false),
        pr: pr(PrState::Open, false),
        checks: checks(ChecksState::Pass, Some(C1), 1),
        no_code: None,
        review: review(ReviewState::Pass, Some(C1)),
        review_ci: None,
        land: Fact::Known(LandState::Idle),
        conflict_stuck: false,
        land_failure: None,
    }
}

/// The state each step starts from.
fn start(step: Step) -> CardFacts {
    let mut w = card();
    match step {
        Step::StartAgent => {
            w.status = Status::Todo;
            w.commit = None;
            w.round = 0;
        }
        Step::MeasureChecks => w.checks = checks(ChecksState::Unmeasured, None, 0),
        Step::Review => w.review = review(ReviewState::None, None),
        Step::Bounce => w.checks = checks(ChecksState::Fail, Some(C1), 1),
        Step::RerunCi => w.checks = checks(ChecksState::FailInfra, Some(C1), 1),
        Step::RebaseBase => w.pr = pr(PrState::Open, true),
        Step::Merge => {}
        Step::Close => w.branch = branch(true),
    }
    w
}

/// What requesting it changes.
fn effect(step: Step, w: &mut CardFacts) {
    match step {
        Step::StartAgent => {
            w.status = Status::InProgress;
            w.turn = Fact::Known(TurnState::Live);
        }
        Step::MeasureChecks => w.checks = checks(ChecksState::Running, Some(C1), 1),
        Step::Review => w.review = review(ReviewState::Running, Some(C1)),
        Step::Bounce => {
            w.status = Status::InProgress;
            w.round += 1;
            w.turn = Fact::Known(TurnState::Live);
        }
        Step::RerunCi => w.checks = checks(ChecksState::Running, Some(C1), 2),
        Step::RebaseBase => {
            w.commit = Some(C2.into());
            w.pr = pr(PrState::Open, false);
            w.checks = checks(ChecksState::Pass, Some(C2), 1);
            w.review = review(ReviewState::Pass, Some(C2));
        }
        Step::Merge => w.land = Fact::Known(LandState::Queued),
        Step::Close => w.status = Status::Done,
    }
}

/// How it finishes later.
fn finish(step: Step, w: &mut CardFacts) {
    match step {
        Step::StartAgent => {
            w.status = Status::Review;
            w.turn = Fact::Known(TurnState::None);
            w.round = 1;
            w.commit = Some(C1.into());
        }
        Step::MeasureChecks => w.checks = checks(ChecksState::Pass, Some(C1), 1),
        Step::Review => w.review = review(ReviewState::Pass, Some(C1)),
        Step::Bounce => {
            w.status = Status::Review;
            w.turn = Fact::Known(TurnState::None);
            w.commit = Some(C2.into());
            w.checks = checks(ChecksState::Pass, Some(C2), 1);
            w.review = review(ReviewState::Pass, Some(C2));
        }
        Step::RerunCi => w.checks = checks(ChecksState::Pass, Some(C1), 2),
        Step::Merge => {
            w.land = Fact::Known(LandState::Idle);
            w.branch = branch(true);
        }
        Step::RebaseBase | Step::Close => {}
    }
}

#[derive(Clone, Copy, PartialEq)]
enum Behaviour {
    Normal,
    /// The process dies inside the call, before or after the effect.
    DieBefore,
    DieAfter,
    Refuse,
    Silent,
}

struct World {
    card: Mutex<CardFacts>,
    performed: Mutex<Vec<ActionKey>>,
    behaviour: Mutex<Behaviour>,
    calls: AtomicUsize,
    now: AtomicI64,
    refused: Mutex<Vec<Step>>,
    explained: Mutex<Vec<Decision>>,
    given_up: Mutex<Vec<String>>,
    pulls: Mutex<Option<Vec<ReadyPull>>>,
}

impl FactsPort for World {
    fn open_cards(&self, _: &str) -> Result<Vec<String>, String> {
        let card = self.card.lock().unwrap();
        Ok(if card.status == Status::Done { vec![] } else { vec![card.card_id.clone()] })
    }
    fn read(&self, _: &str) -> Result<Option<CardFacts>, String> {
        Ok(Some(self.card.lock().unwrap().clone()))
    }
    fn open_pulls(&self, _: &str) -> Result<Option<Vec<ReadyPull>>, String> {
        Ok(self.pulls.lock().unwrap().clone())
    }
}

struct Effects(Arc<World>);

impl EffectPort for Effects {
    fn can(&self, step: Step, _: &CardFacts) -> bool {
        !self.0.refused.lock().unwrap().contains(&step)
    }
    fn explain(&self, _: &str, decision: &Decision) -> Result<(), String> {
        self.0.explained.lock().unwrap().push(decision.clone());
        Ok(())
    }
    fn give_up(&self, _: &ActionKey, reason: &str) -> Result<(), String> {
        self.0.given_up.lock().unwrap().push(reason.into());
        self.0.card.lock().unwrap().policy.land_requested = false;
        Ok(())
    }
    fn perform(&self, key: &ActionKey, _: &str) -> Result<(), String> {
        let behaviour = *self.0.behaviour.lock().unwrap();
        self.0.calls.fetch_add(1, Ordering::SeqCst);
        let apply = || {
            effect(key.step, &mut self.0.card.lock().unwrap());
            self.0.performed.lock().unwrap().push(key.clone());
        };
        match behaviour {
            Behaviour::Normal => apply(),
            Behaviour::DieBefore => panic!("the process died"),
            Behaviour::DieAfter => {
                apply();
                panic!("the process died");
            }
            Behaviour::Refuse => return Err("push rejected".into()),
            Behaviour::Silent => {}
        }
        Ok(())
    }
}

struct Rig {
    world: Arc<World>,
    path: std::path::PathBuf,
}

impl Drop for Rig {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(self.path.parent().unwrap());
    }
}

impl Rig {
    fn new(initial: CardFacts) -> Self {
        static COUNT: AtomicUsize = AtomicUsize::new(0);
        let dir = std::env::temp_dir().join(format!("reconciler-{}-{}", std::process::id(), COUNT.fetch_add(1, Ordering::SeqCst)));
        std::fs::create_dir_all(&dir).unwrap();
        let path = dir.join("db.sqlite");
        let first = Connection::open(&path).unwrap();
        first.execute_batch(SCHEMA).unwrap();
        Ledger(&first).set_mode(&initial.project_id, ReconcilerMode::On, 0).unwrap();
        let world = Arc::new(World {
            card: Mutex::new(initial),
            performed: Mutex::default(),
            behaviour: Mutex::new(Behaviour::Normal),
            calls: AtomicUsize::new(0),
            now: AtomicI64::new(1_000_000),
            refused: Mutex::default(),
            explained: Mutex::default(),
            given_up: Mutex::default(),
            pulls: Mutex::default(),
        });
        Self { world, path }
    }

    /// A new process: new database handle, new pass. Only the file and the world survive.
    fn boot(&self) -> ReconcilerPass {
        let world = self.world.clone();
        ReconcilerPass {
            db: Db::new(Some(self.path.clone()), [topics_server_core::SOLE_WRITER.to_string()]),
            facts: self.world.clone(),
            effects: Some(Arc::new(Effects(self.world.clone()))),
            is_active: Box::new(|| true),
            now: Box::new(move || world.now.load(Ordering::SeqCst)),
            log: Box::new(|_| {}),
            read_timeout_ms: READ_TIMEOUT_MS,
            running: Mutex::default(),
        }
    }

    fn ledger<T>(&self, f: impl FnOnce(&Ledger) -> T) -> T {
        f(&Ledger(&Connection::open(&self.path).unwrap()))
    }
    fn decision(&self) -> Decision {
        self.ledger(|l| l.card("card-1").unwrap().unwrap().decision)
    }
    fn open_states(&self) -> Vec<(Step, ActionState)> {
        self.ledger(|l| l.open_actions("card-1").unwrap().into_iter().map(|a| (a.key.step, a.state)).collect())
    }
    fn behave(&self, behaviour: Behaviour) {
        *self.world.behaviour.lock().unwrap() = behaviour;
    }
    fn advance(&self, ms: i64) {
        self.world.now.fetch_add(ms, Ordering::SeqCst);
    }
    fn now(&self) -> i64 {
        self.world.now.load(Ordering::SeqCst)
    }
    fn performed(&self) -> Vec<ActionKey> {
        self.world.performed.lock().unwrap().clone()
    }
    fn status(&self) -> Status {
        self.world.card.lock().unwrap().status
    }
    /// Every open card must have something next: a step, or a reason with a time to look again.
    fn expect_next_step(&self) {
        match self.decision() {
            Decision::Act { .. } => {}
            Decision::Wait { reason, resume_at, .. } | Decision::Person { reason, resume_at } => {
                assert!(!reason.is_empty());
                assert!(resume_at > self.now());
            }
            Decision::None => panic!("an open card with nothing next"),
        }
    }
}

#[test]
fn a_restart_in_the_middle_of_each_step_never_redoes_it() {
    let steps = [
        Step::StartAgent, Step::MeasureChecks, Step::Review, Step::Bounce,
        Step::RerunCi, Step::RebaseBase, Step::Merge, Step::Close,
    ];
    for step in steps {
        for when in [Behaviour::DieBefore, Behaviour::DieAfter] {
            let r = Rig::new(start(step));
            r.behave(when);
            let dead = r.boot();
            // The panic is swallowed: nothing after the call runs.
            assert!(std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| dead.run())).is_err());
            assert_eq!(r.open_states(), [(step, ActionState::Intent)], "{step:?}");

            r.behave(Behaviour::Normal);
            let alive = r.boot();
            r.advance(60_000);
            alive.run();
            if r.status() != Status::Done {
                r.expect_next_step();
            }
            r.advance(60_000);
            alive.run();
            let count = |r: &Rig| r.performed().iter().filter(|k| k.step == step).count();
            assert_eq!(count(&r), 1, "{step:?}");

            // Every effect asked so far now completes.
            for k in r.performed() {
                finish(k.step, &mut r.world.card.lock().unwrap());
            }
            for _ in 0..20 {
                if r.status() == Status::Done {
                    break;
                }
                r.advance(60_000);
                let before = r.performed().len();
                alive.run();
                if r.status() != Status::Done {
                    r.expect_next_step();
                }
                for k in &r.performed()[before..] {
                    finish(k.step, &mut r.world.card.lock().unwrap());
                }
            }
            r.advance(60_000);
            alive.run(); // settles the last step and lets the card go
            assert_eq!(r.status(), Status::Done, "{step:?}");
            assert!(r.open_states().is_empty());
            assert!(r.ledger(|l| l.card("card-1").unwrap()).is_none());
            assert_eq!(count(&r), 1, "{step:?}");
            let keys = r.performed();
            for (i, k) in keys.iter().enumerate() {
                assert!(!keys[i + 1..].contains(k), "{step:?}: {k:?} twice");
            }
        }
    }
}

#[test]
fn an_accepted_request_the_state_never_shows_is_asked_again_then_handed_to_a_person() {
    let r = Rig::new(start(Step::MeasureChecks));
    r.behave(Behaviour::Silent);
    let p = r.boot();
    p.run();
    p.run();
    assert_eq!(r.world.calls.load(Ordering::SeqCst), 1);
    for _ in 0..5 {
        r.advance(EFFECT_GRACE_MS + 1);
        p.run();
    }
    assert_eq!(r.world.calls.load(Ordering::SeqCst) as i64, MAX_ATTEMPTS);
    assert!(matches!(r.decision(), Decision::Person { .. }));
}

#[test]
fn a_refused_effect_writes_why_and_waits_before_trying_again() {
    let r = Rig::new(start(Step::Merge));
    r.behave(Behaviour::Refuse);
    let p = r.boot();
    p.run();
    assert_eq!(r.decision(), Decision::Wait { reason: "merge failed: push rejected".into(), resume_at: r.now() + MERGE_RETRY_MS, busy: false });
    r.behave(Behaviour::Normal);
    p.run();
    assert!(r.performed().is_empty());
    r.advance(MERGE_RETRY_MS + 1);
    p.run();
    assert_eq!(r.performed().iter().map(|k| k.step).collect::<Vec<_>>(), [Step::Merge]);
}

#[test]
fn a_fact_that_cannot_be_read_gives_no_action_a_reason_and_a_time() {
    let red = |w: &mut CardFacts| w.checks = checks(ChecksState::Fail, Some(C1), 1);
    let mut cases: Vec<CardFacts> = Vec::new();
    for on_red in [true, false] {
        let mut git = card();
        git.branch = Fact::unknown("git did not answer");
        let mut gh = card();
        gh.pr = Fact::unknown("GitHub did not answer");
        if on_red {
            red(&mut git);
            red(&mut gh);
        }
        cases.extend([git, gh]);
    }
    let mut no_checks = card();
    no_checks.checks = Fact::unknown("no answer");
    let mut no_turn = card();
    no_turn.status = Status::Todo;
    no_turn.turn = Fact::unknown("no answer");
    cases.extend([no_checks, no_turn]);
    for case in cases {
        let r = Rig::new(case);
        r.boot().run();
        assert!(r.performed().is_empty());
        match r.decision() {
            Decision::Wait { reason, resume_at, .. } => assert!(reason.starts_with("cannot read") && resume_at > r.now()),
            other => panic!("{other:?}"),
        }
    }
}

#[test]
fn unreadable_after_a_restart_the_open_action_is_kept_not_redone() {
    let r = Rig::new(start(Step::Merge));
    let p = r.boot();
    let key = ActionKey { card_id: "card-1".into(), step: Step::Merge, commit: C1.into(), round: 1 };
    r.ledger(|l| l.claim(&key, r.now()).unwrap());
    r.world.card.lock().unwrap().pr = Fact::unknown("GitHub did not answer");
    p.run();
    assert!(r.performed().is_empty());
    assert_eq!(r.open_states(), [(Step::Merge, ActionState::Intent)]);
    assert!(matches!(r.decision(), Decision::Wait { .. }));
}

struct Hangs;

impl FactsPort for Hangs {
    fn open_cards(&self, _: &str) -> Result<Vec<String>, String> {
        Ok(vec!["card-1".into()])
    }
    fn read(&self, _: &str) -> Result<Option<CardFacts>, String> {
        std::thread::sleep(std::time::Duration::from_secs(2));
        Ok(None)
    }
}

#[test]
fn a_read_that_hangs_is_a_read_that_failed_and_the_resume_time_does_not_slide() {
    let r = Rig::new(card());
    let mut p = r.boot();
    p.facts = Arc::new(Hangs);
    p.read_timeout_ms = 5;
    p.run();
    let first = r.decision();
    assert!(matches!(&first, Decision::Wait { reason, .. } if reason == "cannot read the card: no answer in 5 ms"));
    r.advance(60_000);
    p.run();
    assert_eq!(r.decision(), first);
    assert!(r.performed().is_empty());
}

#[test]
fn every_open_state_has_a_next_step_or_a_reason_with_a_time() {
    for status in [Status::Backlog, Status::Todo, Status::InProgress, Status::Review] {
        for turn in [TurnState::Live, TurnState::None] {
            for merge_approved in [true, false] {
                for commit in [None, Some(C1)] {
                    let mut f = card();
                    f.status = status;
                    f.turn = Fact::Known(turn);
                    f.commit = commit.map(str::to_string);
                    f.policy.merge_approved = merge_approved;
                    match decide(&f, 0) {
                        Decision::None => panic!("nothing next"),
                        Decision::Wait { resume_at, .. } | Decision::Person { resume_at, .. } => assert!(resume_at > 0),
                        Decision::Act { .. } => {}
                    }
                }
            }
        }
    }
    let mut done = card();
    done.status = Status::Done;
    assert_eq!(decide(&done, 0), Decision::None);
    let mut archived = card();
    archived.archived = true;
    assert_eq!(decide(&archived, 0), Decision::None);
}

#[test]
fn only_the_primary_reconciles_and_off_reads_nothing() {
    let r = Rig::new(card());
    let mut p = r.boot();
    p.is_active = Box::new(|| false);
    p.run();
    assert!(r.ledger(|l| l.card("card-1").unwrap()).is_none());
    r.ledger(|l| l.set_mode("p", ReconcilerMode::Off, 0).unwrap());
    let p = r.boot();
    p.run();
    assert!(r.ledger(|l| l.card("card-1").unwrap()).is_none());
    assert!(r.performed().is_empty());
}

#[test]
fn shadow_records_what_today_did_instead_and_a_step_nobody_takes_once() {
    let r = Rig::new(start(Step::Merge));
    r.ledger(|l| l.set_mode("p", ReconcilerMode::Shadow, 0).unwrap());
    let p = r.boot();
    // Green and approved: the reconciler would merge, nobody does.
    p.run();
    r.advance(60_000);
    p.run();
    assert!(r.ledger(|l| l.divergences("p").unwrap()).is_empty());
    r.advance(IDLE_GRACE_MS);
    p.run();
    p.run();
    let logged = r.ledger(|l| l.divergences("p").unwrap());
    assert_eq!(logged.len(), 1);
    let rows: i64 = Connection::open(&r.path).unwrap().query_row("SELECT COUNT(*) FROM reconciler_divergences WHERE card_id = 'card-1'", [], |row| row.get(0)).unwrap();
    assert_eq!(rows, 1);
    assert_eq!((logged[0].divergence.kind, logged[0].divergence.mine.as_str()), (DivergenceKind::TodayIdle, "merge"));
    // Today's code sends the card back.
    r.world.card.lock().unwrap().status = Status::InProgress;
    r.advance(60_000);
    p.run();
    let logged = r.ledger(|l| l.divergences("p").unwrap());
    assert_eq!((logged[0].divergence.kind, logged[0].divergence.today.as_str()), (DivergenceKind::TodayActed, "bounce"));
    assert!(r.performed().is_empty() && r.open_states().is_empty());
}

#[test]
fn a_reviewer_starts_only_on_a_green_pull_request() {
    let decided = |review_ci| {
        let mut facts = card();
        facts.policy.review_required = true;
        facts.review = review(ReviewState::None, None);
        facts.review_ci = review_ci;
        decide(&facts, 0)
    };
    let step = |d: &Decision| match d {
        Decision::Act { step, .. } => Some(*step),
        _ => None,
    };
    assert_eq!(step(&decided(Some(ReviewCi::Go { conflict: false, unit_ran: false }))), Some(Step::Review));
    assert_eq!(step(&decided(Some(ReviewCi::Red { name: "e2e".into() }))), Some(Step::Bounce));
    assert!(matches!(decided(Some(ReviewCi::Waiting { why: "running".into() })), Decision::Wait { .. }));
    assert_eq!(step(&decided(Some(ReviewCi::Expired { why: "stuck".into() }))), None);
}

fn reason_of(d: &Decision) -> &str {
    match d {
        Decision::Act { reason, .. } | Decision::Wait { reason, .. } | Decision::Person { reason, .. } => reason,
        Decision::None => "",
    }
}

fn decided(change: impl FnOnce(&mut CardFacts)) -> Decision {
    let mut f = card();
    change(&mut f);
    decide(&f, 0)
}

/// A decision is a person's, for this reason.
fn persons(d: Decision, why: &str) {
    assert!(matches!(&d, Decision::Person { reason, .. } if reason == why), "{d:?}");
}

#[test]
fn a_step_that_is_a_persons_is_left_to_them() {
    persons(decided(|f| { f.holds.taken = true; f.turn = Fact::Known(TurnState::Live) }), "a person took the card");
    persons(decided(|f| { f.status = Status::Todo; f.policy.owners.work = "person".into() }), "the work is a person's");
    persons(decided(|f| { f.policy.owners.review = "person".into(); f.review = review(ReviewState::None, None) }), "waiting for a person's review");
    // The review a person gave on this very commit is enough.
    assert!(matches!(decided(|f| f.policy.owners.review = "person".into()), Decision::Act { step: Step::Merge, round: 0, .. }));

    let conflicting = |f: &mut CardFacts| f.pr = Fact::Known(PrFact { state: PrState::Open, conflicting: true, behind: false, head: None });
    assert!(matches!(decided(conflicting), Decision::Act { step: Step::Bounce, .. }));
    persons(decided(|f| { conflicting(f); f.policy.owners.conflict = "person".into() }), "the conflict with main is a person's to resolve");
    persons(decided(|f| { conflicting(f); f.conflict_stuck = true }), "the conflict with main is still there after the capped rounds");
}

#[test]
fn a_card_in_progress_with_no_turn_on_purpose_is_never_restarted() {
    let d = decided(|f| { f.status = Status::InProgress; f.holds.handed_over = Some("waiting for a free seat".into()) });
    assert!(matches!(&d, Decision::Wait { reason, .. } if reason == "waiting for a free seat"), "{d:?}");
    assert!(matches!(decided(|f| f.status = Status::InProgress), Decision::Act { step: Step::StartAgent, .. }));
}

#[test]
fn a_landed_commit_does_not_close_a_card_whose_branch_has_another_one_outside() {
    let landed = |outside: Option<&str>| {
        let outside = outside.map(str::to_string);
        decided(|f| f.branch = Fact::Known(BranchFact { exists: true, on_main: true, outside }))
    };
    assert!(matches!(landed(None), Decision::Act { step: Step::Close, .. }));
    persons(landed(Some(C2)), "the branch also has commit bbbbbbbbbb, which is not on main");
}

#[test]
fn a_delivery_without_code_closes_on_its_proof_only() {
    let no_code = |fact: Option<Fact<NoCodeFact>>, open_steps: bool| {
        decided(|f| { f.commit = None; f.no_code = fact; f.holds.open_steps = open_steps })
    };
    let proof = |verdict| Some(Fact::Known(NoCodeFact { verdict, why: "the proof".into() }));
    let closes = no_code(proof(NoCodeVerdict::Close), false);
    assert!(matches!(&closes, Decision::Act { step: Step::Close, commit, reason, .. } if commit.is_empty() && reason == "the proof"), "{closes:?}");
    assert!(matches!(no_code(proof(NoCodeVerdict::Wait), false), Decision::Wait { resume_at: RETRY_DEPENDENCY_MS, .. }));
    persons(no_code(proof(NoCodeVerdict::Person), false), "the proof");
    persons(no_code(proof(NoCodeVerdict::Close), true), "the card still has open steps");
    persons(no_code(None, false), "delivered without a commit: a person closes it");
    assert!(reason_of(&no_code(Some(Fact::unknown("no git")), false)).starts_with("cannot read the delivery without code"));
}

#[test]
fn a_red_of_the_machine_is_rerun_on_the_head_of_the_pull_request_up_to_the_cap() {
    let red = |attempt: i64, now: i64| {
        let mut f = card();
        f.policy.checks_declared = false;
        f.checks = Fact::Known(ChecksFact { attempt, head: Some(C2.into()), failed_at: Some(1_000), why: Some("runner lost".into()), ..ChecksFact::own(ChecksState::FailInfra, Some(C1.into())) });
        decide(&f, now)
    };
    assert!(matches!(red(0, 1_000), Decision::Act { step: Step::RerunCi, commit, round: 0, .. } if commit == C2));
    assert!(matches!(red(1, 1_000), Decision::Wait { resume_at, .. } if resume_at == 1_000 + CI_RETRY_MS));
    assert!(matches!(red(1, 1_000 + CI_RETRY_MS), Decision::Act { step: Step::RerunCi, round: 1, .. }));
    persons(red(MAX_CI_ATTEMPTS, i64::MAX / 2), "CI failed for a machine reason 6 times on this commit: runner lost");
    // Read from the board's own bar, it counts only where the board declares one.
    let own = decided(|f| { f.policy.checks_declared = false; f.checks = checks(ChecksState::FailInfra, Some(C1), 0) });
    assert!(matches!(own, Decision::Act { step: Step::Merge, .. }));
}

#[test]
fn a_running_step_is_not_a_card_standing_still() {
    let r = Rig::new(card());
    r.world.card.lock().unwrap().turn = Fact::Known(TurnState::Live);
    let p = r.boot();
    for _ in 0..4 {
        p.run();
        r.advance(EXPLAIN_AFTER_MS);
    }
    assert!(r.world.explained.lock().unwrap().is_empty());

    // Standing still: said once it has lasted.
    r.world.card.lock().unwrap().holds.taken = true;
    p.run();
    assert!(r.world.explained.lock().unwrap().is_empty());
    r.advance(EXPLAIN_AFTER_MS);
    p.run();
    assert_eq!(r.world.explained.lock().unwrap().iter().map(reason_of).collect::<Vec<_>>(), ["a person took the card"]);
}

#[test]
fn a_land_that_keeps_falling_stops_at_the_cap_until_somebody_asks_again() {
    let r = Rig::new(start(Step::Merge));
    {
        let mut w = r.world.card.lock().unwrap();
        w.policy.land_requested = true;
        w.land_failure = Some("push rejected".into());
    }
    r.behave(Behaviour::Silent);
    let calls = || r.world.calls.load(Ordering::SeqCst) as i64;
    for round in 0..12 {
        // Another work round on the same commit does not start the count again.
        r.world.card.lock().unwrap().round = round;
        r.boot().run();
        r.advance(EFFECT_GRACE_MS + MERGE_RETRY_MS);
    }
    assert_eq!(calls(), MERGE_MAX_ATTEMPTS);
    let why = "merge was tried 6 times with no effect: push rejected";
    assert_eq!(*r.world.given_up.lock().unwrap(), [why]);
    persons(r.decision(), why);

    r.world.card.lock().unwrap().policy.land_requested = true;
    r.advance(60_000);
    r.boot().run();
    assert_eq!(calls(), MERGE_MAX_ATTEMPTS + 1);
}

/// The commit was asked to merge and the card went back to its author: over, but counted.
#[test]
fn a_merge_the_card_moved_away_from_is_dropped_and_still_counted() {
    let r = Rig::new(start(Step::Merge));
    r.behave(Behaviour::Silent);
    let p = r.boot();
    p.run();
    r.world.card.lock().unwrap().status = Status::InProgress;
    r.world.card.lock().unwrap().turn = Fact::Known(TurnState::Live);
    p.run();
    assert!(r.open_states().is_empty());
    let key = ActionKey { card_id: "card-1".into(), step: Step::Merge, commit: C1.into(), round: 0 };
    let row = r.ledger(|l| l.action(&key).unwrap()).unwrap();
    assert_eq!((row.state, row.attempts), (ActionState::Dropped, 1));
}

#[test]
fn a_step_the_port_does_not_take_is_left_to_the_existing_automation() {
    let r = Rig::new(start(Step::Merge));
    r.world.refused.lock().unwrap().push(Step::Merge);
    r.boot().run();
    assert!(r.performed().is_empty() && r.open_states().is_empty());
    assert_eq!(reason_of(&r.decision()), "the next step is merge, left to the existing automation");
}

#[test]
fn ready_pull_requests_keep_the_time_they_were_first_seen_and_go_with_the_switch() {
    let pull = |number| ReadyPull { number, title: "t".into(), url: "u".into(), owner: "someone".into(), next: PullStep::Merge };
    let r = Rig::new(card());
    let listed = |r: &Rig| r.ledger(|l| l.pulls(None).unwrap()).into_iter().map(|p| (p.pull.number, p.since)).collect::<Vec<_>>();
    let first = r.now();
    *r.world.pulls.lock().unwrap() = Some(vec![pull(1), pull(2)]);
    r.boot().run();
    r.advance(60_000);
    *r.world.pulls.lock().unwrap() = Some(vec![pull(1), pull(3)]);
    r.boot().run();
    assert_eq!(listed(&r), [(1, first), (3, first + 60_000)]);
    // Not told is not "none".
    *r.world.pulls.lock().unwrap() = None;
    r.boot().run();
    assert_eq!(listed(&r).len(), 2);
    r.ledger(|l| l.set_mode("p", ReconcilerMode::Off, 0).unwrap());
    assert!(listed(&r).is_empty());
}

#[test]
fn the_pull_requests_to_merge_are_oldest_first_and_carry_their_latest_step() {
    let pull = |number, next| ReadyPull { number, title: "t".into(), url: "u".into(), owner: "ann".into(), next };
    let r = Rig::new(card());
    let listed = || r.ledger(|l| l.pulls(None).unwrap()).into_iter().map(|p| (p.pull.number, p.pull.next, p.since)).collect::<Vec<_>>();
    let first = r.now();
    *r.world.pulls.lock().unwrap() = Some(vec![pull(9, PullStep::Review)]);
    r.boot().run();
    r.advance(60_000);
    *r.world.pulls.lock().unwrap() = Some(vec![pull(3, PullStep::Review), pull(9, PullStep::Merge)]);
    r.boot().run();
    // The oldest first, whatever its number.
    assert_eq!(listed(), [(9, PullStep::Merge, first), (3, PullStep::Review, first + 60_000)]);
}
