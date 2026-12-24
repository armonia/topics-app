//! The reconciler's core against a simulated world and a real database file: a
//! restart in the middle of every step, and facts that cannot be read
//! (`tests/unit/reconciler-pass.test.ts`).
//! @covers KANBAN-RECON-01, KANBAN-RECON-02

use std::collections::HashSet;
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, AtomicI64, AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use topics_server_core::rusqlite::{self, Connection};

use super::*;

const C1: &str = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
const C2: &str = "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";
const SCHEMA: &str = include_str!("../../../../server/db/migrations/20261223100000-reconciler.sql");

fn checks(state: ChecksState, commit: Option<&str>, attempt: i64) -> Fact<ChecksFact> {
    Ok(ChecksFact { state, commit: commit.map(Into::into), attempt })
}
fn review(state: ReviewState, commit: Option<&str>) -> Fact<ReviewFact> {
    Ok(ReviewFact { state, commit: commit.map(Into::into) })
}
fn pr(state: PrState, behind: bool) -> Fact<PrFact> {
    Ok(PrFact { state, conflicting: false, behind })
}
fn on_main(on_main: bool) -> Fact<BranchFact> {
    Ok(BranchFact { exists: true, on_main })
}

fn card() -> CardFacts {
    CardFacts {
        card_id: "card-1".into(),
        project_id: "p".into(),
        status: "review".into(),
        archived: false,
        round: 1,
        commit: Some(C1.into()),
        holds: Holds::default(),
        policy: Policy { dispatch_on: true, checks_declared: true, review_required: true, merge_approved: true },
        turn_live: Ok(false),
        machine_block: Ok(None),
        quota_spent_until: Ok(None),
        branch: on_main(false),
        pr: pr(PrState::Open, false),
        checks: checks(ChecksState::Pass, Some(C1), 1),
        review: review(ReviewState::Pass, Some(C1)),
        land_queued: Ok(false),
    }
}

/// The state each step starts from.
fn start_of(step: Step) -> CardFacts {
    let mut w = card();
    match step {
        Step::StartAgent => {
            w.status = "todo".into();
            w.commit = None;
            w.round = 0;
        }
        Step::MeasureChecks => w.checks = checks(ChecksState::Unmeasured, None, 0),
        Step::Review => w.review = review(ReviewState::None, None),
        Step::Bounce => w.checks = checks(ChecksState::Fail, Some(C1), 1),
        Step::RerunCi => w.checks = checks(ChecksState::FailInfra, Some(C1), 1),
        Step::RebaseBase => w.pr = pr(PrState::Open, true),
        Step::Merge => {}
        Step::Close => w.branch = on_main(true),
    }
    w
}

/// What requesting a step changes.
fn effect(step: Step, w: &mut CardFacts) {
    match step {
        Step::StartAgent => {
            w.status = "in_progress".into();
            w.turn_live = Ok(true);
        }
        Step::MeasureChecks => w.checks = checks(ChecksState::Running, Some(C1), 1),
        Step::Review => w.review = review(ReviewState::Running, Some(C1)),
        Step::Bounce => {
            w.status = "in_progress".into();
            w.round += 1;
            w.turn_live = Ok(true);
        }
        Step::RerunCi => w.checks = checks(ChecksState::Running, Some(C1), 2),
        Step::RebaseBase => {
            w.commit = Some(C2.into());
            w.pr = pr(PrState::Open, false);
            w.checks = checks(ChecksState::Pass, Some(C2), 1);
            w.review = review(ReviewState::Pass, Some(C2));
        }
        Step::Merge => w.land_queued = Ok(true),
        Step::Close => w.status = "done".into(),
    }
}

/// How it finishes later.
fn finish(step: Step, w: &mut CardFacts) {
    match step {
        Step::StartAgent => {
            w.status = "review".into();
            w.turn_live = Ok(false);
            w.round = 1;
            w.commit = Some(C1.into());
        }
        Step::MeasureChecks => w.checks = checks(ChecksState::Pass, Some(C1), 1),
        Step::Review => w.review = review(ReviewState::Pass, Some(C1)),
        Step::Bounce => {
            w.status = "review".into();
            w.turn_live = Ok(false);
            w.commit = Some(C2.into());
            w.checks = checks(ChecksState::Pass, Some(C2), 1);
            w.review = review(ReviewState::Pass, Some(C2));
        }
        Step::RerunCi => w.checks = checks(ChecksState::Pass, Some(C1), 2),
        Step::RebaseBase | Step::Close => {}
        Step::Merge => {
            w.land_queued = Ok(false);
            w.branch = on_main(true);
        }
    }
}

struct File(Mutex<Connection>);

