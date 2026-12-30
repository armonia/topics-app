//! Which server the app starts, and the one way back to Bun.
//!
//! A build with the Rust server carries the Bun server too. If the Rust one does
//! not start or dies later, the shell waits until it is gone, starts Bun, once,
//! and remembers that for this version of the app. One that stops answering is
//! closed and started again first, and gives way to Bun if it does it again. A
//! server ended by a quit, an update, a signal or code 0 was stopped on purpose,
//! and one that ends with `RESTART_ASKED` is started again, a few times at most.

use std::collections::VecDeque;
use std::future::Future;
use std::path::Path;
use std::sync::atomic::{AtomicU8, Ordering};
use std::time::{Duration, Instant};

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum Program {
    Bun,
    Rust,
}

impl Program {
    /// Its name among the sidecars of the bundle.
    pub(crate) fn sidecar(self) -> &'static str {
        match self {
            Program::Bun => "topics-server",
            Program::Rust => "topics-server-rust",
        }
    }
}

/// What the Rust server ends with when another server holds the data
/// (`server-rs/src/boot.rs`, the same number).
pub(crate) const LOCK_HELD: i32 = 75;

/// What the Rust server ends with when a restart was asked of it
/// (`server-rs/src/boot.rs`, the same number). Code 0 is a stop.
pub(crate) const RESTART_ASKED: i32 = 76;

/// The line the Rust server prints once the copy and the migrations of the
/// database are done (`server-rs/src/solo.rs`, the same words).
pub(crate) const DATABASE_READY: &str = "[solo] database ready";

/// How a server ended.
#[derive(Debug, Clone, Copy, Default)]
pub(crate) struct Exit {
    pub(crate) code: Option<i32>,
    pub(crate) signal: Option<i32>,
}

impl Exit {
    /// Ended on purpose: code 0, which is how the server answers a stop it was
    /// asked for, HUP, INT, TERM and what Windows gives a process at logoff.
    fn stopped_on_purpose(self) -> bool {
        const WINDOWS_LOGOFF: [i32; 2] = [0x4001_0004, 0xC000_013A_u32 as i32];
        matches!(self.signal, Some(1 | 2 | 15)) || self.code.is_some_and(|code| code == 0 || WINDOWS_LOGOFF.contains(&code))
    }
}

/// A server the shell started.
pub(crate) trait Running {
    /// `None` while it runs.
    fn exit(&mut self) -> Option<Exit>;
    /// Asks the system to end it: `exit` says when it has.
    fn kill(&mut self);
    /// Has it said `DATABASE_READY`?
    fn database_ready(&mut self) -> bool;
    /// Is the app itself closing it, for a quit or an update?
    fn closing(&self) -> bool;
}

pub(crate) type Server = Box<dyn Running + Send>;

#[derive(Clone, Copy)]
pub(crate) struct Limits {
    /// Until the Rust server says the database is ready (see `prepare_limit`).
    pub(crate) prepare: Duration,
    /// From there to its first answer.
    pub(crate) rust: Duration,
    pub(crate) bun: Duration,
    pub(crate) end: Duration,
    pub(crate) pause: Duration,
    /// Between two looks at a server that has answered.
    pub(crate) watch: Duration,
    /// How many looks in a row with no answer make it a server that hangs.
    pub(crate) misses: u32,
    /// How many times to try again while another server holds the data.
    pub(crate) busy_tries: u32,
    pub(crate) busy_pause: Duration,
    /// How long a start may go without the database before the person is told.
    pub(crate) explain: Duration,
    /// How many restarts it may ask for within `window`.
    pub(crate) restarts: usize,
    /// Also how long a hang is remembered: a second one inside it gives up.
    pub(crate) window: Duration,
}

pub(crate) const LIMITS: Limits = Limits {
    prepare: Duration::from_secs(600),
    rust: Duration::from_secs(90),
    bun: Duration::from_secs(20),
    end: Duration::from_secs(30),
    pause: Duration::from_millis(300),
    watch: Duration::from_secs(5),
    misses: 12,
    busy_tries: 12,
    busy_pause: Duration::from_secs(5),
    explain: Duration::from_secs(30),
    restarts: 3,
    window: Duration::from_secs(600),
};

/// The time for the copy and the migrations grows with the database: ten
/// minutes, and one second more for every 2 MB.
pub(crate) fn prepare_limit(data_dir: &Path) -> Duration {
    let size: u64 = ["topics.db", "topics.db-wal"]
        .iter()
        .filter_map(|name| std::fs::metadata(data_dir.join(name)).ok())
        .map(|file| file.len())
        .sum();
    LIMITS.prepare + Duration::from_secs(size / (2 * 1024 * 1024))
}

/// The file that remembers the way back, beside the data of the server.
pub(crate) const MARKER: &str = "server-fallback";

/// What the person has to be told, read by the `server_notice` command.
static NOTICE: AtomicU8 = AtomicU8::new(0);
const NOTICES: [Option<&str>; 5] = [None, Some("bun"), Some("busy"), Some("preparing"), Some("down")];

