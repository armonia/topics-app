use super::*;
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};

#[path = "node_delivery_meter_ci_tests.rs"]
mod ci_first;

/// A board whose gate answers when the test says so.
#[derive(Default)]
struct Board {
    status: Mutex<HashMap<String, String>>,
    /// Cards whose leg goes on: any other settles at once.
    pending: Mutex<HashMap<String, bool>>,
    gone: AtomicUsize,
    hold: Mutex<bool>,
    let_go: Condvar,
    no_checkout: bool,
    red: Option<String>,
    no_checks: bool,
    /// The red of the pull request CI.
    entry: Option<String>,
    hub: Option<Arc<ci_first::Hub>>,
    stopping: AtomicBool,
    trace: Mutex<Vec<String>>,
}

struct Tree(Arc<Board>, String);

impl NodeDeliveryCheckout for Tree {
    fn cwd(&self) -> String {
        "/wt".into()
    }
    fn head(&self) -> Option<String> {
        Some("c1".into())
    }
    fn reattach(&self, _: &str) -> Option<bool> {
        Some(false)
    }
    fn release(&self) {
        self.0.say(format!("release {}", self.1));
    }
}

struct Ports(Arc<Board>);

impl Board {
    fn say(&self, line: impl Into<String>) {
        self.trace.lock().unwrap().push(line.into());
    }
    fn set(&self, task_id: &str, status: &str) {
        self.status
            .lock()
            .unwrap()
            .insert(task_id.into(), status.into());
    }
    fn trace(&self) -> Vec<String> {
        self.trace.lock().unwrap().clone()
    }
    fn count(&self, line: &str) -> usize {
        self.trace().iter().filter(|l| l.as_str() == line).count()
    }
    fn open(&self) {
        *self.hold.lock().unwrap() = false;
        self.let_go.notify_all();
    }
}

impl MeterPorts for Ports {
    fn card(&self, task_id: &str) -> Option<MeteredCard> {
        let status = self.0.status.lock().unwrap().get(task_id)?.clone();
        Some(MeteredCard {
            status,
            project_id: "p".into(),
            delivery_branch: Some("b".into()),
            delivery_commit: Some("c1".into()),
            ..Default::default()
        })
    }
    fn has_declared_checks(&self, _: &str) -> bool {
        !self.0.no_checks
    }
    fn entry_ci(&self, _: &str) -> Result<Option<String>, String> {
        Ok(self.0.entry.clone())
    }
    fn ci_first(&self) -> Option<Arc<dyn CiFirst>> {
        self.0
            .hub
            .clone()
            .map(|hub| Arc::new(ci_first::Door(hub)) as Arc<dyn CiFirst>)
    }
    fn stopping(&self) -> bool {
        self.0.stopping.load(Ordering::SeqCst)
    }
    fn checkout(&self, task_id: &str) -> Result<Option<Arc<dyn NodeDeliveryCheckout>>, String> {
        self.0.say(format!("checkout {task_id}"));
        Ok((!self.0.no_checkout).then(|| {
            Arc::new(Tree(self.0.clone(), task_id.into())) as Arc<dyn NodeDeliveryCheckout>
        }))
    }
    fn run_gate(
        &self,
        task_id: &str,
        _: &str,
        _: Duration,
        at: CheckoutAt,
    ) -> Result<bool, String> {
        self.0.say(format!("leg {task_id}"));
        at(Some("realigned-commit"));
        let mut hold = self.0.hold.lock().unwrap();
        while *hold {
            hold = self.0.let_go.wait(hold).unwrap();
        }
        Ok(self
            .0
            .pending
            .lock()
            .unwrap()
            .get(task_id)
            .copied()
            .unwrap_or(false))
    }
    fn cancel_gate(&self, task_id: &str) -> Result<(), String> {
        self.0.say(format!("cancel {task_id}"));
        Ok(())
    }
    fn recapture(&self, _: &str) -> Result<(), String> {
        Ok(())
    }
    fn try_land(&self, _: &str, task_id: &str) -> Result<(), String> {
        self.0.say(format!("land {task_id}"));
        Ok(())
    }
    fn note(&self, task_id: &str, text: &str) {
        self.0.say(format!("note {task_id} {text}"));
    }
    fn red_comment(&self, _: &str) -> Result<Option<String>, String> {
        Ok(self.0.red.clone())
    }
    fn log(&self, _: &str) {}
    fn exists(&self, _: &str) -> bool {
        self.0
            .gone
            .fetch_update(Ordering::SeqCst, Ordering::SeqCst, |n| n.checked_sub(1))
            .is_err()
    }
}

fn meter(board: Board, max_parallel: usize) -> (Arc<Board>, Arc<NodeDeliveryMeter>) {
    let board = Arc::new(board);
    let limits = MeterLimits {
        leg: Duration::from_millis(1),
        max_legs: 50,
        max_parallel,
    };
    (
        board.clone(),
        Arc::new(NodeDeliveryMeter::new(Arc::new(Ports(board)), limits)),
    )
}

