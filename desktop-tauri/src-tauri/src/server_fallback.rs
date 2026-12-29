//! Which server the app starts, and the one way back to Bun.
//!
//! A build with the Rust server carries the Bun server too. If the Rust one does
//! not start, dies later or stops answering, the shell closes it, waits until it
//! is gone, starts Bun, once, and remembers that for this version of the app. A
//! server ended by a quit, an update or a signal is not a failure, and one that
//! ends with code 0 asked to be started again.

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
    /// Ended by the system: HUP, INT, TERM and what Windows gives a process at
    /// logoff.
    fn stopped_from_outside(self) -> bool {
        const WINDOWS_LOGOFF: [i32; 2] = [0x4001_0004, 0xC000_013A_u32 as i32];
        matches!(self.signal, Some(1 | 2 | 15)) || self.code.is_some_and(|code| WINDOWS_LOGOFF.contains(&code))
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
const NOTICES: [Option<&str>; 3] = [None, Some("bun"), Some("busy")];

/// `{ state }`: `"bun"` after the way back, `"busy"` while another server holds
/// the data, `null` otherwise.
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
}

/// What the app does with an event, beside telling the person.
pub(crate) fn note(event: Event) {
    let state = match event {
        Event::Answered(Program::Rust) => 0,
        Event::Answered(Program::Bun) => return,
        Event::FellBack => 1,
        Event::Busy => 2,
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
    Busy,
    Closed,
}

/// `prepare` counts from the start, `answer` from the moment the database is ready.
async fn first_answer<P, F>(server: &mut Server, probe: &P, prepare: Duration, answer: Duration, pause: Duration) -> First
where
    P: Fn() -> F,
    F: Future<Output = bool>,
{
    let started = Instant::now();
    let mut ready = None;
    loop {
        if let Some(exit) = server.exit() {
            return if server.closing() {
                First::Closed
            } else if exit.code == Some(LOCK_HELD) {
                First::Busy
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
        let deadline = ready.map_or(started + prepare, |at: Instant| at + answer);
        if Instant::now() >= deadline {
            return First::Failed;
        }
        tokio::time::sleep(pause).await;
    }
}

/// Why the look after an answering server is over.
enum Later {
    /// Ended on purpose: nothing to start.
    Stopped,
    /// Ended with code 0, as after a restart it was asked for: somebody has to
    /// start it again, and in the app that is the shell.
    Restart,
    /// It died, or it is alive and no longer answers.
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
            return if server.closing() || exit.stopped_from_outside() {
                Later::Stopped
            } else if exit.code == Some(0) {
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
                return Later::Failed;
            }
        }
        tokio::time::sleep(every).await;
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
        loop {
            match first_answer(&mut server, &probe, limits.prepare, limits.rust, limits.pause).await {
                First::Answered => {
                    tell(Event::Answered(Program::Rust));
                    busy = 0;
                    match watch_over(&mut server, &probe, limits.watch, limits.misses).await {
                        Later::Stopped => return,
                        Later::Failed => break,
                        Later::Restart => {
                            eprintln!("[sidecar] the Rust server ended with code 0: starting it again");
                            let Some(again) = launch(Program::Rust) else { break };
                            server = again;
                        }
                    }
                }
                First::Failed => break,
                First::Closed => return,
                // Not its fault, and Bun would meet the same lock.
                First::Busy => {
                    tell(Event::Busy);
                    if busy == limits.busy_tries {
                        return;
                    }
                    busy += 1;
                    tokio::time::sleep(limits.busy_pause).await;
                    let Some(again) = launch(Program::Rust) else { return };
                    server = again;
                }
            }
        }
        give_up(marker, version);
        server.kill();
        // Two servers on one database is what must never happen.
        if !ended(&mut server, limits.end, limits.pause).await {
            eprintln!("[sidecar] the Rust server is still running: Bun waits for the next launch");
            return;
        }
        let Some(bun) = launch(Program::Bun) else { return };
        server = bun;
        return bun_after_rust(server, &probe, limits, tell).await;
    }
    if fell_back {
        return bun_after_rust(server, &probe, limits, tell).await;
    }
    if let First::Answered = first_answer(&mut server, &probe, limits.bun, limits.bun, limits.pause).await {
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
    if let First::Answered = first_answer(&mut server, probe, limits.prepare, limits.prepare, limits.pause).await {
        tell(Event::Answered(Program::Bun));
        tell(Event::FellBack);
    }
}

#[cfg(test)]
mod tests;