/// `{ state }`: `"bun"` after the way back, `"busy"` while another server holds
/// the data, `"preparing"` during a long start, `"down"` when no server could be
/// started, `null` otherwise.
#[tauri::command]
pub(crate) fn server_notice() -> serde_json::Value {
    serde_json::json!({ "state": NOTICES[usize::from(NOTICE.load(Ordering::SeqCst))] })
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum Event {
    /// The server gave its first answer.
    Answered(Program),
    FellBack,
    Busy,
    /// A start is taking long.
    Preparing,
    /// No server is there to answer.
    Stranded,
}

/// What the app does with an event, beside telling the person.
pub(crate) fn note(event: Event) {
    let state = match event {
        Event::Answered(Program::Rust) => 0,
        Event::Answered(Program::Bun) => return,
        Event::FellBack => 1,
        Event::Busy => 2,
        Event::Preparing => 3,
        Event::Stranded => 4,
    };
    NOTICE.store(state, Ordering::SeqCst);
}

/// The server to start first: what the build carries, unless this version of the
/// app already gave up on it. A new version tries again.
fn first_choice(built: Program, marker: &Path, version: &str) -> Program {
    let gave_up = std::fs::read_to_string(marker).is_ok_and(|said| said.trim() == version);
    if gave_up {
        Program::Bun
    } else {
        built
    }
}

fn give_up(marker: &Path, version: &str) {
    eprintln!("[sidecar] the Rust server failed: going back to Bun");
    if let Err(error) = std::fs::write(marker, version) {
        eprintln!("[sidecar] could not remember it ({}): {error}", marker.display());
    }
}

/// A server just started.
pub(crate) struct Started {
    program: Program,
    server: Server,
    /// Bun, in a build that carries the Rust server.
    fell_back: bool,
}

/// Starts the first server, at once. `None`: neither program could be started.
pub(crate) fn begin<S>(built: Program, marker: &Path, version: &str, launch: &mut S) -> Option<Started>
where
    S: FnMut(Program) -> Option<Server>,
{
    if first_choice(built, marker, version) == Program::Rust {
        if let Some(server) = launch(Program::Rust) {
            return Some(Started { program: Program::Rust, server, fell_back: false });
        }
        give_up(marker, version);
    }
    let server = launch(Program::Bun)?;
    Some(Started { program: Program::Bun, server, fell_back: built == Program::Rust })
}

enum First {
    Answered,
    Failed,
    /// The database is ready and still no answer: it may only be a loaded machine.
    Hung,
    Busy,
    Restart,
    /// Ended on purpose: nothing to start.
    Closed,
}

/// `prepare` counts from the start, `answer` from the moment the database is
/// ready. `slow` is called once if the database is not ready after `explain`.
async fn first_answer<P, F>(server: &mut Server, probe: &P, limits: Limits, prepare: Duration, answer: Duration, mut slow: impl FnMut()) -> First
where
    P: Fn() -> F,
    F: Future<Output = bool>,
{
    let started = Instant::now();
    let mut ready = None;
    let mut explained = false;
    loop {
        if let Some(exit) = server.exit() {
            return if server.closing() || exit.stopped_on_purpose() {
                First::Closed
            } else if exit.code == Some(LOCK_HELD) {
                First::Busy
            } else if exit.code == Some(RESTART_ASKED) {
                First::Restart
            } else {
                First::Failed
            };
        }
        if probe().await {
            return First::Answered;
        }
        if ready.is_none() && server.database_ready() {
            ready = Some(Instant::now());
        }
        if ready.is_none() && !explained && started.elapsed() >= limits.explain {
            explained = true;
            slow();
        }
        let deadline = ready.map_or(started + prepare, |at: Instant| at + answer);
        if Instant::now() >= deadline {
            return if ready.is_some() { First::Hung } else { First::Failed };
        }
        tokio::time::sleep(limits.pause).await;
    }
}

/// Why the look after an answering server is over.
enum Later {
    /// Ended on purpose: nothing to start.
    Stopped,
    /// Ended asking to be started again: in the app the shell does it.
    Restart,
    /// It is alive and no longer answers.
    Hung,
    /// It died.
    Failed,
}

/// Looks at a server that answers, until it ends or goes silent.
async fn watch_over<P, F>(server: &mut Server, probe: &P, every: Duration, misses: u32) -> Later
where
    P: Fn() -> F,
    F: Future<Output = bool>,
{
    let mut missed = 0;
    loop {
        if let Some(exit) = server.exit() {
            return if server.closing() || exit.stopped_on_purpose() {
                Later::Stopped
            } else if exit.code == Some(RESTART_ASKED) {
                Later::Restart
            } else {
                Later::Failed
            };
        }
        if server.closing() || probe().await {
            missed = 0;
        } else {
            missed += 1;
            if missed >= misses {
                eprintln!("[sidecar] the Rust server is running but gave no answer {misses} times in a row");
                return Later::Hung;
            }
        }
        tokio::time::sleep(every).await;
    }
}

/// What the shell already started again, so that it does not go on for ever.
#[derive(Default)]
struct Relaunches {
    asked: VecDeque<Instant>,
    hung: Option<Instant>,
}

impl Relaunches {
    fn allow_restart(&mut self, limits: Limits) -> bool {
        self.asked.retain(|at| at.elapsed() < limits.window);
        if self.asked.len() >= limits.restarts {
            return false;
        }
        self.asked.push_back(Instant::now());
        true
    }

    fn allow_after_hang(&mut self, limits: Limits) -> bool {
        self.hung.replace(Instant::now()).is_none_or(|at| at.elapsed() >= limits.window)
    }
}

async fn ended(server: &mut Server, limit: Duration, pause: Duration) -> bool {
    let deadline = Instant::now() + limit;
    while server.exit().is_none() {
        if Instant::now() >= deadline {
            return false;
        }
        tokio::time::sleep(pause).await;
    }
    true
}

/// Waits for the first answer of the server and, for the Rust one, looks after
/// it for as long as it runs.
pub(crate) async fn supervise<S, P, F, N>(started: Started, marker: &Path, version: &str, limits: Limits, mut launch: S, probe: P, mut tell: N)
where
    S: FnMut(Program) -> Option<Server>,
    P: Fn() -> F,
    F: Future<Output = bool>,
    N: FnMut(Event),
{
    let Started { program, mut server, fell_back } = started;
    if program == Program::Rust {
        let mut busy = 0;
        let mut relaunches = Relaunches::default();
        loop {
            let slow = || tell(Event::Preparing);
            let hung = match first_answer(&mut server, &probe, limits, limits.prepare, limits.rust, slow).await {
                First::Answered => {
                    tell(Event::Answered(Program::Rust));
                    busy = 0;
                    match watch_over(&mut server, &probe, limits.watch, limits.misses).await {
                        Later::Stopped => return,
                        Later::Failed => break,
                        Later::Hung => true,
                        Later::Restart => false,
                    }
                }
                First::Failed => break,
                First::Hung => true,
                First::Restart => false,
                First::Closed => return,
                // Not its fault, and Bun would meet the same lock.
                First::Busy => {
                    tell(Event::Busy);
                    if busy == limits.busy_tries {
                        return;
                    }
                    busy += 1;
                    tokio::time::sleep(limits.busy_pause).await;
                    let Some(again) = launch(Program::Rust) else {
                        if !server.closing() {
                            tell(Event::Stranded);
                        }
                        return;
                    };
                    server = again;
                    continue;
                }
            };
            if hung {
                if !relaunches.allow_after_hang(limits) {
                    break;
                }
                eprintln!("[sidecar] starting the Rust server again before giving up on it");
                server.kill();
                // Two servers on one database is what must never happen.
                if !ended(&mut server, limits.end, limits.pause).await {
                    break;
                }
            } else {
                if !relaunches.allow_restart(limits) {
                    eprintln!("[sidecar] the Rust server asked for too many restarts");
                    break;
                }
                eprintln!("[sidecar] the Rust server asked for a restart: starting it again");
            }
            // A quit or an update meanwhile is no failure of the server.
            if server.closing() {
                return;
            }
            let Some(again) = launch(Program::Rust) else { break };
            server = again;
        }
        if server.closing() {
            return;
        }
        give_up(marker, version);
        server.kill();
        // Two servers on one database is what must never happen.
        if !ended(&mut server, limits.end, limits.pause).await {
            eprintln!("[sidecar] the Rust server is still running: Bun waits for the next launch");
            tell(Event::Stranded);
            return;
        }
        let Some(bun) = launch(Program::Bun) else {
            if !server.closing() {
                tell(Event::Stranded);
            }
            return;
        };
        server = bun;
        return bun_after_rust(server, &probe, limits, tell).await;
    }
    if fell_back {
        return bun_after_rust(server, &probe, limits, tell).await;
    }
    if let First::Answered = first_answer(&mut server, &probe, limits, limits.bun, limits.bun, || {}).await {
        tell(Event::Answered(Program::Bun));
    }
}

/// The person reads "you can keep working": said once Bun answers, and it gets
/// as long as the database may need.
async fn bun_after_rust<P, F, N>(mut server: Server, probe: &P, limits: Limits, mut tell: N)
where
    P: Fn() -> F,
    F: Future<Output = bool>,
    N: FnMut(Event),
{
    let slow = || tell(Event::Preparing);
    match first_answer(&mut server, probe, limits, limits.prepare, limits.prepare, slow).await {
        First::Answered => {
            tell(Event::Answered(Program::Bun));
            tell(Event::FellBack);
        }
        First::Closed => {}
        _ => tell(Event::Stranded),
    }
}

#[cfg(test)]
mod tests;
