//! `exec-turn.ts`: what the providers that run one `<cli> exec` child per turn
//! share. One child per session, the SIGINT then SIGKILL abort, and the child
//! of a one-shot completion.

use std::collections::HashMap;
use std::path::Path;
use std::process::Stdio;
use std::sync::{Arc, Mutex};
use std::ffi::OsStr;
use std::time::Duration;

use tokio::io::AsyncReadExt;
use tokio::process::{Child, ChildStdin, Command};
use tokio::sync::{mpsc, watch};
use tokio_util::sync::CancellationToken;

fn lock<T>(mutex: &Mutex<T>) -> std::sync::MutexGuard<'_, T> {
    mutex.lock().unwrap_or_else(|p| p.into_inner())
}

pub const KILL_GRACE: Duration = Duration::from_millis(3_000);
/// `PROVIDER_TURN_TIMEOUT_MS` of `lib/turn-deadline.ts`.
pub const PROVIDER_TURN_TIMEOUT: Duration = Duration::from_secs(30 * 60);

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Signal {
    Interrupt,
    Terminate,
    Kill,
}

/// How a child ended: its exit code, or `None` when a signal killed it.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Exit {
    pub code: Option<i32>,
}

/// A running child as its session sees it. The process belongs to a task that
/// waits for it, so a signal can never reach a reused pid.
#[derive(Clone)]
pub struct ChildHandle {
    inner: Arc<HandleInner>,
}

struct HandleInner {
    pid: Option<u32>,
    signals: mpsc::UnboundedSender<Signal>,
    exit: watch::Receiver<Option<Exit>>,
    closed: watch::Sender<bool>,
}

fn send_signal(child: &mut Child, signal: Signal) {
    #[cfg(unix)]
    {
        let number = match signal {
            Signal::Interrupt => libc::SIGINT,
            Signal::Terminate => libc::SIGTERM,
            Signal::Kill => libc::SIGKILL,
        };
        // `id` is `None` once the child is reaped.
        if let Some(pid) = child.id().and_then(|p| i32::try_from(p).ok()) {
            // SAFETY: signals one process we have not waited for yet.
            unsafe { libc::kill(pid, number) };
        }
    }
    #[cfg(not(unix))]
    {
        let _ = signal;
        let _ = child.start_kill();
    }
}

impl ChildHandle {
    /// Takes the child over. Take its pipes first.
    pub fn new(mut child: Child) -> Self {
        let pid = child.id();
        let (signals, mut wanted) = mpsc::unbounded_channel();
        let (exited, exit) = watch::channel(None);
        tokio::spawn(async move {
            let status = loop {
                tokio::select! {
                    status = child.wait() => break status,
                    Some(signal) = wanted.recv() => send_signal(&mut child, signal),
                    else => break child.wait().await,
                }
            };
            let _ = exited.send(Some(Exit { code: status.ok().and_then(|s| s.code()) }));
        });
        Self { inner: Arc::new(HandleInner { pid, signals, exit, closed: watch::Sender::new(false) }) }
    }

    pub fn pid(&self) -> Option<u32> {
        self.inner.pid
    }

    /// An unreported exit is the whole liveness contract of a one-shot child.
    pub fn is_alive(&self) -> bool {
        self.inner.exit.borrow().is_none()
    }

    pub fn kill(&self, signal: Signal) {
        let _ = self.inner.signals.send(signal);
    }

    pub async fn exited(&self) -> Exit {
        let mut exit = self.inner.exit.clone();
        let seen = exit.wait_for(Option::is_some).await.ok().and_then(|e| *e);
        seen.unwrap_or(Exit { code: None })
    }

    /// The owner's `close`: output drained, turn settled. Call it after the
    /// session's entry was removed or replaced.
    pub fn close(&self) {
        self.inner.closed.send_replace(true);
    }

    async fn closed(&self) {
        let mut closed = self.inner.closed.subscribe();
        let _ = closed.wait_for(|c| *c).await;
    }

    pub fn same(&self, other: &ChildHandle) -> bool {
        Arc::ptr_eq(&self.inner, &other.inner)
    }
}

/// The children of one provider and the sends parked behind them.
#[derive(Default)]
pub struct Turns {
    children: Mutex<HashMap<String, ChildHandle>>,
    waiting: Mutex<HashMap<String, Arc<CancellationToken>>>,
}

impl Turns {
    pub fn child(&self, session_key: &str) -> Option<ChildHandle> {
        lock(&self.children).get(session_key).cloned()
    }

    pub fn insert(&self, session_key: &str, child: ChildHandle) {
        lock(&self.children).insert(session_key.to_string(), child);
    }

