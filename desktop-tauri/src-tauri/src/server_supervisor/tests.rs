use super::*;
use std::collections::VecDeque;
use std::process::{Child, Command, Stdio};
use std::sync::atomic::{AtomicBool, Ordering::SeqCst};
use std::sync::{Arc, Mutex};

/// A real process standing for a server.
#[derive(Clone)]
struct Fake {
    child: Arc<Mutex<Child>>,
    ready: Arc<AtomicBool>,
    /// Ignores `kill`, like a process the system cannot end.
    deaf: Arc<AtomicBool>,
}

impl Running for Fake {
    fn exit(&mut self) -> Option<Exit> {
        let status = self.child.lock().unwrap().try_wait().unwrap()?;
        #[cfg(unix)]
        let signal = std::os::unix::process::ExitStatusExt::signal(&status);
        #[cfg(not(unix))]
        let signal = None;
        Some(Exit { code: status.code(), signal })
    }
    fn kill(&mut self) {
        if !self.deaf.load(SeqCst) {
            let _ = self.child.lock().unwrap().kill();
        }
    }
    fn database_ready(&mut self) -> bool {
        self.ready.load(SeqCst)
    }
}

fn spawn(program: &str, args: &[&str]) -> Fake {
    let child = Command::new(program).args(args).stdin(Stdio::null()).stdout(Stdio::null()).stderr(Stdio::null()).spawn().unwrap();
    Fake { child: Arc::new(Mutex::new(child)), ready: Arc::default(), deaf: Arc::default() }
}

fn exits_with(code: i32) -> Fake {
    if cfg!(windows) {
        spawn("cmd", &["/C", &format!("exit {code}")])
    } else {
        spawn("sh", &["-c", &format!("exit {code}")])
    }
}

fn never_ends() -> Fake {
    if cfg!(windows) {
        spawn("ping", &["-n", "60", "127.0.0.1"])
    } else {
        spawn("sleep", &["60"])
    }
}

/// Ends with `code` after half a second, a whole one on Windows: two pings are a second apart.
fn ends_later(code: i32) -> Fake {
    if cfg!(windows) {
        spawn("cmd", &["/C", &format!("ping -n 2 127.0.0.1 >nul & exit {code}")])
    } else {
        spawn("sh", &["-c", &format!("sleep 0.5; exit {code}")])
    }
}

const SHORT: Limits = Limits {
    prepare: Duration::from_millis(600),
    answer: Duration::from_millis(600),
    end: Duration::from_secs(10),
    pause: Duration::from_millis(20),
    restart_pause: Duration::from_millis(5),
    watch: Duration::from_millis(20),
    misses: 3,
    busy_tries: 2,
    busy_pause: Duration::from_millis(20),
    explain: Duration::from_secs(60),
    restarts: 5,
    healthy: Duration::from_secs(600),
};

/// What one launch gives. The last one of a list repeats.
#[derive(Clone, Copy)]
enum Start {
    /// The spawn itself fails.
    Nothing,
    /// Ends at once with code 3.
    Crashes,
    Code(i32),
    /// Runs and never answers.
    Silent,
    /// Runs and answers.
    Good,
    /// Answers, then ends with this code.
    Answers(i32),
}

/// A test's hand in the run: called on every event.
struct World {
    servers: Mutex<Vec<Fake>>,
    answers: AtomicBool,
    closing: AtomicBool,
}

impl World {
    fn last(&self) -> Fake {
        self.servers.lock().unwrap().last().expect("a server").clone()
    }
    /// As the exit of the app does it.
    fn close(&self) {
        self.closing.store(true, SeqCst);
        if let Some(server) = self.servers.lock().unwrap().last_mut() {
            server.kill();
        }
    }
}

struct Run {
    told: Vec<Event>,
    launched: usize,
    /// The notice at each wait for the person.
    waits: Vec<serde_json::Value>,
    /// Was every earlier server gone at every launch?
    one_at_a_time: bool,
}

/// `presses`: how many times the person presses «Retry» before giving up.
fn run_with(script: &[Start], limits: Limits, presses: usize, after: impl Fn(Event, &World, &Control)) -> Run {
    let control = Control::new();
    let world = World { servers: Mutex::default(), answers: AtomicBool::new(false), closing: AtomicBool::new(false) };
    let mut script: VecDeque<Start> = script.iter().copied().collect();
    let mut launched = 0;
    let mut one_at_a_time = true;
    let mut told = Vec::new();
    let waits = Mutex::new(Vec::new());
    let mut left = presses;
    let launch = || {
        launched += 1;
        one_at_a_time &= world.servers.lock().unwrap().iter_mut().all(|server| server.exit().is_some());
        let start = if script.len() > 1 { script.pop_front().unwrap() } else { script[0] };
        world.answers.store(matches!(start, Start::Good | Start::Answers(_)), SeqCst);
        let server = match start {
            Start::Nothing => return None,
            Start::Crashes => exits_with(3),
            Start::Code(code) => exits_with(code),
            Start::Silent | Start::Good => never_ends(),
            Start::Answers(code) => ends_later(code),
        };
        world.servers.lock().unwrap().push(server.clone());
        Some(Box::new(server) as Server)
    };
    let probe = || {
        let up = world.answers.load(SeqCst);
        async move { up }
    };
    let tell = |event| {
        told.push(event);
        after(event, &world, &control);
    };
    let retried = || {
        waits.lock().unwrap().push(control.answer());
        let press = left > 0;
        if press {
            left -= 1;
            assert!(control.retry(), "the press was not taken");
        }
        let control = &control;
        async move {
            if press {
                control.retried(Duration::from_millis(5)).await;
            }
            press
        }
    };
    let runtime = tokio::runtime::Builder::new_current_thread().enable_all().build().unwrap();
    runtime.block_on(supervise(&control, limits, || world.closing.load(SeqCst), launch, probe, tell, retried));
    for server in world.servers.lock().unwrap().iter_mut() {
        server.deaf.store(false, SeqCst);
        server.kill();
    }
    Run { told, launched, waits: waits.into_inner().unwrap(), one_at_a_time }
}

