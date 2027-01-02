//! External processes with a real deadline (`scripts/lib/git/bounded-spawn.ts`), and
//! the environment git gets (`git-ceiling.ts`, `git-identity.ts`).

use std::collections::HashMap;
use std::io::{Read, Write};
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{mpsc, LazyLock, Mutex};
use std::time::{Duration, Instant};

use crate::paths;

pub const QUERY: Duration = Duration::from_secs(30);
pub const WRITE: Duration = Duration::from_secs(120);
pub const COMMIT: Duration = Duration::from_secs(300);
pub const SEARCH: Duration = Duration::from_secs(15);

/// Processes started since the library was loaded: what the port is measured on.
pub static SPAWNED: AtomicU64 = AtomicU64::new(0);

#[derive(Default)]
pub struct Run {
    pub cwd: Option<PathBuf>,
    pub env: Vec<(String, String)>,
    pub stdin: Option<Vec<u8>>,
}

pub struct Output {
    /// `None` when the deadline fired or the child died of a signal.
    pub code: Option<i32>,
    pub stdout: String,
    pub stderr: String,
    pub timed_out: bool,
}

impl Output {
    pub fn ok(&self) -> bool {
        self.code == Some(0)
    }
}

fn drain(pipe: Option<impl Read + Send + 'static>) -> mpsc::Receiver<Vec<u8>> {
    let (tx, rx) = mpsc::channel();
    match pipe {
        Some(mut pipe) => {
            std::thread::spawn(move || {
                let mut all = Vec::new();
                let mut chunk = [0u8; 64 * 1024];
                loop {
                    match pipe.read(&mut chunk) {
                        Ok(0) | Err(_) => break,
                        Ok(n) => all.extend_from_slice(&chunk[..n]),
                    }
                }
                let _ = tx.send(all);
            });
        }
        None => {
            let _ = tx.send(Vec::new());
        }
    }
    rx
}

#[cfg(unix)]
fn stop_group(pid: u32, signal: i32) {
    // The child leads a group of its own: whoever holds its pipes goes with it.
    unsafe { libc::kill(-(pid as i32), signal) };
}

/// The answer is complete when the child has exited AND its pipes have ended;
/// the deadline bounds both, or a grandchild holding the pipe hangs the request.
pub fn run(argv: &[&str], run: Run, timeout: Duration) -> std::io::Result<Output> {
    let timeout = match std::env::var("TOPICS_SPAWN_TIMEOUT_CAP_MS").ok().and_then(|v| v.parse::<u64>().ok()) {
        Some(cap) if cap > 0 => timeout.min(Duration::from_millis(cap)),
        _ => timeout,
    };
    let mut command = Command::new(argv[0]);
    command.args(&argv[1..]).stdout(Stdio::piped()).stderr(Stdio::piped());
    command.stdin(if run.stdin.is_some() { Stdio::piped() } else { Stdio::null() });
    if let Some(cwd) = &run.cwd {
        command.current_dir(cwd);
    }
    for (key, value) in ceiling_env(argv, run.cwd.as_deref()).into_iter().chain(run.env) {
        command.env(key, value);
    }
    #[cfg(unix)]
    std::os::unix::process::CommandExt::process_group(&mut command, 0);
    SPAWNED.fetch_add(1, Ordering::Relaxed);
    let mut child = command.spawn()?;
    if let (Some(mut pipe), Some(data)) = (child.stdin.take(), run.stdin) {
        std::thread::spawn(move || {
            let _ = pipe.write_all(&data);
        });
    }
    let out = drain(child.stdout.take());
    let err = drain(child.stderr.take());
    let deadline = Instant::now() + timeout;
    let left = || deadline.saturating_duration_since(Instant::now());
    let mut stdout = None;
    let mut stderr = None;
    if let Ok(bytes) = out.recv_timeout(left()) {
        stdout = Some(bytes);
        stderr = err.recv_timeout(left()).ok();
    }
    let mut status = None;
    if stderr.is_some() {
        let mut pause = Duration::from_micros(50);
        loop {
            if let Some(done) = child.try_wait()? {
                status = Some(done);
                break;
            }
            if left().is_zero() {
                break;
            }
            std::thread::sleep(pause);
            pause = (pause * 2).min(Duration::from_millis(5));
        }
    }
    let timed_out = status.is_none();
    if timed_out {
        // SIGTERM first: git drops its lock files and a script's trap runs.
        #[cfg(unix)]
        {
            stop_group(child.id(), libc::SIGTERM);
            let grace = Instant::now() + Duration::from_secs(2);
            while Instant::now() < grace && child.try_wait()?.is_none() {
                std::thread::sleep(Duration::from_millis(10));
            }
            stop_group(child.id(), libc::SIGKILL);
        }
        let _ = child.kill();
        let _ = child.wait();
    }
    let take = |got: Option<Vec<u8>>, rx: &mpsc::Receiver<Vec<u8>>| {
        String::from_utf8_lossy(&got.or_else(|| rx.recv_timeout(Duration::from_millis(250)).ok()).unwrap_or_default()).into_owned()
    };
    Ok(Output {
        code: status.and_then(|s| s.code()),
        stdout: take(stdout, &out),
        stderr: take(stderr, &err),
        timed_out,
    })
}