fn until(what: impl Fn() -> bool) {
    for _ in 0..5_000 {
        if what() {
            return;
        }
        std::thread::sleep(Duration::from_millis(1));
    }
    panic!("never happened");
}

#[test]
fn a_red_bar_goes_to_the_agent_and_never_to_the_land() {
    let (board, meter) = meter(
        Board {
            red: Some("red".into()),
            ..Board::default()
        },
        1,
    );
    board.set("a", "in_progress");
    assert_eq!(
        meter.measure_before_review("a", None, None),
        BeforeReview::Red("red".into())
    );
    assert_eq!(board.count("land a"), 0);
}

#[test]
fn a_card_out_of_review_is_left_alone_and_one_with_no_checkout_is_never_landed() {
    let (board, meter) = meter(
        Board {
            no_checkout: true,
            ..Board::default()
        },
        1,
    );
    board.set("a", "todo");
    meter.measure("a");
    assert!(board.trace().is_empty());
    board.set("a", "review");
    meter.measure("a");
    assert_eq!(
        board.trace(),
        ["checkout a", "note a nessun checkout su cui misurare"]
    ); // allow-italian: the note under test
}

#[test]
fn a_checkout_gone_under_the_measure_is_redone_before_any_leg() {
    let (board, meter) = meter(
        Board {
            gone: AtomicUsize::new(1),
            ..Board::default()
        },
        1,
    );
    board.set("a", "review");
    meter.measure("a");
    let trace: Vec<_> = board
        .trace()
        .into_iter()
        .filter(|l| !l.starts_with("note"))
        .collect();
    assert_eq!(
        trace,
        ["checkout a", "checkout a", "leg a", "release a", "land a"]
    );
}

#[test]
fn a_card_that_leaves_its_delivery_ends_its_run_before_its_checkout_and_is_not_landed() {
    let (board, meter) = meter(Board::default(), 1);
    board.pending.lock().unwrap().insert("a".into(), true);
    *board.hold.lock().unwrap() = true;
    board.set("a", "review");
    let running = {
        let meter = meter.clone();
        std::thread::spawn(move || meter.measure("a"))
    };
    until(|| board.count("leg a") == 1);
    board.set("a", "todo");
    board.open();
    running.join().unwrap();
    let trace = board.trace();
    let at = |what: &str| trace.iter().position(|l| l == what);
    assert!(at("cancel a") < at("release a"));
    assert_eq!((board.count("leg a"), at("land a")), (2, None));
    // A stuck move is said once, not at every leg.
    assert_eq!(trace.iter().filter(|l| l.starts_with("note")).count(), 1);
}

#[test]
fn past_the_cap_a_card_queues_and_a_second_request_joins_it() {
    let (board, meter) = meter(
        Board {
            red: Some("red".into()),
            ..Board::default()
        },
        1,
    );
    *board.hold.lock().unwrap() = true;
    board.set("a", "review");
    board.set("b", "in_progress");
    let fired = Arc::new(AtomicUsize::new(0));
    let first = {
        let meter = meter.clone();
        std::thread::spawn(move || meter.measure("a"))
    };
    until(|| meter.is_measuring("a"));
    let ask = || {
        let (meter, fired) = (meter.clone(), fired.clone());
        std::thread::spawn(move || {
            meter.measure_before_review(
                "b",
                Some(Box::new(move || {
                    fired.fetch_add(1, Ordering::SeqCst);
                })),
                None,
            )
        })
    };
    let queued = ask();
    until(|| meter.is_queued("b"));
    let joined = ask();
    until(|| board.trace().iter().any(|l| l.starts_with("note b")));
    assert!(!meter.is_measuring("b"));
    assert_eq!(fired.load(Ordering::SeqCst), 0);
    board.open();
    first.join().unwrap();
    assert_eq!(queued.join().unwrap(), BeforeReview::Red("red".into()));
    assert_eq!(joined.join().unwrap(), BeforeReview::Red("red".into()));
    assert_eq!(
        (board.count("checkout b"), fired.load(Ordering::SeqCst)),
        (1, 2)
    );
}

#[test]
fn a_delivery_waits_for_the_running_measure_but_not_past_its_ceiling() {
    let (board, meter) = meter(Board::default(), 1);
    *board.hold.lock().unwrap() = true;
    board.set("a", "review");
    let running = {
        let meter = meter.clone();
        std::thread::spawn(move || meter.measure("a"))
    };
    until(|| meter.is_measuring("a"));
    assert_eq!(
        meter.measure_before_review("a", None, Some(Duration::from_millis(5))),
        BeforeReview::NotMeasured
    );
    let waiting = {
        let meter = meter.clone();
        std::thread::spawn(move || meter.measure_before_review("a", None, None))
    };
    std::thread::sleep(Duration::from_millis(10));
    assert!(!waiting.is_finished());
    board.open();
    running.join().unwrap();
    assert_eq!(waiting.join().unwrap(), BeforeReview::Pass);
    assert_eq!(board.count("checkout a"), 2);
}
