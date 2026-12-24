//! `lib/bounded-spawn.ts`: an external process with a deadline on the ANSWER.
//! The answer is complete when the child has exited and its pipes have reached
//! their end; past the deadline the whole group is stopped (SIGTERM, then
//! SIGKILL after a grace) and the pipes are dropped.

use std::collections::{HashMap, VecDeque};
use std::path::Path;
use std::process::Stdio;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex, OnceLock};
use std::time::{Duration, Instant};

use tokio::io::{AsyncRead, AsyncReadExt, AsyncWriteExt};
use tokio::process::Command;
use tokio::sync::{mpsc, oneshot, watch};

use super::sys;
pub use super::sys::Signal;
use crate::api::processes::{BoundedResult, SpawnOptions};
use crate::ports::processes::SpawnEnv;

/// `TERM_GRACE_MS`.
pub const TERM_GRACE: Duration = Duration::from_secs(2);
/// After SIGKILL, how long before giving up on the pipes of a child no signal moves.
const CLOSE_GRACE: Duration = Duration::from_millis(250);
const SHUTDOWN_GRACE: Duration = Duration::from_millis(500);
const PRUNE_INTERVAL: Duration = Duration::from_secs(5);
/// `PRUNE_BATCH`.
pub const PRUNE_BATCH: usize = 200;

static ENV_HOOK: OnceLock<Box<dyn SpawnEnv>> = OnceLock::new();

/// Wires `git-ceiling`; the first call wins.
pub fn set_spawn_env_hook(hook: Box<dyn SpawnEnv>) {
    let _ = ENV_HOOK.set(hook);
}

/// `TOPICS_SPAWN_TIMEOUT_CAP_MS`: a ceiling on every deadline, for tests.
fn capped(timeout: Duration) -> Duration {
    let cap = std::env::var("TOPICS_SPAWN_TIMEOUT_CAP_MS").ok().and_then(|v| v.trim().parse::<f64>().ok());
    match cap {
        Some(cap) if cap.is_finite() && cap > 0.0 => timeout.min(Duration::from_secs_f64(cap / 1000.0)),
        _ => timeout,
    }
}

fn group_exists(pid: u32) -> bool {
    cfg!(unix) && pid > 1 && sys::reachable(-i64::from(pid))
}

struct Groups {
    live: VecDeque<u32>,
    pruned_at: Option<Instant>,
}

static GROUPS: Mutex<Groups> = Mutex::new(Groups { live: VecDeque::new(), pruned_at: None });

fn groups() -> std::sync::MutexGuard<'static, Groups> {
    GROUPS.lock().unwrap_or_else(|poisoned| poisoned.into_inner())
}

/// `pruneGroups`: checks the oldest `limit` entries; a live one goes to the back.
pub fn prune_groups(live: &mut VecDeque<u32>, exists: impl Fn(u32) -> bool, limit: usize) {
    for _ in 0..limit.min(live.len()) {
        let Some(pid) = live.pop_front() else { break };
        if exists(pid) {
            live.push_back(pid);
        }
    }
}

fn track(pid: u32) {
    let mut groups = groups();
    if groups.pruned_at.is_none_or(|at| at.elapsed() >= PRUNE_INTERVAL) {
        groups.pruned_at = Some(Instant::now());
        prune_groups(&mut groups.live, group_exists, PRUNE_BATCH);
    }
    groups.live.push_back(pid);
}

/// `reapBoundedGroups`: SIGTERM, a short grace, SIGKILL to every group still
/// alive. The server calls it on every path out: Bun does it from its exit hook.
pub fn reap_bounded_groups(grace: Option<Duration>) -> usize {
    let alive: Vec<u32> = std::mem::take(&mut groups().live).into_iter().filter(|p| group_exists(*p)).collect();
    if alive.is_empty() {
        return 0;
    }
    for pid in &alive {
        sys::signal(-i64::from(*pid), Signal::Term);
    }
    std::thread::sleep(grace.unwrap_or(SHUTDOWN_GRACE));
    for pid in &alive {
        sys::signal(-i64::from(*pid), Signal::Kill);
    }
    alive.len()
}

/// The group of `pid`, or `pid` alone when it leads none.
fn kill_group(pid: u32, signal: Signal) {
    if cfg!(unix) && pid > 1 && sys::signal(-i64::from(pid), signal) {
        return;
    }
    sys::signal(i64::from(pid), signal);
}