impl Store for File {
    fn with<T: Send + 'static>(&self, work: impl FnOnce(&Ledger) -> rusqlite::Result<T> + Send + 'static) -> Result<T, String> {
        let db = self.0.lock().unwrap_or_else(|p| p.into_inner());
        work(&Ledger(&db)).map_err(|e| e.to_string())
    }
}

#[derive(Clone, Copy, PartialEq)]
enum Perform {
    Normal,
    Nothing,
    Refuse,
    DieBefore,
    DieAfter,
}

struct World {
    facts: Mutex<CardFacts>,
    performed: Mutex<Vec<ActionKey>>,
    perform: Mutex<Perform>,
    calls: AtomicUsize,
    reads: AtomicUsize,
    hang: AtomicBool,
}

struct Sim(Arc<World>);

impl Facts for Sim {
    fn open_cards(&self, _: &str) -> Result<Vec<String>, String> {
        let w = self.0.facts.lock().unwrap();
        Ok(if w.status == "done" { vec![] } else { vec![w.card_id.clone()] })
    }
    fn read(&self, _: &str) -> Result<Option<CardFacts>, String> {
        self.0.reads.fetch_add(1, Ordering::SeqCst);
        if self.0.hang.load(Ordering::SeqCst) {
            std::thread::sleep(Duration::from_secs(2));
        }
        Ok(Some(self.0.facts.lock().unwrap().clone()))
    }
}

impl Effects for Sim {
    fn perform(&self, key: &ActionKey, _: &str) -> Result<(), String> {
        let how = *self.0.perform.lock().unwrap();
        self.0.calls.fetch_add(1, Ordering::SeqCst);
        match how {
            Perform::Nothing => return Ok(()),
            Perform::Refuse => return Err("push rejected".into()),
            // The process dies inside the call: nothing after it runs.
            Perform::DieBefore => panic!("died"),
            Perform::Normal | Perform::DieAfter => {}
        }
        effect(key.step, &mut self.0.facts.lock().unwrap());
        self.0.performed.lock().unwrap().push(key.clone());
        if how == Perform::DieAfter {
            panic!("died");
        }
        Ok(())
    }
}

struct Rig {
    world: Arc<World>,
    clock: Arc<AtomicI64>,
    path: PathBuf,
}

impl Drop for Rig {
    fn drop(&mut self) {
        let _ = std::fs::remove_file(&self.path);
    }
}

impl Rig {
    fn new(initial: CardFacts) -> Rig {
        static SEQ: AtomicUsize = AtomicUsize::new(0);
        let n = SEQ.fetch_add(1, Ordering::SeqCst);
        let path = std::env::temp_dir().join(format!("reconciler-{}-{n}.sqlite", std::process::id()));
        let _ = std::fs::remove_file(&path);
        let db = Connection::open(&path).unwrap();
        db.execute_batch(SCHEMA).unwrap();
        Ledger(&db).set_mode("p", Mode::On, 0).unwrap();
        let world = World {
            facts: Mutex::new(initial),
            performed: Mutex::new(vec![]),
            perform: Mutex::new(Perform::Normal),
            calls: AtomicUsize::new(0),
            reads: AtomicUsize::new(0),
            hang: AtomicBool::new(false),
        };
        Rig { world: Arc::new(world), clock: Arc::new(AtomicI64::new(1_000_000)), path }
    }

    /// A new process: new database handle, new pass. Only the file and the world survive.
    fn boot(&self) -> Pass<File> {
        let clock = self.clock.clone();
        Pass {
            store: File(Mutex::new(Connection::open(&self.path).unwrap())),
            facts: Arc::new(Sim(self.world.clone())),
            effects: Some(Arc::new(Sim(self.world.clone()))),
            is_active: Box::new(|| true),
            now: Box::new(move || clock.load(Ordering::SeqCst)),
            log: Box::new(|_| {}),
            read_timeout: Duration::from_secs(5),
            running: Mutex::new(()),
        }
    }

    fn tick(&self, ms: i64) -> i64 {
        self.clock.fetch_add(ms, Ordering::SeqCst) + ms
    }
    fn now(&self) -> i64 {
        self.clock.load(Ordering::SeqCst)
    }
    fn set(&self, how: Perform) {
        *self.world.perform.lock().unwrap() = how;
    }
    fn performed(&self) -> Vec<ActionKey> {
        self.world.performed.lock().unwrap().clone()
    }
    fn done(&self) -> bool {
        self.world.facts.lock().unwrap().status == "done"
    }
}

