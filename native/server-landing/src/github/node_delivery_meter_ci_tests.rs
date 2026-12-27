//! GitHub's CI asked before a place is taken.

use super::*;

/// A GitHub that says what the test wrote, and the wait column of the card.
pub(super) struct Hub {
    ci: Mutex<Result<DeliveryCi, String>>,
    /// What GitHub learns once the branch is pushed.
    on_push: Mutex<Option<DeliveryCi>>,
    wait: Mutex<Option<(String, i64)>>,
    pushes: AtomicUsize,
    asked: AtomicUsize,
}

impl Hub {
    fn new(ci: DeliveryCi) -> Arc<Self> {
        Arc::new(Self {
            ci: Mutex::new(Ok(ci)),
            on_push: Mutex::default(),
            wait: Mutex::default(),
            pushes: AtomicUsize::new(0),
            asked: AtomicUsize::new(0),
        })
    }
    fn says(&self, ci: Result<DeliveryCi, String>) {
        *self.ci.lock().unwrap() = ci;
    }
    fn wait(&self) -> Option<(String, i64)> {
        self.wait.lock().unwrap().clone()
    }
}

pub(super) struct Door(pub Arc<Hub>);

impl CiFirst for Door {
    fn ci(&self, _: &str, _: bool) -> Result<DeliveryCi, String> {
        self.0.asked.fetch_add(1, Ordering::SeqCst);
        self.0.ci.lock().unwrap().clone()
    }
    fn read_wait(&self, _: &str) -> Option<(String, i64)> {
        self.0.wait()
    }
    fn write_wait(&self, _: &str, wait: Option<(&str, i64)>) {
        *self.0.wait.lock().unwrap() = wait.map(|(key, until)| (key.to_owned(), until));
    }
    fn publish(&self, _: &str) -> Result<Option<String>, String> {
        self.0.pushes.fetch_add(1, Ordering::SeqCst);
        if let Some(ci) = self.0.on_push.lock().unwrap().take() {
            self.0.says(Ok(ci));
        }
        Ok(None)
    }
    fn poll(&self) -> Duration {
        Duration::from_millis(5)
    }
}

const CEILING: Option<Duration> = Some(Duration::from_secs(60));

/// Card `a`, in progress, and a GitHub that says `ci` of its commit.
fn delivery(ci: DeliveryCi, max_parallel: usize) -> (Arc<Board>, Arc<Hub>, Arc<NodeDeliveryMeter>) {
    let hub = Hub::new(ci);
    let (board, meter) = meter(
        Board {
            hub: Some(hub.clone()),
            ..Board::default()
        },
        max_parallel,
    );
    board.set("a", "in_progress");
    (board, hub, meter)
}

fn ask(
    meter: &Arc<NodeDeliveryMeter>,
    task_id: &'static str,
    ceiling: Option<Duration>,
) -> std::thread::JoinHandle<BeforeReview> {
    let meter = meter.clone();
    std::thread::spawn(move || meter.measure_before_review(task_id, None, ceiling))
}

/// The only place, held by a card that never ends until the board opens.
fn full(board: &Arc<Board>, meter: &Arc<NodeDeliveryMeter>) -> std::thread::JoinHandle<()> {
    *board.hold.lock().unwrap() = true;
    board.set("other", "review");
    let held = {
        let meter = meter.clone();
        std::thread::spawn(move || meter.measure("other"))
    };
    until(|| meter.is_measuring("other"));
    held
}

#[test]
fn a_verdict_of_github_takes_no_place_and_an_inherited_red_is_no_reason_to_hold_the_card() {
    let red = |red: Option<&str>| DeliveryCi::Red {
        red: red.map(str::to_owned),
        failed: vec!["unit".into()],
    };
    for (ci, answer) in [
        (DeliveryCi::Green, BeforeReview::Pass),
        (red(Some("rossa")), BeforeReview::Red("rossa".into())), // allow-italian: the comment under test
        (red(None), BeforeReview::Pass),
    ] {
        let inherited = ci == red(None);
        let (board, hub, meter) = delivery(ci, 1);
        assert_eq!(meter.measure_before_review("a", None, CEILING), answer);
        assert_eq!((board.count("checkout a"), hub.wait()), (0, None));
        assert_eq!(
            board
                .trace()
                .iter()
                .any(|l| l.contains("ereditato da main")),
            inherited
        ); // allow-italian: the note under test
    }
}

#[test]
fn a_commit_github_does_not_know_is_pushed_once_then_read() {
    let (board, hub, meter) = delivery(DeliveryCi::Unlisted, 1);
    *hub.on_push.lock().unwrap() = Some(DeliveryCi::Green);
    assert_eq!(
        meter.measure_before_review("a", None, CEILING),
        BeforeReview::Pass
    );
    assert_eq!(
        (hub.pushes.load(Ordering::SeqCst), board.count("checkout a")),
        (1, 0)
    );

    // Never listed: a commit with no CI is measured here.
    let (board, hub, meter) = delivery(DeliveryCi::Unlisted, 1);
    assert_eq!(
        meter.measure_before_review("a", None, CEILING),
        BeforeReview::Pass
    );
    assert_eq!(
        (
            hub.pushes.load(Ordering::SeqCst),
            board.count("checkout a"),
            hub.wait()
        ),
        (1, 1, None)
    );
}