/// A running child with a deadline. Output arrives in chunks on the receivers,
/// drained as fast as it comes whether or not somebody reads.
pub struct BoundedProcess {
    pub pid: u32,
    pub stdout: mpsc::UnboundedReceiver<Vec<u8>>,
    pub stderr: mpsc::UnboundedReceiver<Vec<u8>>,
    /// Set only when `pipe_stdin` was asked; drop it to close the pipe.
    pub stdin: Option<tokio::process::ChildStdin>,
    exited: oneshot::Receiver<Option<i32>>,
    timed_out: Arc<AtomicBool>,
}

impl BoundedProcess {
    /// The end of the process or the deadline, never after. `None` at the
    /// deadline; a signal from elsewhere reads as 128 + n.
    pub async fn exited(&mut self) -> Option<i32> {
        (&mut self.exited).await.unwrap_or(None)
    }

    pub fn timed_out(&self) -> bool {
        self.timed_out.load(Ordering::SeqCst)
    }

    /// `kill()`: the whole group.
    pub fn kill(&self, signal: Signal) {
        kill_group(self.pid, signal);
    }
}

fn exit_code(status: std::process::ExitStatus) -> Option<i32> {
    #[cfg(unix)]
    {
        use std::os::unix::process::ExitStatusExt;
        if let Some(signal) = status.signal() {
            return Some(128 + signal);
        }
    }
    status.code()
}

fn drain(source: Option<impl AsyncRead + Unpin + Send + 'static>, to: mpsc::UnboundedSender<Vec<u8>>, mut deadline: watch::Receiver<bool>) -> tokio::task::JoinHandle<()> {
    tokio::spawn(async move {
        let Some(mut source) = source else { return };
        let mut chunk = vec![0; 64 * 1024];
        loop {
            tokio::select! {
                read = source.read(&mut chunk) => match read {
                    Ok(0) | Err(_) => break,
                    // Nobody listening still drains: a full pipe would stop the child.
                    Ok(n) => { let _ = to.send(chunk[..n].to_vec()); }
                },
                _ = deadline.wait_for(|over| *over) => break,
            }
        }
    })
}

/// The message `Bun.spawn` throws for a process that cannot start.
fn spawn_message(argv: &[String], cwd: Option<&Path>, error: &std::io::Error) -> String {
    let program = argv.first().map(String::as_str).unwrap_or_default();
    match error.kind() {
        std::io::ErrorKind::NotFound if cwd.is_some_and(|c| !c.is_dir()) => format!("ENOENT: no such file or directory, posix_spawn '{program}'"),
        std::io::ErrorKind::NotFound if program.contains('/') => format!("ENOENT: no such file or directory, posix_spawn '{program}'"),
        std::io::ErrorKind::NotFound => format!("Executable not found in $PATH: \"{program}\""),
        std::io::ErrorKind::PermissionDenied => format!("EACCES: permission denied, posix_spawn '{program}'"),
        _ => error.to_string(),
    }
}

pub struct Launch<'a> {
    pub argv: &'a [String],
    pub cwd: Option<&'a Path>,
    pub env: Option<&'a HashMap<String, String>>,
    pub pipe_stdin: bool,
    pub timeout: Duration,
    pub grace: Option<Duration>,
}