fn record(p: &Pass<File>) -> Option<CardRecord> {
    p.store.with(|l| l.card("card-1")).unwrap()
}
fn open(p: &Pass<File>) -> Vec<(Step, ActionState)> {
    p.store.with(|l| l.open_actions("card-1")).unwrap().into_iter().map(|a| (a.key.step, a.state)).collect()
}

/// Every open card must have something next: a step, or a reason with a time to look again.
fn expect_next_step(p: &Pass<File>, now: i64) {
    match record(p).expect("a record").decision {
        Decision::Act { .. } => {}
        Decision::Wait { reason, resume_at } | Decision::Person { reason, resume_at } => {
            assert!(!reason.is_empty() && resume_at > now);
        }
        Decision::None => panic!("no next step"),
    }
}

#[test]
fn a_restart_in_the_middle_of_each_step() {
    for step in Step::ALL {
        for when in [Perform::DieBefore, Perform::DieAfter] {
            let r = Rig::new(start_of(step));
            r.set(when);
            let dead = r.boot();
            assert!(std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| dead.run())).is_err());
            assert_eq!(open(&dead), vec![(step, ActionState::Intent)]);

            r.set(Perform::Normal);
            let alive = r.boot();
            r.tick(60_000);
            alive.run();
            if !r.done() {
                expect_next_step(&alive, r.now());
            }
            r.tick(60_000);
            alive.run();
            let count = |r: &Rig| r.performed().iter().filter(|k| k.step == step).count();
            assert_eq!(count(&r), 1, "{step:?}");

            // Every effect asked so far now completes, then the card is driven to done.
            for k in r.performed() {
                finish(k.step, &mut r.world.facts.lock().unwrap());
            }
            for _ in 0..20 {
                if r.done() {
                    break;
                }
                r.tick(60_000);
                let before = r.performed().len();
                alive.run();
                if !r.done() {
                    expect_next_step(&alive, r.now());
                }
                for k in &r.performed()[before..] {
                    finish(k.step, &mut r.world.facts.lock().unwrap());
                }
            }
            r.tick(60_000);
            alive.run(); // settles the last step and lets the card go
            assert!(r.done(), "{step:?}");
            assert!(open(&alive).is_empty());
            assert!(record(&alive).is_none());
            let keys: Vec<String> = r.performed().iter().map(|k| format!("{}/{}/{}", k.step.as_str(), k.commit, k.round)).collect();
            assert_eq!(keys.len(), keys.iter().collect::<HashSet<_>>().len());
            assert_eq!(count(&r), 1, "{step:?}");
        }
    }
}

#[test]
fn an_accepted_request_the_state_never_shows_is_asked_again_then_handed_to_a_person() {
    let r = Rig::new(start_of(Step::MeasureChecks));
    r.set(Perform::Nothing);
    let p = r.boot();
    p.run();
    p.run();
    assert_eq!(r.world.calls.load(Ordering::SeqCst), 1);
    for _ in 0..5 {
        r.tick(EFFECT_GRACE_MS + 1);
        p.run();
    }
    assert_eq!(r.world.calls.load(Ordering::SeqCst) as i64, MAX_ATTEMPTS);
    assert_eq!(record(&p).unwrap().decision.kind(), "person");
}

#[test]
fn a_refused_effect_writes_why_and_waits_before_trying_again() {
    let r = Rig::new(start_of(Step::Merge));
    r.set(Perform::Refuse);
    let p = r.boot();
    p.run();
    assert_eq!(
        record(&p).unwrap().decision,
        Decision::Wait { reason: "merge failed: push rejected".into(), resume_at: r.now() + FAILED_RETRY_MS }
    );
    r.set(Perform::Normal);
    p.run();
    assert!(r.performed().is_empty());
    r.tick(FAILED_RETRY_MS + 1);
    p.run();
    assert_eq!(r.performed().iter().map(|k| k.step).collect::<Vec<_>>(), vec![Step::Merge]);
}

#[test]
fn a_fact_that_cannot_be_read_stops_every_action() {
    let red = || checks(ChecksState::Fail, Some(C1), 1);
    let cases: Vec<CardFacts> = vec![
        CardFacts { checks: red(), branch: Err("git did not answer".into()), ..card() },
        CardFacts { checks: red(), pr: Err("GitHub did not answer".into()), ..card() },
        CardFacts { branch: Err("git did not answer".into()), ..card() },
        CardFacts { pr: Err("GitHub did not answer".into()), ..card() },
        CardFacts { checks: Err("no answer".into()), ..card() },
        CardFacts { status: "todo".into(), turn_live: Err("no answer".into()), ..card() },
    ];
    for facts in cases {
        let r = Rig::new(facts);
        let p = r.boot();
        p.run();
        assert!(r.performed().is_empty());
        let Decision::Wait { reason, resume_at } = record(&p).unwrap().decision else { panic!("not a wait") };
        assert!(reason.starts_with("cannot read") && resume_at > r.now(), "{reason}");
    }
}

