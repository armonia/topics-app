use super::*;
use std::path::PathBuf;
use std::process::{Child, Command, Stdio};
use std::sync::atomic::{AtomicBool, Ordering::SeqCst};
use std::sync::{Arc, Mutex};

/// A real process standing for a server.
#[derive(Clone)]
struct Fake {
    child: Arc<Mutex<Child>>,
    closing: Arc<AtomicBool>,
    ready: Arc<AtomicBool>,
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
        let _ = self.child.lock().unwrap().kill();
    }
    fn database_ready(&mut self) -> bool {
        self.ready.load(SeqCst)
    }
    fn closing(&self) -> bool {
        self.closing.load(SeqCst)
    }
}

fn spawn(program: &str, args: &[&str]) -> Fake {
    let child = Command::new(program).args(args).stdin(Stdio::null()).stdout(Stdio::null()).stderr(Stdio::null()).spawn().unwrap();
    Fake { child: Arc::new(Mutex::new(child)), closing: Arc::default(), ready: Arc::default() }
}

fn exits_with(code: i32) -> Fake {
    if cfg!(windows) {
        spawn("cmd", &["/C", &format!("exit {code}")])
    } else {
        spawn("sh", &["-c", &format!("exit {code}")])
    }
}

fn exits_at_once() -> Fake {
    if cfg!(windows) {
        spawn("cmd", &["/C", "exit 3"])
    } else {
        spawn("sh", &["-c", "exit 3"])
    }
}

fn never_answers() -> Fake {
    if cfg!(windows) {
        spawn("ping", &["-n", "60", "127.0.0.1"])
    } else {
        spawn("sleep", &["60"])
    }
}

const SHORT: Limits = Limits {
    prepare: Duration::from_millis(600),
    rust: Duration::from_millis(600),
    bun: Duration::from_millis(600),
    end: Duration::from_secs(10),
    pause: Duration::from_millis(20),
    watch: Duration::from_millis(20),
    misses: 3,
    busy_tries: 2,
    busy_pause: Duration::from_millis(20),
    explain: Duration::from_secs(60),
    restarts: 3,
    window: Duration::from_secs(600),
};

/// What the Rust server of a run does.
#[derive(Clone, Copy)]
struct Scene {
    spawn: fn() -> Fake,
    /// Does it answer the probe?
    answers: bool,
}

const EXITS: Scene = Scene { spawn: exits_at_once, answers: false };
const SILENT: Scene = Scene { spawn: never_answers, answers: false };

/// What a test does to the run from inside: on every event, on the Rust server.
struct Hooks<'a> {
    after: &'a dyn Fn(Event, &mut Fake),
    /// Does the Rust server still answer the probe?
    rust_answers: Arc<AtomicBool>,
    bun_answers: bool,
    /// A Rust server started again answers the probe.
    recovers: bool,
}

struct Run {
    told: Vec<Event>,
    launched: Vec<Program>,
    /// Had the Rust server ended when Bun was started?
    rust_gone_before_bun: Option<bool>,
}

fn run_with(built: Program, rust: Scene, marker: &Path, version: &str, limits: Limits, after: impl Fn(Event, &mut Fake)) -> Run {
    let hooks = Hooks { after: &after, rust_answers: Arc::new(AtomicBool::new(rust.answers)), bun_answers: true, recovers: false };
    run_hooked(built, rust, marker, version, limits, hooks)
}

