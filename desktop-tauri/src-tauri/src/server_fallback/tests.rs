use super::*;
use std::path::PathBuf;
use std::process::{Child, Command, Stdio};
use std::sync::{Arc, Mutex};

/// A real process standing for a server.
#[derive(Clone)]
struct Fake(Arc<Mutex<Child>>);

impl Running for Fake {
    fn has_exited(&mut self) -> bool {
        self.0.lock().unwrap().try_wait().unwrap().is_some()
    }
    fn kill(&mut self) {
        let _ = self.0.lock().unwrap().kill();
    }
}

fn spawn(program: &str, args: &[&str]) -> Fake {
    let child = Command::new(program).args(args).stdin(Stdio::null()).stdout(Stdio::null()).stderr(Stdio::null()).spawn().unwrap();
    Fake(Arc::new(Mutex::new(child)))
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
    rust: Duration::from_millis(600),
    bun: Duration::from_millis(600),
    end: Duration::from_secs(10),
    pause: Duration::from_millis(20),
};

struct Run {
    answered: Option<Program>,
    launched: Vec<Program>,
    /// Had the Rust server ended when Bun was started?
    rust_gone_before_bun: Option<bool>,
}

/// Only Bun ever answers the probe.
fn run(built: Program, rust: fn() -> Fake, marker: &Path, version: &str, limits: Limits) -> Run {
    let launched = Arc::new(Mutex::new(Vec::new()));
    let gone = Arc::new(Mutex::new(None));
    let mut first: Option<Fake> = None;
    let mut bun: Option<Fake> = None;
    let bun_up = Arc::new(std::sync::atomic::AtomicBool::new(false));
    let launch = {
        let (launched, gone, bun_up) = (launched.clone(), gone.clone(), bun_up.clone());
        let (first, bun) = (&mut first, &mut bun);
        move |program| {
            launched.lock().unwrap().push(program);
            let server = if program == Program::Rust {
                let server = rust();
                *first = Some(server.clone());
                server
            } else {
                *gone.lock().unwrap() = first.as_mut().map(|rust| rust.has_exited());
                bun_up.store(true, std::sync::atomic::Ordering::SeqCst);
                let server = never_answers();
                *bun = Some(server.clone());
                server
            };
            Some(Box::new(server) as Box<dyn Running + Send>)
        }
    };
    let probe = || {
        let up = bun_up.load(std::sync::atomic::Ordering::SeqCst);
        async move { up }
    };
    let runtime = tokio::runtime::Builder::new_current_thread().enable_all().build().unwrap();
    let answered = runtime.block_on(start(built, marker, version, limits, launch, probe));
    for server in [first.as_mut(), bun.as_mut()].into_iter().flatten() {
        server.kill();
    }
    let launched = launched.lock().unwrap().clone();
    let rust_gone_before_bun = *gone.lock().unwrap();
    Run { answered, launched, rust_gone_before_bun }
}

fn marker(name: &str) -> PathBuf {
    let path = std::env::temp_dir().join(format!("server-fallback-{name}-{}", std::process::id()));
    let _ = std::fs::remove_file(&path);
    path
}

/// @covers RUSTSRV-13
#[test]
fn a_rust_server_that_exits_gives_way_to_bun_at_once() {
    let marker = marker("exits");
    let limits = Limits { rust: Duration::from_secs(30), ..SHORT };
    let started = Instant::now();
    let run = run(Program::Rust, exits_at_once, &marker, "1.0.0", limits);
    assert!(started.elapsed() < Duration::from_secs(15), "it waited for the limit");
    assert_eq!(run.answered, Some(Program::Bun));
    assert_eq!(run.launched, [Program::Rust, Program::Bun]);
    assert_eq!(run.rust_gone_before_bun, Some(true));
    assert_eq!(std::fs::read_to_string(&marker).unwrap(), "1.0.0");
    let _ = std::fs::remove_file(marker);
}

/// @covers RUSTSRV-13
#[test]
fn a_rust_server_that_never_answers_is_closed_before_bun_starts() {
    let marker = marker("silent");
    let run = run(Program::Rust, never_answers, &marker, "1.0.0", SHORT);
    assert_eq!(run.answered, Some(Program::Bun));
    assert_eq!(run.launched, [Program::Rust, Program::Bun]);
    assert_eq!(run.rust_gone_before_bun, Some(true));
    let _ = std::fs::remove_file(marker);
}

/// @covers RUSTSRV-13
#[test]
fn the_way_back_is_remembered_until_another_version_is_installed() {
    let marker = marker("remembered");
    std::fs::write(&marker, "1.0.0").unwrap();
    assert_eq!(run(Program::Rust, exits_at_once, &marker, "1.0.0", SHORT).launched, [Program::Bun]);
    assert_eq!(run(Program::Rust, exits_at_once, &marker, "1.0.1", SHORT).launched, [Program::Rust, Program::Bun]);
    let _ = std::fs::remove_file(marker);
}

/// @covers RUSTSRV-13
#[test]
fn a_build_with_bun_starts_bun_alone() {
    let marker = marker("bun");
    let run = run(Program::Bun, exits_at_once, &marker, "1.0.0", SHORT);
    assert_eq!(run.launched, [Program::Bun]);
    assert!(!marker.exists());
}