#[test]
fn unreadable_after_a_restart_the_open_action_is_kept() {
    let r = Rig::new(start_of(Step::Merge));
    let p = r.boot();
    let key = ActionKey { card_id: "card-1".into(), step: Step::Merge, commit: C1.into(), round: 1 };
    let now = r.now();
    p.store.with(move |l| l.claim(&key, now)).unwrap();
    r.world.facts.lock().unwrap().pr = Err("GitHub did not answer".into());
    p.run();
    assert!(r.performed().is_empty());
    assert_eq!(open(&p), vec![(Step::Merge, ActionState::Intent)]);
    assert_eq!(record(&p).unwrap().decision.kind(), "wait");
}

#[test]
fn a_read_that_hangs_is_a_read_that_failed_and_the_resume_time_does_not_slide() {
    let r = Rig::new(card());
    r.world.hang.store(true, Ordering::SeqCst);
    let mut p = r.boot();
    p.read_timeout = Duration::from_millis(5);
    p.run();
    let first = record(&p).unwrap().decision;
    assert!(matches!(&first, Decision::Wait { reason, .. } if reason == "cannot read the card: no answer in 5 ms"));
    r.tick(60_000);
    p.run();
    assert_eq!(record(&p).unwrap().decision, first);
    assert!(r.performed().is_empty());
}

#[test]
fn every_open_state_has_a_next_step_or_a_reason_with_a_time() {
    for status in ["backlog", "todo", "in_progress", "review"] {
        for turn in [true, false] {
            for approved in [true, false] {
                for commit in [None, Some(C1)] {
                    let mut f = CardFacts { status: status.into(), turn_live: Ok(turn), commit: commit.map(Into::into), ..card() };
                    f.policy.merge_approved = approved;
                    match decide(&f, 0) {
                        Decision::None => panic!("open card with nothing next"),
                        Decision::Wait { resume_at, .. } | Decision::Person { resume_at, .. } => assert!(resume_at > 0),
                        Decision::Act { .. } => {}
                    }
                }
            }
        }
    }
    assert_eq!(decide(&CardFacts { status: "done".into(), ..card() }, 0), Decision::None);
    assert_eq!(decide(&CardFacts { archived: true, ..card() }, 0), Decision::None);
}

#[test]
fn only_the_primary_reconciles_and_off_reads_nothing() {
    let r = Rig::new(card());
    let mut p = r.boot();
    p.is_active = Box::new(|| false);
    p.run();
    assert_eq!(r.world.reads.load(Ordering::SeqCst), 0);
    p.is_active = Box::new(|| true);
    p.store.with(|l| l.set_mode("p", Mode::Off, 0)).unwrap();
    p.run();
    assert_eq!(r.world.reads.load(Ordering::SeqCst), 0);
    assert!(record(&p).is_none());
}

#[test]
fn read_only_records_what_todays_code_did_instead() {
    let mut facts = card();
    facts.policy.merge_approved = false;
    let r = Rig::new(facts);
    let p = r.boot();
    p.store.with(|l| l.set_mode("p", Mode::Shadow, 0)).unwrap();
    p.run();
    {
        let mut w = r.world.facts.lock().unwrap();
        w.status = "in_progress".into();
    }
    r.tick(60_000);
    p.run();
    let seen = p.store.with(|l| l.divergences("p", 200)).unwrap();
    assert_eq!(seen.len(), 1);
    let d = &seen[0].divergence;
    assert_eq!((d.kind.as_str(), d.mine.as_str(), d.today.as_str()), ("today_acted", "person", "bounce"));
    assert!(r.performed().is_empty());
}

#[test]
fn a_step_nobody_takes_is_recorded_once_after_the_slowest_sweep() {
    let r = Rig::new(start_of(Step::Close));
    let p = r.boot();
    p.store.with(|l| l.set_mode("p", Mode::Shadow, 0)).unwrap();
    let seen = |p: &Pass<File>| p.store.with(|l| l.divergences("p", 200)).unwrap();
    p.run();
    r.tick(60_000);
    p.run();
    assert!(seen(&p).is_empty());
    r.tick(IDLE_GRACE_MS);
    p.run();
    p.run();
    let all = seen(&p);
    assert_eq!(all.len(), 1);
    assert_eq!((all[0].divergence.kind.as_str(), all[0].divergence.mine.as_str()), ("today_idle", "close"));
    r.world.facts.lock().unwrap().status = "done".into();
    p.run();
    assert!(record(&p).is_none());
}