fn run(script: &[Start], presses: usize) -> Run {
    run_with(script, SHORT, presses, |_, _, _| {})
}

fn down() -> serde_json::Value {
    serde_json::json!({ "state": "down", "retry": true })
}

/// @covers RUSTSRV-13
#[test]
fn a_server_that_crashes_is_started_again_five_times_and_then_the_person_is_told() {
    let run = run(&[Start::Crashes], 0);
    assert_eq!(run.launched, 6);
    assert_eq!(run.told, [Event::Stranded]);
    assert_eq!(run.waits, [down()]);
}

/// @covers RUSTSRV-13
#[test]
fn a_spawn_that_fails_counts_like_a_crash() {
    let run = run(&[Start::Nothing], 0);
    assert_eq!(run.launched, 6);
    assert_eq!(run.told, [Event::Stranded]);
}

/// @covers RUSTSRV-13
#[test]
fn a_server_that_never_answers_counts_and_is_ended_before_the_next_one() {
    let run = run(&[Start::Silent], 0);
    assert_eq!(run.launched, 6);
    assert_eq!(run.told, [Event::Stranded]);
    assert!(run.one_at_a_time);
}

/// @covers RUSTSRV-13
#[test]
fn a_server_that_goes_silent_after_answering_is_replaced() {
    let seen = AtomicBool::new(false);
    let run = run_with(&[Start::Good], SHORT, 0, |event, world, _| {
        if event != Event::Answered {
            return;
        }
        // Alive all along: only the probe stops getting an answer.
        if seen.swap(true, SeqCst) {
            world.close();
        } else {
            world.answers.store(false, SeqCst);
        }
    });
    assert_eq!(run.launched, 2);
    assert!(run.one_at_a_time);
    assert!(run.waits.is_empty());
}

/// @covers RUSTSRV-13
#[test]
fn retry_opens_a_fresh_round_of_five() {
    let run = run(&[Start::Crashes], 1);
    assert_eq!(run.launched, 12);
    assert_eq!(run.told, [Event::Stranded, Event::Stranded]);
    assert_eq!(run.waits, [down(), down()]);
}

/// @covers RUSTSRV-13
#[test]
fn a_server_that_starts_after_retry_takes_the_notice_away() {
    let mut script = [Start::Crashes; 7];
    script[6] = Start::Good;
    let seen = Mutex::new(Vec::new());
    let run = run_with(&script, SHORT, 1, |event, world, control| {
        if event == Event::Answered {
            seen.lock().unwrap().push(control.answer());
            world.close();
        }
    });
    assert_eq!(run.launched, 7);
    assert_eq!(run.told, [Event::Stranded, Event::Answered]);
    assert_eq!(seen.into_inner().unwrap(), [serde_json::json!({ "state": null, "retry": false })]);
}

/// @covers RUSTSRV-13
#[test]
fn retry_does_nothing_unless_it_is_waited_for() {
    let control = Control::new();
    assert!(!control.retry());
    control.open_wait();
    assert!(control.retry());
    assert!(!control.retry(), "a second press would open a second round");
}

/// @covers RUSTSRV-13
#[test]
fn failures_far_apart_still_end_in_retry_when_the_server_was_never_healthy_long_enough() {
    // Each server answers for less than the healthy time, and they fail further apart than a
    // fifth of it: a count over a sliding window never reaches five.
    let limits = Limits { healthy: Duration::from_secs(2), ..SHORT };
    let answered = Mutex::new(0);
    let run = run_with(&[Start::Answers(3)], limits, 0, |event, world, _| {
        if event != Event::Answered {
            return;
        }
        let mut answered = answered.lock().unwrap();
        *answered += 1;
        // A bound, so that a count that never gets there ends the test too.
        if *answered == 12 {
            world.close();
        }
    });
    assert_eq!(run.launched, 6);
    assert_eq!(run.waits, [down()]);
}