#[test]
fn a_running_ci_is_waited_for_over_a_silent_github_and_a_restart_keeps_the_ceiling() {
    let (board, hub, meter) = delivery(DeliveryCi::Running, 1);
    let kept = (":c1".to_owned(), topics_server_core::js::now_ms() + 40_000);
    *hub.wait.lock().unwrap() = Some(kept.clone());
    let waiting = ask(&meter, "a", CEILING);
    until(|| {
        board
            .trace()
            .iter()
            .any(|l| l.contains("CI di GitHub in corso"))
    }); // allow-italian: the note under test
    let asked = hub.asked.load(Ordering::SeqCst);
    hub.says(Err("down".into()));
    until(|| hub.asked.load(Ordering::SeqCst) > asked + 3);
    assert_eq!(
        (hub.wait(), board.count("checkout a"), waiting.is_finished()),
        (Some(kept), 0, false)
    );
    hub.says(Ok(DeliveryCi::Green));
    assert_eq!(waiting.join().unwrap(), BeforeReview::Pass);
}

#[test]
fn past_the_ceiling_the_card_goes_on_and_says_why() {
    let (board, hub, meter) = delivery(DeliveryCi::Running, 1);
    let kept = (":c1".to_owned(), topics_server_core::js::now_ms() - 1);
    *hub.wait.lock().unwrap() = Some(kept.clone());
    assert_eq!(
        meter.measure_before_review("a", None, CEILING),
        BeforeReview::Pass
    );
    assert!(board
        .trace()
        .iter()
        .any(|l| l.contains("oltre il tetto") && l.contains("ancora in corso"))); // allow-italian: the note under test
                                                                                  // The same commit delivered again does not wait again.
    assert_eq!(hub.wait(), Some(kept));

    // No place and no CI: the line has the same ceiling.
    let (board, _, meter) = delivery(DeliveryCi::Absent, 1);
    let held = full(&board, &meter);
    assert_eq!(
        meter.measure_before_review("a", None, Some(Duration::from_millis(60))),
        BeforeReview::Pass
    );
    assert!(board
        .trace()
        .iter()
        .any(|l| l.contains("ricontrollo la CI"))); // allow-italian: the note under test
    assert_eq!(
        (board.count("checkout a"), meter.is_queued("a")),
        (0, false)
    );
    board.open();
    held.join().unwrap();
}

#[test]
fn a_card_in_line_leaves_it_when_github_has_a_verdict_and_so_does_who_joined_it() {
    let (board, hub, meter) = delivery(DeliveryCi::Absent, 1);
    let held = full(&board, &meter);
    let queued = ask(&meter, "a", CEILING);
    until(|| meter.is_queued("a"));
    let joined = ask(&meter, "a", CEILING);
    until(|| {
        board
            .trace()
            .iter()
            .any(|l| l.contains("si unisce a quella"))
    }); // allow-italian: the note under test
    hub.says(Ok(DeliveryCi::Green));
    assert_eq!(
        (queued.join().unwrap(), joined.join().unwrap()),
        (BeforeReview::Pass, BeforeReview::Pass)
    );
    assert_eq!(board.count("checkout a"), 0);
    board.open();
    held.join().unwrap();
    // The line is not stuck behind the turn that left.
    board.set("b", "review");
    meter.measure("b");
    assert_eq!(board.count("land b"), 1);
}

#[test]
fn the_measure_gets_its_own_ceiling_once_and_a_shutdown_gives_no_verdict() {
    let (board, hub, meter) = delivery(DeliveryCi::Absent, 1);
    *board.hold.lock().unwrap() = true;
    let measured = ask(&meter, "a", CEILING);
    until(|| board.count("leg a") == 1);
    let extended = hub.wait().expect("a ceiling");
    assert_eq!(extended.0, ":c1#slot");
    board.stopping.store(true, Ordering::SeqCst);
    board.open();
    assert_eq!(measured.join().unwrap(), BeforeReview::NotMeasured);
    // What a restart finds.
    assert_eq!(hub.wait(), Some(extended));
}

#[test]
fn a_board_with_no_commands_answers_with_its_pull_request() {
    let (board, meter) = meter(
        Board {
            no_checks: true,
            entry: Some("red".into()),
            ..Board::default()
        },
        1,
    );
    board.set("a", "in_progress");
    assert_eq!(
        meter.measure_before_review("a", None, CEILING),
        BeforeReview::Red("red".into())
    );
    assert_eq!(board.count("checkout a"), 0);
}