/// `git <args>` in `cwd`.
pub fn git(cwd: &Path, args: &[&str], timeout: Duration) -> std::io::Result<Output> {
    let argv: Vec<&str> = std::iter::once("git").chain(args.iter().copied()).collect();
    run(&argv, Run { cwd: Some(cwd.to_path_buf()), ..Run::default() }, timeout)
}

const WRITING: [&str; 27] = [
    "add", "commit", "reset", "merge", "cherry-pick", "checkout", "switch", "restore", "rebase", "stash",
    "write-tree", "commit-tree", "update-ref", "update-index", "rm", "mv", "clean", "am", "apply",
    "revert", "pull", "read-tree", "symbolic-ref", "gc", "prune", "branch", "fetch",
];

pub fn home_dir() -> PathBuf {
    std::env::var_os("HOME")
        .filter(|h| !h.is_empty())
        .or_else(|| std::env::var_os("USERPROFILE"))
        .map(PathBuf::from)
        .unwrap_or_default()
}

/// A write run from a folder that is not a repository of its own must not climb
/// into a repository above it (HOME under git, a removed worktree).
pub fn ceiling_env(argv: &[&str], cwd: Option<&Path>) -> Option<(String, String)> {
    if argv.first() != Some(&"git") || std::env::var_os("GIT_DIR").is_some() || std::env::var_os("GIT_CEILING_DIRECTORIES").is_some() {
        return None;
    }
    let sub = argv[1..].iter().find(|a| !a.starts_with('-'))?;
    if !WRITING.contains(sub) && *sub != "tag" && *sub != "worktree" {
        return None;
    }
    let dir = paths::real_or_same(cwd?);
    if !dir.exists() {
        return None;
    }
    let top = dir.ancestors().find(|a| a.join(".git").exists())?.to_path_buf();
    if top == dir {
        return None;
    }
    let home = paths::real_or_same(&home_dir());
    // Between the repository and the folder: a subfolder of a worktree that has its own is no stranger.
    let in_worktrees = dir.strip_prefix(&top).is_ok_and(|below| below.components().any(|c| c.as_os_str() == "worktrees"));
    if !(in_worktrees || paths::is_inside(&home, &top) || top.parent().is_none()) {
        return None;
    }
    Some(("GIT_CEILING_DIRECTORIES".into(), paths::text(dir.parent()?)))
}

/// Whether git knows who signs in a folder, asked once.
static SIGNS: LazyLock<Mutex<HashMap<PathBuf, bool>>> = LazyLock::new(Default::default);

fn has_identity(cwd: &Path) -> bool {
    if let Some(known) = SIGNS.lock().unwrap_or_else(|e| e.into_inner()).get(cwd) {
        return *known;
    }
    // Unknown counts as present: the fallback must never replace a real name.
    let known = git(cwd, &["var", "GIT_COMMITTER_IDENT"], QUERY).map_or(true, |probe| probe.ok() || probe.timed_out);
    SIGNS.lock().unwrap_or_else(|e| e.into_inner()).insert(cwd.to_path_buf(), known);
    known
}

/// The environment of a commit: a fallback identity only where git has none.
pub fn identity_env(cwd: &Path) -> Vec<(String, String)> {
    match has_identity(cwd) {
        false => [
            ("GIT_AUTHOR_NAME", "Topics App"),
            ("GIT_AUTHOR_EMAIL", "topics@localhost"),
            ("GIT_COMMITTER_NAME", "Topics App"),
            ("GIT_COMMITTER_EMAIL", "topics@localhost"),
        ]
        .map(|(k, v)| (k.to_owned(), v.to_owned()))
        .to_vec(),
        true => Vec::new(),
    }
}