/// `spawnBounded`. Needs a tokio runtime. `Err` when the process cannot start.
pub fn spawn_bounded(launch: Launch<'_>) -> Result<BoundedProcess, String> {
    let Some((program, args)) = launch.argv.split_first() else { return Err("cmd must not be empty".into()) };
    let hooked = ENV_HOOK.get().and_then(|hook| hook.env_for(launch.argv, launch.cwd, launch.env));
    let mut command = Command::new(program);
    command.args(args).stdout(Stdio::piped()).stderr(Stdio::piped()).stdin(if launch.pipe_stdin { Stdio::piped() } else { Stdio::null() });
    if let Some(cwd) = launch.cwd {
        command.current_dir(cwd);
    }
    if let Some(env) = hooked.as_ref().or(launch.env) {
        command.env_clear().envs(env);
    }
    #[cfg(unix)]
    command.process_group(0);
    // Not detached on Windows: a detached child has no console and an npm shim
    // then loses its output.
    #[cfg(windows)]
    command.creation_flags(0x0800_0000); // CREATE_NO_WINDOW
    let mut child = command.spawn().map_err(|e| spawn_message(launch.argv, launch.cwd, &e))?;
    let pid = child.id().unwrap_or(0);
    track(pid);

    let (over, deadline) = watch::channel(false);
    let (out_tx, stdout) = mpsc::unbounded_channel();
    let (err_tx, stderr) = mpsc::unbounded_channel();
    let out = drain(child.stdout.take(), out_tx, deadline.clone());
    let err = drain(child.stderr.take(), err_tx, deadline);
    let stdin = child.stdin.take();
    let timed_out = Arc::new(AtomicBool::new(false));
    let (answer, exited) = oneshot::channel();
    let flag = timed_out.clone();
    let timeout = capped(launch.timeout);
    let grace = capped(launch.grace.unwrap_or(TERM_GRACE));
    // Owns the child until it is reaped, so no zombie is left whoever gives up.
    let (status_tx, status_rx) = oneshot::channel();
    tokio::spawn(async move {
        let _ = status_tx.send(child.wait().await.ok().and_then(exit_code));
    });
    tokio::spawn(async move {
        let answered = async {
            let code = status_rx.await.unwrap_or(None);
            let _ = out.await;
            let _ = err.await;
            code
        };
        tokio::pin!(answered);
        let code = tokio::select! {
            code = &mut answered => Some(code),
            _ = tokio::time::sleep(timeout) => None,
        };
        let code = match code {
            Some(code) => code,
            None => {
                flag.store(true, Ordering::SeqCst);
                kill_group(pid, Signal::Term);
                tokio::spawn(async move {
                    tokio::time::sleep(grace).await;
                    if group_exists(pid) || cfg!(windows) {
                        kill_group(pid, Signal::Kill);
                    }
                    tokio::time::sleep(CLOSE_GRACE).await;
                    let _ = over.send(true);
                });
                answered.await;
                None
            }
        };
        // An empty group need not be reaped at shutdown, and its id could be recycled.
        if !group_exists(pid) {
            groups().live.retain(|p| *p != pid);
        }
        let _ = answer.send(code);
    });
    Ok(BoundedProcess { pid, stdout, stderr, stdin, exited, timed_out })
}

async fn text(mut chunks: mpsc::UnboundedReceiver<Vec<u8>>) -> String {
    let mut bytes = Vec::new();
    while let Some(chunk) = chunks.recv().await {
        bytes.extend_from_slice(&chunk);
    }
    decode(&bytes)
}

/// `new Response(stream).text()`.
pub(crate) fn decode(bytes: &[u8]) -> String {
    String::from_utf8_lossy(bytes.strip_prefix(&[0xef, 0xbb, 0xbf]).unwrap_or(bytes)).into_owned()
}

/// `runBounded`.
pub async fn run_bounded(argv: &[String], options: SpawnOptions) -> BoundedResult {
    let launch = Launch {
        argv,
        cwd: options.cwd.as_deref(),
        env: options.env.as_ref(),
        pipe_stdin: options.stdin_data.is_some(),
        timeout: options.timeout,
        grace: options.grace,
    };
    let mut process = match spawn_bounded(launch) {
        Ok(process) => process,
        Err(why) => return BoundedResult { spawn_failed: true, spawn_error: Some(why), ..Default::default() },
    };
    if let (Some(data), Some(mut stdin)) = (options.stdin_data, process.stdin.take()) {
        // A child that closed stdin before reading speaks with its exit. Its own
        // task: a child that never reads must not hold the answer.
        tokio::spawn(async move {
            let _ = stdin.write_all(&data).await;
            let _ = stdin.shutdown().await;
        });
    }
    let stdout = std::mem::replace(&mut process.stdout, mpsc::unbounded_channel().1);
    let stderr = std::mem::replace(&mut process.stderr, mpsc::unbounded_channel().1);
    let (stdout, stderr) = tokio::join!(text(stdout), text(stderr));
    let exit_code = process.exited().await;
    BoundedResult { stdout, stderr, exit_code, timed_out: process.timed_out(), spawn_failed: false, spawn_error: None }
}
