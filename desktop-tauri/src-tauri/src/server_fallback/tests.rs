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
    busy_tries: 2,
    busy_pause: Duration::from_millis(20),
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

struct Run {
    told: Vec<Event>,
    launched: Vec<Program>,
    /// Had the Rust server ended when Bun was started?
    rust_gone_before_bun: Option<bool>,
}

/// Bun always answers the probe; `after` runs on every event, on the Rust server.
fn run_with(built: Program, rust: Scene, marker: &Path, version: &str, limits: Limits, after: impl Fn(Event, &mut Fake)) -> Run {
    let launched = Arc::new(Mutex::new(Vec::new()));
    let gone = Arc::new(Mutex::new(None));
    let first: Arc<Mutex<Option<Fake>>> = Arc::default();
    let bun: Arc<Mutex<Option<Fake>>> = Arc::default();
    let bun_up = Arc::new(AtomicBool::new(false));
    let mut launch = {
        let (launched, gone, first, bun, bun_up) = (launched.clone(), gone.clone(), first.clone(), bun.clone(), bun_up.clone());
        move |program| {
            launched.lock().unwrap().push(program);
            let server = if program == Program::Rust {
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
        let up = bun_up.load(SeqCst) || rust.answers;
        async move { up }
    };
    let mut told = Vec::new();
    let started = begin(built, marker, version, &mut launch).expect("a server");
    let tell = |event| {
        told.push(event);
        if let Some(server) = first.lock().unwrap().as_mut() {
            after(event, server);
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

const BACK_TO_BUN: [Event; 2] = [Event::FellBack, Event::Answered(Program::Bun)];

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
    assert_eq!(run.told, [Event::Answered(Program::Rust), Event::FellBack, Event::Answered(Program::Bun)]);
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
fn a_server_that_was_asked_to_stop_is_not_a_failure() {
    let marker = marker("asked");
    let answers = Scene { spawn: || spawn(if cfg!(windows) { "cmd" } else { "sh" }, &[if cfg!(windows) { "/C" } else { "-c" }, if cfg!(windows) { "ping -n 2 127.0.0.1 >nul & exit 0" } else { "sleep 0.5; exit 0" }]), answers: true };
    let run = run(Program::Rust, answers, &marker, "1.0.0", SHORT);
    assert_eq!(run.launched, [Program::Rust]);
    assert_eq!(run.told, [Event::Answered(Program::Rust)]);
    assert!(!marker.exists());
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