fn run_hooked(built: Program, rust: Scene, marker: &Path, version: &str, limits: Limits, hooks: Hooks) -> Run {
    let launched = Arc::new(Mutex::new(Vec::new()));
    let gone = Arc::new(Mutex::new(None));
    let first: Arc<Mutex<Option<Fake>>> = Arc::default();
    let bun: Arc<Mutex<Option<Fake>>> = Arc::default();
    let bun_up = Arc::new(AtomicBool::new(false));
    let mut launch = {
        let (launched, gone, first, bun, bun_up) = (launched.clone(), gone.clone(), first.clone(), bun.clone(), bun_up.clone());
        let (answers, recovers) = (hooks.rust_answers.clone(), hooks.recovers);
        move |program| {
            launched.lock().unwrap().push(program);
            let server = if program == Program::Rust {
                if recovers && first.lock().unwrap().is_some() {
                    answers.store(true, SeqCst);
                }
                let server = (rust.spawn)();
                *first.lock().unwrap() = Some(server.clone());
                server
            } else {
                *gone.lock().unwrap() = first.lock().unwrap().as_mut().map(|rust| rust.exit().is_some());
                bun_up.store(true, SeqCst);
                let server = never_answers();
                *bun.lock().unwrap() = Some(server.clone());
                server
            };
            Some(Box::new(server) as Server)
        }
    };
    let probe = || {
        let up = if bun_up.load(SeqCst) { hooks.bun_answers } else { hooks.rust_answers.load(SeqCst) };
        async move { up }
    };
    let mut told = Vec::new();
    let started = begin(built, marker, version, &mut launch).expect("a server");
    let tell = |event| {
        told.push(event);
        if let Some(server) = first.lock().unwrap().as_mut() {
            (hooks.after)(event, server);
        }
    };
    let runtime = tokio::runtime::Builder::new_current_thread().enable_all().build().unwrap();
    runtime.block_on(supervise(started, marker, version, limits, launch, probe, tell));
    for server in [&first, &bun] {
        if let Some(server) = server.lock().unwrap().as_mut() {
            server.kill();
        }
    }
    let launched = launched.lock().unwrap().clone();
    let rust_gone_before_bun = *gone.lock().unwrap();
    Run { told, launched, rust_gone_before_bun }
}

fn run(built: Program, rust: Scene, marker: &Path, version: &str, limits: Limits) -> Run {
    run_with(built, rust, marker, version, limits, |_, _| {})
}

const BACK_TO_BUN: [Event; 2] = [Event::Answered(Program::Bun), Event::FellBack];

fn marker(name: &str) -> PathBuf {
    let path = std::env::temp_dir().join(format!("server-fallback-{name}-{}", std::process::id()));
    let _ = std::fs::remove_file(&path);
    path
}

/// @covers RUSTSRV-13
#[test]
fn a_rust_server_that_exits_gives_way_to_bun_at_once() {
    let marker = marker("exits");
    let limits = Limits { prepare: Duration::from_secs(30), ..SHORT };
    let started = Instant::now();
    let run = run(Program::Rust, EXITS, &marker, "1.0.0", limits);
    assert!(started.elapsed() < Duration::from_secs(15), "it waited for the limit");
    assert_eq!(run.told, BACK_TO_BUN);
    assert_eq!(run.launched, [Program::Rust, Program::Bun]);
    assert_eq!(run.rust_gone_before_bun, Some(true));
    assert_eq!(std::fs::read_to_string(&marker).unwrap(), "1.0.0");
    let _ = std::fs::remove_file(marker);
}

/// @covers RUSTSRV-13
#[test]
fn a_rust_server_that_never_answers_is_closed_before_bun_starts() {
    let marker = marker("silent");
    let run = run(Program::Rust, SILENT, &marker, "1.0.0", SHORT);
    assert_eq!(run.told, BACK_TO_BUN);
    assert_eq!(run.launched, [Program::Rust, Program::Bun]);
    assert_eq!(run.rust_gone_before_bun, Some(true));
    let _ = std::fs::remove_file(marker);
}

/// @covers RUSTSRV-13
#[test]
fn a_rust_server_that_answers_and_then_dies_gives_way_to_bun() {
    let marker = marker("dies");
    let answers = Scene { spawn: never_answers, answers: true };
    let run = run_with(Program::Rust, answers, &marker, "1.0.0", SHORT, |event, rust| {
        if event == Event::Answered(Program::Rust) {
            // A kill of the system, not a stop anybody asked of the server.
            rust.kill();
        }
    });
    assert_eq!(run.told, [Event::Answered(Program::Rust), Event::Answered(Program::Bun), Event::FellBack]);
    assert_eq!(run.launched, [Program::Rust, Program::Bun]);
    assert_eq!(run.rust_gone_before_bun, Some(true));
    assert_eq!(std::fs::read_to_string(&marker).unwrap(), "1.0.0");
    let _ = std::fs::remove_file(marker);
}

