//! Keeping the bundled server running, and saying when it cannot.
//!
//! The server that crashes, hangs or cannot be spawned is started again, at most
//! `Limits::restarts` times in a row: only `Limits::healthy` of good health starts
//! the count over, so failures spread apart still add up. Past that the person is
//! told, and nothing more is started until they press «Retry», which opens a fresh
//! round. A server ended by a quit, an update, a signal or code 0 was stopped on
//! purpose. One that finds the data held by another server is tried again on its
//! own schedule, outside the restart limit. Two servers on one database is what
//! must never happen: nothing is started before the previous process has ended.

use std::future::Future;
use std::path::Path;
use std::sync::atomic::{AtomicBool, AtomicU8, Ordering};
use std::time::{Duration, Instant};

/// Its name among the sidecars of the bundle.
pub(crate) const SIDECAR: &str = "topics-server-rust";

/// What the server ends with when another server holds the data
/// (`server-rs/src/boot.rs`, the same number).
pub(crate) const LOCK_HELD: i32 = 75;

/// What the server ends with when a restart was asked of it
/// (`server-rs/src/boot.rs`, the same number). Code 0 is a stop.
pub(crate) const RESTART_ASKED: i32 = 76;

/// The line the server prints once the copy and the migrations of the database
/// are done (`server-rs/src/solo.rs`, the same words).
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
}

pub(crate) type Server = Box<dyn Running + Send>;

#[derive(Clone, Copy)]
pub(crate) struct Limits {
    /// Until the server says the database is ready (see `prepare_limit`).
    pub(crate) prepare: Duration,
    /// From there to its first answer.
    pub(crate) answer: Duration,
    /// How long a killed server may take to end.
    pub(crate) end: Duration,
    /// Between two looks while waiting.
    pub(crate) pause: Duration,
    /// Before a server that failed is started again.
    pub(crate) restart_pause: Duration,
    /// Between two looks at a server that has answered.
    pub(crate) watch: Duration,
    /// How many looks in a row with no answer make it a server that hangs.
    pub(crate) misses: u32,
    /// How many times to try again while another server holds the data.
    pub(crate) busy_tries: u32,
    pub(crate) busy_pause: Duration,
    /// How long a start may go without the database before the person is told.
    pub(crate) explain: Duration,
    /// How many times in a row it is started again.
    pub(crate) restarts: usize,
    /// How long it has to answer before the failures before are forgotten.
    pub(crate) healthy: Duration,
}