    /// Removes the session's entry only while it is still this child.
    pub fn remove(&self, session_key: &str, child: &ChildHandle) {
        let mut children = lock(&self.children);
        if children.get(session_key).is_some_and(|c| c.same(child)) {
            children.remove(session_key);
        }
    }

    pub fn is_waiting(&self, session_key: &str) -> bool {
        lock(&self.waiting).contains_key(session_key)
    }

    /// One child per session at a time: waits for the previous one. `true`
    /// when the send was stopped meanwhile and must write nothing.
    pub async fn wait_for_previous_turn(&self, session_key: &str) -> bool {
        if self.child(session_key).is_none() {
            return false;
        }
        // A newer send takes the ticket over; only the latest one can be stopped.
        let ticket = Arc::new(CancellationToken::new());
        lock(&self.waiting).insert(session_key.to_string(), ticket.clone());
        let mut seen: Option<ChildHandle> = None;
        while let Some(child) = self.child(session_key) {
            if ticket.is_cancelled() || seen.as_ref().is_some_and(|s| s.same(&child)) {
                break;
            }
            tokio::select! {
                () = ticket.cancelled() => break,
                () = child.closed() => seen = Some(child),
            }
        }
        let mut waiting = lock(&self.waiting);
        // A newer send may hold the slot: drop our own ticket only.
        if waiting.get(session_key).is_some_and(|t| Arc::ptr_eq(t, &ticket)) {
            waiting.remove(session_key);
        }
        ticket.is_cancelled()
    }

    /// Stops the send parked behind the session's child, if any.
    pub fn cancel_waiting(&self, session_key: &str) {
        if let Some(ticket) = lock(&self.waiting).remove(session_key) {
            ticket.cancel();
        }
    }

    /// SIGKILL after the grace, if the session still holds this child.
    pub fn kill_after_grace(self: &Arc<Self>, session_key: &str, child: ChildHandle) {
        let turns = self.clone();
        let session_key = session_key.to_string();
        tokio::spawn(async move {
            tokio::time::sleep(KILL_GRACE).await;
            if turns.child(&session_key).is_some_and(|c| c.same(&child)) {
                child.kill(Signal::Kill);
            }
        });
    }

    /// The Stop of the turn in flight: SIGINT, then SIGKILL after the grace.
    /// The entry stays: the owner's close removes it.
    pub fn abort_turn(self: &Arc<Self>, session_key: &str, mark_aborted: impl FnOnce()) {
        self.cancel_waiting(session_key);
        let Some(child) = self.child(session_key) else { return };
        mark_aborted();
        child.kill(Signal::Interrupt);
        self.kill_after_grace(session_key, child);
    }

    /// SIGTERM, SIGKILL after the grace, and returns once they have exited.
    pub async fn stop_all(&self) {
        let children: Vec<ChildHandle> = lock(&self.children).drain().map(|(_, c)| c).collect();
        for child in &children {
            child.kill(Signal::Terminate);
        }
        let exits = children.iter().map(|child| async move {
            if tokio::time::timeout(KILL_GRACE, child.exited()).await.is_err() {
                child.kill(Signal::Kill);
                let _ = tokio::time::timeout(Duration::from_millis(500), child.exited()).await;
            }
        });
        futures_util::future::join_all(exits).await;
    }
}

#[derive(Debug, Default)]
pub struct Collected {
    pub stdout: String,
    pub stderr: String,
    pub timed_out: bool,
    pub code: Option<i32>,
}

/// The child of a one-shot completion, in its own process group: a CLI may
/// wrap a native child, and a deadline must close both.
pub struct OneShot {
    child: Child,
    deadline: Duration,
}

pub fn spawn_collected<K: AsRef<OsStr>, V: AsRef<OsStr>>(
    bin: &str,
    args: &[String],
    cwd: &Path,
    env: impl IntoIterator<Item = (K, V)>,
    timeout: Option<Duration>,
) -> std::io::Result<OneShot> {
    let mut command = Command::new(bin);
    command.args(args).current_dir(cwd).env_clear().envs(env).kill_on_drop(true).stdin(Stdio::piped()).stdout(Stdio::piped()).stderr(Stdio::piped());
    #[cfg(unix)]
    command.process_group(0);
    let child = command.spawn()?;
    let deadline = timeout.unwrap_or(PROVIDER_TURN_TIMEOUT).max(Duration::from_millis(1)).min(PROVIDER_TURN_TIMEOUT);
    Ok(OneShot { child, deadline })
}

impl OneShot {
    pub fn stdin(&mut self) -> Option<ChildStdin> {
        self.child.stdin.take()
    }

    fn kill_group(child: &mut Child) {
        #[cfg(unix)]
        if let Some(pid) = child.id().and_then(|p| i32::try_from(p).ok()) {
            // SAFETY: the group this child leads; it has not been waited for.
            unsafe { libc::kill(-pid, libc::SIGKILL) };
        }
        let _ = child.start_kill();
    }