/// @covers RUSTSRV-13
#[test]
fn a_server_the_app_closes_itself_is_not_a_failure() {
    let marker = marker("closed");
    let answers = Scene { spawn: never_answers, answers: true };
    let run = run_with(Program::Rust, answers, &marker, "1.0.0", SHORT, |_, rust| {
        rust.closing.store(true, SeqCst);
        rust.kill();
    });
    assert_eq!(run.launched, [Program::Rust]);
    assert!(!marker.exists());
}

/// @covers RUSTSRV-13
#[test]
fn a_rust_server_that_goes_silent_twice_gives_way_to_bun() {
    let marker = marker("hangs");
    let answers = Scene { spawn: never_answers, answers: true };
    let rust_answers = Arc::new(AtomicBool::new(true));
    let still = rust_answers.clone();
    // Alive all along: only the probe stops getting an answer.
    let after = move |event, _: &mut Fake| {
        if event == Event::Answered(Program::Rust) {
            still.store(false, SeqCst);
        }
    };
    let hooks = Hooks { after: &after, rust_answers, bun_answers: true, recovers: true };
    let run = run_hooked(Program::Rust, answers, &marker, "1.0.0", SHORT, hooks);
    let rust = Event::Answered(Program::Rust);
    assert_eq!(run.told, [rust, rust, Event::Answered(Program::Bun), Event::FellBack]);
    assert_eq!(run.launched, [Program::Rust, Program::Rust, Program::Bun]);
    assert_eq!(run.rust_gone_before_bun, Some(true));
    assert_eq!(std::fs::read_to_string(&marker).unwrap(), "1.0.0");
    let _ = std::fs::remove_file(marker);
}

/// @covers RUSTSRV-13
#[test]
fn a_rust_server_that_goes_silent_once_is_started_again() {
    let marker = marker("hangs-once");
    let answers = Scene { spawn: never_answers, answers: true };
    let rust_answers = Arc::new(AtomicBool::new(true));
    let still = rust_answers.clone();
    let seen = AtomicBool::new(false);
    let after = move |event, rust: &mut Fake| {
        if event == Event::Answered(Program::Rust) {
            if seen.swap(true, SeqCst) {
                rust.closing.store(true, SeqCst);
                rust.kill();
            } else {
                still.store(false, SeqCst);
            }
        }
    };
    let hooks = Hooks { after: &after, rust_answers, bun_answers: true, recovers: true };
    let run = run_hooked(Program::Rust, answers, &marker, "1.0.0", SHORT, hooks);
    assert_eq!(run.launched, [Program::Rust, Program::Rust]);
    assert!(!marker.exists());
}

/// A server that answers a stop it was asked for with code 0.
fn traps_the_stop() -> Fake {
    if cfg!(windows) {
        // Windows has no signal to trap: it ends with code 0 on its own.
        ends_later(0)
    } else {
        spawn("sh", &["-c", "sleep 60 & trap 'kill $!; exit 0' TERM; wait"])
    }
}

/// @covers RUSTSRV-13
#[test]
fn a_stop_that_was_asked_for_is_not_undone() {
    let marker = marker("stopped");
    let seen = AtomicBool::new(false);
    let answers = Scene { spawn: traps_the_stop, answers: true };
    let run = run_with(Program::Rust, answers, &marker, "1.0.0", SHORT, move |_, rust| {
        // Started again, against the stop: close it so the run ends.
        if seen.swap(true, SeqCst) {
            rust.closing.store(true, SeqCst);
            rust.kill();
            return;
        }
        #[cfg(unix)]
        {
            // Time for the trap to be in place.
            std::thread::sleep(Duration::from_millis(300));
            let pid = rust.child.lock().unwrap().id().to_string();
            assert!(Command::new("kill").args(["-TERM", &pid]).status().unwrap().success());
        }
        #[cfg(not(unix))]
        let _ = rust;
    });
    assert_eq!(run.launched, [Program::Rust]);
    assert!(!marker.exists());
}

/// @covers RUSTSRV-13
#[test]
fn a_stop_during_the_start_is_not_a_failure() {
    let marker = marker("stopped-early");
    let stops = Scene { spawn: || exits_with(0), answers: false };
    let run = run(Program::Rust, stops, &marker, "1.0.0", SHORT);
    assert_eq!(run.launched, [Program::Rust]);
    assert_eq!(run.told, []);
    assert!(!marker.exists());
}