/// @covers RUSTSRV-13
#[test]
fn a_long_healthy_stretch_starts_the_count_over() {
    let limits = Limits { restarts: 1, healthy: Duration::from_millis(100), ..SHORT };
    let answered = Mutex::new(0);
    let run = run_with(&[Start::Good], limits, 0, |event, world, _| {
        if event != Event::Answered {
            return;
        }
        let mut answered = answered.lock().unwrap();
        *answered += 1;
        if *answered == 4 {
            world.close();
            return;
        }
        std::thread::sleep(Duration::from_millis(150));
        world.last().kill();
    });
    assert_eq!(run.launched, 4);
    assert!(run.waits.is_empty());
}

/// @covers RUSTSRV-13
#[test]
fn a_server_that_will_not_end_is_never_joined_by_a_second_one() {
    let limits = Limits { end: Duration::from_millis(100), ..SHORT };
    let run = run_with(&[Start::Good], limits, 1, |event, world, _| {
        if event == Event::Answered {
            world.last().deaf.store(true, SeqCst);
            world.answers.store(false, SeqCst);
        }
    });
    // Not even «Retry» starts another one.
    assert_eq!(run.launched, 1);
    assert_eq!(run.told, [Event::Answered, Event::Stranded, Event::Stranded]);
}

/// @covers RUSTSRV-13
#[test]
fn a_server_the_app_closes_itself_is_not_a_failure() {
    let run = run_with(&[Start::Good], SHORT, 0, |_, world, _| world.close());
    assert_eq!(run.launched, 1);
    assert!(run.waits.is_empty());
}

/// @covers RUSTSRV-13
#[test]
fn a_stop_during_the_start_is_not_a_failure() {
    let run = run(&[Start::Code(0)], 0);
    assert_eq!(run.launched, 1);
    assert!(run.told.is_empty());
    assert!(run.waits.is_empty());
}

/// @covers RUSTSRV-13
#[cfg(unix)]
#[test]
fn a_server_stopped_by_the_system_is_neither_a_failure_nor_a_restart() {
    let run = run_with(&[Start::Good], SHORT, 0, |_, world, _| {
        let pid = world.last().child.lock().unwrap().id().to_string();
        assert!(Command::new("kill").args(["-TERM", &pid]).status().unwrap().success());
    });
    assert_eq!(run.launched, 1);
    assert!(run.waits.is_empty());
}

/// @covers RUSTSRV-13
#[test]
fn a_restart_that_was_asked_for_starts_the_server_again() {
    let answered = AtomicBool::new(false);
    let script = [Start::Answers(RESTART_ASKED), Start::Good];
    // The second start stays up until the app closes it.
    let run = run_with(&script, SHORT, 0, |event, world, _| {
        if event == Event::Answered && answered.swap(true, SeqCst) {
            world.close();
        }
    });
    assert_eq!(run.launched, 2);
    assert_eq!(run.told, [Event::Answered; 2]);
    assert!(run.waits.is_empty());
}

/// @covers RUSTSRV-13
#[test]
fn a_lock_held_by_another_server_is_tried_again_outside_the_restart_limit() {
    let limits = Limits { busy_tries: 7, ..SHORT };
    let run = run_with(&[Start::Code(LOCK_HELD)], limits, 0, |_, _, _| {});
    assert_eq!(run.launched, 8);
    assert_eq!(run.told, [Event::Busy; 8]);
    assert_eq!(run.waits, [serde_json::json!({ "state": "busy", "retry": true })]);
}

/// @covers RUSTSRV-13
#[test]
fn a_long_start_is_explained() {
    let limits = Limits { explain: Duration::from_millis(100), restarts: 0, ..SHORT };
    let run = run_with(&[Start::Silent], limits, 0, |_, _, _| {});
    assert_eq!(run.told, [Event::Preparing, Event::Stranded]);
}

/// @covers RUSTSRV-13
#[test]
fn the_wait_for_the_answer_starts_when_the_database_is_ready() {
    let control = Control::new();
    let limits = Limits { prepare: Duration::from_secs(30), answer: Duration::from_millis(200), restarts: 0, ..SHORT };
    let launch = || {
        let server = never_ends();
        let ready = server.ready.clone();
        std::thread::spawn(move || {
            std::thread::sleep(Duration::from_millis(400));
            ready.store(true, SeqCst);
        });
        Some(Box::new(server) as Server)
    };
    let started = Instant::now();
    let runtime = tokio::runtime::Builder::new_current_thread().enable_all().build().unwrap();
    runtime.block_on(supervise(&control, limits, || false, launch, || async { false }, |_| {}, || async { false }));
    assert!(started.elapsed() >= Duration::from_millis(600), "the limit counted from the start");
    assert!(started.elapsed() < Duration::from_secs(15), "it waited for the longer limit");
}

/// @covers RUSTSRV-13
#[test]
fn a_larger_database_gets_more_time() {
    let dir = std::env::temp_dir().join(format!("server-supervisor-size-{}", std::process::id()));
    std::fs::create_dir_all(&dir).unwrap();
    assert_eq!(prepare_limit(&dir), LIMITS.prepare);
    std::fs::File::create(dir.join("topics.db")).unwrap().set_len(200 * 1024 * 1024).unwrap();
    assert_eq!(prepare_limit(&dir), LIMITS.prepare + Duration::from_secs(100));
    let _ = std::fs::remove_dir_all(dir);
}