    /// Buffers the output until the child and its pipes are gone. A stdin not
    /// taken stays open, as in Bun.
    pub async fn collect(mut self) -> Collected {
        let stdout = self.child.stdout.take();
        let stderr = self.child.stderr.take();
        let read = |pipe: Option<Box<dyn tokio::io::AsyncRead + Unpin + Send>>| async move {
            let mut bytes = Vec::new();
            if let Some(mut pipe) = pipe {
                let _ = pipe.read_to_end(&mut bytes).await;
            }
            String::from_utf8_lossy(&bytes).into_owned()
        };
        let output = async {
            tokio::join!(
                read(stdout.map(|p| Box::new(p) as Box<dyn tokio::io::AsyncRead + Unpin + Send>)),
                read(stderr.map(|p| Box::new(p) as Box<dyn tokio::io::AsyncRead + Unpin + Send>)),
            )
        };
        tokio::pin!(output);
        let deadline = tokio::time::Instant::now() + self.deadline;
        let mut timed_out = false;
        let (stdout, stderr) = tokio::select! {
            read = &mut output => read,
            () = tokio::time::sleep_until(deadline) => {
                timed_out = true;
                Self::kill_group(&mut self.child);
                output.await
            }
        };
        let code = match tokio::time::timeout_at(deadline.max(tokio::time::Instant::now() + Duration::from_millis(100)), self.child.wait()).await {
            Ok(status) => status.ok().and_then(|s| s.code()),
            Err(_) => {
                timed_out = true;
                Self::kill_group(&mut self.child);
                self.child.wait().await.ok().and_then(|s| s.code())
            }
        };
        Collected { stdout, stderr, timed_out, code }
    }
}

#[cfg(all(test, unix))]
mod tests {
    use super::*;

    fn sh(script: &str) -> ChildHandle {
        ChildHandle::new(Command::new("sh").args(["-c", script]).kill_on_drop(true).spawn().unwrap())
    }

    /// An owner: closes the turn once the child has exited.
    fn own(turns: &Arc<Turns>, key: &'static str, child: ChildHandle) {
        turns.insert(key, child.clone());
        let turns = turns.clone();
        tokio::spawn(async move {
            child.exited().await;
            turns.remove(key, &child);
            child.close();
        });
    }

    #[tokio::test]
    async fn a_send_waits_for_the_dying_child() {
        let turns = Arc::new(Turns::default());
        own(&turns, "s", sh("sleep 0.3"));
        let started = std::time::Instant::now();
        assert!(!turns.wait_for_previous_turn("s").await);
        assert!(started.elapsed() >= Duration::from_millis(250) && !turns.is_waiting("s") && turns.child("s").is_none());
    }

    #[tokio::test]
    async fn a_stop_cancels_the_waiting_send_and_kills_a_deaf_child() {
        let turns = Arc::new(Turns::default());
        // Ignores SIGINT: only the SIGKILL of the grace window ends it.
        let child = sh("trap '' INT; exec sleep 30");
        own(&turns, "s", child.clone());
        tokio::time::sleep(Duration::from_millis(200)).await;
        let waiting = turns.clone();
        let send = tokio::spawn(async move { waiting.wait_for_previous_turn("s").await });
        tokio::time::sleep(Duration::from_millis(50)).await;
        let mut marked = false;
        let started = std::time::Instant::now();
        turns.abort_turn("s", || marked = true);
        assert!(marked && send.await.unwrap());
        assert_eq!(child.exited().await, Exit { code: None });
        assert!(started.elapsed() >= KILL_GRACE);
    }

    #[tokio::test]
    async fn the_deadline_closes_a_hung_one_shot_and_its_group() {
        let env: HashMap<String, String> = [("PATH".to_string(), std::env::var("PATH").unwrap_or_default())].into();
        let run = |script: &str, ms| spawn_collected("sh", &["-c".into(), script.into()], Path::new("/"), &env, Some(Duration::from_millis(ms))).unwrap();
        let hung = run("sleep 30 & sleep 30", 200).collect().await;
        assert!(hung.timed_out);
        let failed = run("echo out; echo boom >&2; exit 3", 5000).collect().await;
        assert_eq!((failed.code, failed.stdout.as_str(), failed.stderr.as_str(), failed.timed_out), (Some(3), "out\n", "boom\n", false));
    }

    #[tokio::test]
    async fn stop_all_returns_once_the_children_are_gone() {
        let turns = Arc::new(Turns::default());
        let child = sh("exec sleep 30");
        turns.insert("s", child.clone());
        turns.stop_all().await;
        assert!(!child.is_alive());
    }
}