/// @covers RUSTSRV-13
#[test]
fn restarts_without_end_give_way_to_bun() {
    let marker = marker("restarts");
    let again = Scene { spawn: || exits_with(RESTART_ASKED), answers: false };
    let run = run(Program::Rust, again, &marker, "1.0.0", SHORT);
    assert_eq!(run.launched, [Program::Rust, Program::Rust, Program::Rust, Program::Rust, Program::Bun]);
    assert_eq!(run.told, BACK_TO_BUN);
    let _ = std::fs::remove_file(marker);
}

/// @covers RUSTSRV-13
#[test]
fn a_long_start_is_explained() {
    let marker = marker("preparing");
    let limits = Limits { explain: Duration::from_millis(100), ..SHORT };
    let run = run(Program::Rust, SILENT, &marker, "1.0.0", limits);
    assert_eq!(run.told, [Event::Preparing, Event::Answered(Program::Bun), Event::FellBack]);
    let _ = std::fs::remove_file(marker);
}

/// @covers RUSTSRV-13
#[test]
fn with_no_bun_to_go_back_to_the_person_is_told() {
    let marker = marker("stranded");
    let mut launch = |program| (program == Program::Rust).then(|| Box::new(exits_at_once()) as Server);
    let started = begin(Program::Rust, &marker, "1.0.0", &mut launch).expect("a server");
    let mut told = Vec::new();
    let runtime = tokio::runtime::Builder::new_current_thread().enable_all().build().unwrap();
    runtime.block_on(supervise(started, &marker, "1.0.0", SHORT, launch, || async { false }, |event| told.push(event)));
    assert_eq!(told, [Event::Stranded]);
    let _ = std::fs::remove_file(marker);
}

/// Answers, then ends with `code` after half a second.
fn ends_later(code: i32) -> Fake {
    if cfg!(windows) {
        spawn("cmd", &["/C", &format!("ping -n 2 127.0.0.1 >nul & exit {code}")])
    } else {
        spawn("sh", &["-c", &format!("sleep 0.5; exit {code}")])
    }
}

/// @covers RUSTSRV-13
#[test]
fn a_restart_that_was_asked_for_starts_the_rust_server_again() {
    let marker = marker("restart");
    let starts = Arc::new(AtomicBool::new(false));
    let answers = Scene { spawn: || ends_later(RESTART_ASKED), answers: true };
    // The second start stays up until the app closes it.
    let after = move |event, rust: &mut Fake| {
        if event == Event::Answered(Program::Rust) && starts.swap(true, SeqCst) {
            rust.closing.store(true, SeqCst);
            rust.kill();
        }
    };
    let run = run_with(Program::Rust, answers, &marker, "1.0.0", SHORT, after);
    assert_eq!(run.launched, [Program::Rust, Program::Rust]);
    assert_eq!(run.told, [Event::Answered(Program::Rust); 2]);
    assert!(!marker.exists());
}

/// @covers RUSTSRV-13
#[test]
fn a_server_stopped_by_the_system_is_neither_a_failure_nor_a_restart() {
    let marker = marker("signalled");
    let answers = Scene { spawn: never_answers, answers: true };
    let run = run_with(Program::Rust, answers, &marker, "1.0.0", SHORT, |_, rust| {
        #[cfg(unix)]
        {
            let pid = rust.child.lock().unwrap().id().to_string();
            assert!(Command::new("kill").args(["-TERM", &pid]).status().unwrap().success());
        }
        // Windows has no signal: the quit of the app stands for it.
        #[cfg(not(unix))]
        {
            rust.closing.store(true, SeqCst);
            rust.kill();
        }
    });
    assert_eq!(run.launched, [Program::Rust]);
    assert!(!marker.exists());
}