pub(crate) const LIMITS: Limits = Limits {
    prepare: Duration::from_secs(600),
    answer: Duration::from_secs(90),
    end: Duration::from_secs(30),
    pause: Duration::from_millis(300),
    restart_pause: Duration::from_secs(2),
    watch: Duration::from_secs(5),
    misses: 12,
    busy_tries: 12,
    busy_pause: Duration::from_secs(5),
    explain: Duration::from_secs(30),
    restarts: 5,
    healthy: Duration::from_secs(600),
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

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum Event {
    /// The server gave its first answer.
    Answered,
    /// Another server holds the data.
    Busy,
    /// A start is taking long.
    Preparing,
    /// The restarts ran out, or the old server would not end.
    Stranded,
}

const NOTICES: [Option<&str>; 4] = [None, Some("busy"), Some("preparing"), Some("down")];

/// What the webview and the supervisor share: what the person has to be told,
/// whether the supervisor waits for them, and whether they asked to try again.
pub(crate) struct Control {
    notice: AtomicU8,
    waiting: AtomicBool,
    asked: AtomicBool,
}

impl Control {
    pub(crate) const fn new() -> Self {
        Control { notice: AtomicU8::new(0), waiting: AtomicBool::new(false), asked: AtomicBool::new(false) }
    }

    fn note(&self, event: Event) {
        let state = match event {
            Event::Answered => 0,
            Event::Busy => 1,
            Event::Preparing => 2,
            Event::Stranded => 3,
        };
        self.notice.store(state, Ordering::SeqCst);
    }

    /// `{ state, retry }`: `state` is `"busy"` while another server holds the
    /// data, `"preparing"` during a long start, `"down"` when the server could
    /// not be kept running, `null` otherwise. `retry` says that nothing more
    /// happens until the person asks.
    pub(crate) fn answer(&self) -> serde_json::Value {
        serde_json::json!({
            "state": NOTICES[usize::from(self.notice.load(Ordering::SeqCst))],
            "retry": self.waiting.load(Ordering::SeqCst),
        })
    }

    /// «Retry». Only counts while the supervisor waits for it, so that two
    /// presses cannot open two rounds.
    pub(crate) fn retry(&self) -> bool {
        if !self.waiting.swap(false, Ordering::SeqCst) {
            return false;
        }
        self.notice.store(0, Ordering::SeqCst);
        self.asked.store(true, Ordering::SeqCst);
        true
    }

    fn open_wait(&self) {
        self.asked.store(false, Ordering::SeqCst);
        self.waiting.store(true, Ordering::SeqCst);
    }

    /// Returns once `retry` was called.
    pub(crate) async fn retried(&self, every: Duration) {
        while !self.asked.swap(false, Ordering::SeqCst) {
            tokio::time::sleep(every).await;
        }
    }
}

pub(crate) static CONTROL: Control = Control::new();

#[tauri::command]
pub(crate) fn server_notice() -> serde_json::Value {
    CONTROL.answer()
}

#[tauri::command]
pub(crate) fn server_retry() -> bool {
    CONTROL.retry()
}

enum First {
    Answered,
    Failed,
    Busy,
    /// Ended on purpose: nothing to start.
    Closed,
}

/// `limits.prepare` counts from the start, `limits.answer` from the moment the
/// database is ready. `slow` is called once if the database is not ready after
/// `explain`.
async fn first_answer<C, P, F>(server: &mut Server, closing: &C, probe: &P, limits: Limits, mut slow: impl FnMut()) -> First
where
    C: Fn() -> bool,
    P: Fn() -> F,
    F: Future<Output = bool>,
{
    let started = Instant::now();
    let mut ready = None;
    let mut explained = false;
    loop {
        if let Some(exit) = server.exit() {
            return if closing() || exit.stopped_on_purpose() {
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
        if ready.is_none() && !explained && started.elapsed() >= limits.explain {
            explained = true;
            slow();
        }
        let deadline = ready.map_or(started + limits.prepare, |at: Instant| at + limits.answer);
        if Instant::now() >= deadline {
            eprintln!("[sidecar] the server did not answer in time");
            return First::Failed;
        }
        tokio::time::sleep(limits.pause).await;
    }
}

/// Looks at a server that answers, until it ends or goes silent. `None`: it was
/// stopped on purpose. Otherwise how long it answered for.
async fn watch_over<C, P, F>(server: &mut Server, since: Instant, closing: &C, probe: &P, limits: Limits) -> Option<Duration>
where
    C: Fn() -> bool,
    P: Fn() -> F,
    F: Future<Output = bool>,
{
    let mut missed = 0;
    let mut answered = since;
    loop {
        if let Some(exit) = server.exit() {
            if closing() || exit.stopped_on_purpose() {
                return None;
            }
            if exit.code == Some(RESTART_ASKED) {
                eprintln!("[sidecar] the server asked for a restart");
            }
            // Silent for a while before it ended: that time was not good health.
            return Some(if missed == 0 { since.elapsed() } else { answered - since });
        }
        if closing() || probe().await {
            missed = 0;
            answered = Instant::now();
        } else {
            missed += 1;
            if missed >= limits.misses {
                eprintln!("[sidecar] the server is running but gave no answer {missed} times in a row");
                return Some(answered - since);
            }
        }
        tokio::time::sleep(limits.watch).await;
    }
}

/// Ends `server`, whatever state it is in. `false`: it is still running.
async fn ended(server: &mut Server, limits: Limits) -> bool {
    if server.exit().is_some() {
        return true;
    }
    server.kill();
    let deadline = Instant::now() + limits.end;
    while server.exit().is_none() {
        if Instant::now() >= deadline {
            return false;
        }
        tokio::time::sleep(limits.pause).await;
    }
    true
}

/// Starts the server and looks after it until it is stopped on purpose. `retried`
/// is awaited once there is nothing left to do: it answers `true` for a fresh
/// round (the person pressed «Retry»).
pub(crate) async fn supervise<C, L, P, F, N, R, W>(
    control: &Control,
    limits: Limits,
    closing: C,
    mut launch: L,
    probe: P,
    mut tell: N,
    mut retried: R,
) where
    C: Fn() -> bool,
    L: FnMut() -> Option<Server>,
    P: Fn() -> F,
    F: Future<Output = bool>,
    N: FnMut(Event),
    R: FnMut() -> W,
    W: Future<Output = bool>,
{
    let mut server: Option<Server> = None;
    let mut restarts = 0;
    let mut busy = 0;
    let mut say = move |event| {
        control.note(event);
        tell(event);
    };
    'run: loop {
        // Why nothing more is tried without the person, if that is where it ends.
        let give_up = 'attempt: {
            if let Some(old) = server.as_mut() {
                // A quit or an update is ending it: not ours to do.
                if closing() {
                    return;
                }
                if !ended(old, limits).await {
                    eprintln!("[sidecar] the old server is still running: nothing else is started");
                    break 'attempt Event::Stranded;
                }
                server = None;
            }
            if closing() {
                return;
            }
            match launch() {
                None => {
                    if closing() {
                        return;
                    }
                }
                Some(started) => {
                    let current = server.insert(started);
                    let slow = || say(Event::Preparing);
                    match first_answer(current, &closing, &probe, limits, slow).await {
                        First::Closed => return,
                        First::Failed => {}
                        First::Busy => {
                            server = None;
                            if busy == limits.busy_tries {
                                break 'attempt Event::Busy;
                            }
                            busy += 1;
                            say(Event::Busy);
                            tokio::time::sleep(limits.busy_pause).await;
                            continue 'run;
                        }
                        First::Answered => {
                            busy = 0;
                            let since = Instant::now();
                            say(Event::Answered);
                            let Some(healthy) = watch_over(current, since, &closing, &probe, limits).await else {
                                return;
                            };
                            if healthy >= limits.healthy {
                                restarts = 0;
                            }
                        }
                    }
                }
            }
            // A quit or an update meanwhile is no failure of the server.
            if closing() {
                return;
            }
            if restarts >= limits.restarts {
                eprintln!("[sidecar] the server failed {} times in a row: waiting for the person", restarts + 1);
                break 'attempt Event::Stranded;
            }
            restarts += 1;
            eprintln!("[sidecar] starting the server again ({restarts}/{})", limits.restarts);
            tokio::time::sleep(limits.restart_pause).await;
            continue 'run;
        };
        if closing() {
            return;
        }
        // Opened before the person is told, so that the first press counts.
        control.open_wait();
        say(give_up);
        if !retried().await {
            return;
        }
        restarts = 0;
        busy = 0;
    }
}

#[cfg(test)]
mod tests;