/// @covers RUSTSRV-13
#[test]
fn the_way_back_is_not_announced_before_bun_answers() {
    let marker = marker("mute-bun");
    let limits = Limits { prepare: Duration::from_millis(600), ..SHORT };
    let hooks = Hooks { after: &|_, _| {}, rust_answers: Arc::default(), bun_answers: false, recovers: false };
    let run = run_hooked(Program::Rust, EXITS, &marker, "1.0.0", limits, hooks);
    assert_eq!(run.launched, [Program::Rust, Program::Bun]);
    // Said instead: nobody answers.
    assert_eq!(run.told, [Event::Stranded]);
    let _ = std::fs::remove_file(marker);
}

/// @covers RUSTSRV-13
#[test]
fn a_lock_held_by_another_server_never_leads_to_bun() {
    let marker = marker("busy");
    let held = Scene { spawn: || exits_with(LOCK_HELD), answers: false };
    let run = run(Program::Rust, held, &marker, "1.0.0", SHORT);
    assert_eq!(run.launched, [Program::Rust; 3]);
    assert_eq!(run.told, [Event::Busy; 3]);
    assert!(!marker.exists());
}

/// @covers RUSTSRV-13
#[test]
fn the_wait_for_the_answer_starts_when_the_database_is_ready() {
    let marker = marker("ready");
    let limits = Limits { prepare: Duration::from_secs(30), rust: Duration::from_millis(200), ..SHORT };
    let ready = Scene {
        spawn: || {
            let server = never_answers();
            let ready = server.ready.clone();
            std::thread::spawn(move || {
                std::thread::sleep(Duration::from_millis(400));
                ready.store(true, SeqCst);
            });
            server
        },
        answers: false,
    };
    let started = Instant::now();
    let run = run(Program::Rust, ready, &marker, "1.0.0", limits);
    assert!(started.elapsed() >= Duration::from_millis(600), "the limit counted from the start");
    assert!(started.elapsed() < Duration::from_secs(15), "it waited for the longer limit");
    assert_eq!(run.told, BACK_TO_BUN);
    // A loaded machine gets a second start before Bun.
    assert_eq!(run.launched, [Program::Rust, Program::Rust, Program::Bun]);
    let _ = std::fs::remove_file(marker);
}

/// @covers RUSTSRV-13
#[test]
fn a_larger_database_gets_more_time() {
    let dir = std::env::temp_dir().join(format!("server-fallback-size-{}", std::process::id()));
    std::fs::create_dir_all(&dir).unwrap();
    assert_eq!(prepare_limit(&dir), LIMITS.prepare);
    std::fs::File::create(dir.join("topics.db")).unwrap().set_len(200 * 1024 * 1024).unwrap();
    assert_eq!(prepare_limit(&dir), LIMITS.prepare + Duration::from_secs(100));
    let _ = std::fs::remove_dir_all(dir);
}

/// @covers RUSTSRV-13
#[test]
fn the_way_back_is_remembered_until_another_version_is_installed() {
    let marker = marker("remembered");
    std::fs::write(&marker, "1.0.0").unwrap();
    let again = run(Program::Rust, EXITS, &marker, "1.0.0", SHORT);
    assert_eq!(again.launched, [Program::Bun]);
    assert_eq!(again.told, BACK_TO_BUN);
    assert_eq!(run(Program::Rust, EXITS, &marker, "1.0.1", SHORT).launched, [Program::Rust, Program::Bun]);
    let _ = std::fs::remove_file(marker);
}

/// @covers RUSTSRV-13
#[test]
fn a_build_with_bun_starts_bun_alone() {
    let marker = marker("bun");
    let run = run(Program::Bun, EXITS, &marker, "1.0.0", SHORT);
    assert_eq!(run.launched, [Program::Bun]);
    assert_eq!(run.told, [Event::Answered(Program::Bun)]);
    assert!(!marker.exists());
}

/// @covers RUSTSRV-13
#[test]
fn with_nothing_to_start_the_caller_is_told() {
    let marker = marker("none");
    assert!(begin(Program::Bun, &marker, "1.0.0", &mut |_| None).is_none());
    let mut asked = Vec::new();
    assert!(begin(Program::Rust, &marker, "1.0.0", &mut |program| {
        asked.push(program);
        None
    })
    .is_none());
    assert_eq!(asked, [Program::Rust, Program::Bun]);
    let _ = std::fs::remove_file(marker);
}
