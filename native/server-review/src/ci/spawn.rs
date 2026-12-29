//! One git or gh call, capped for real.
//!
//! The child leads its own process group and the cap kills the whole group, then
//! answers without waiting for the pipes: `git push` runs hooks and `ssh` as
//! children, and killing git alone left them holding stdout for minutes.

use std::process::Stdio;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use async_trait::async_trait;
use tokio::io::{AsyncRead, AsyncReadExt, AsyncWriteExt};
use tokio::process::Command;
use tokio::task::JoinHandle;
use topics_server_core::github_token::{self, Auth};

use super::gate::{github_gate, github_lane, head, is_github_call, QUEUE_FULL_CODE};
use super::js;
use crate::ports::ci::{Got, Priority};

/// A git or gh call that hangs is an error, not a wait.
pub const CALL_TIMEOUT_MS: u64 = 60_000;
/// How long the output of an exited call may keep draining through a child it left behind.
const EXIT_DRAIN: Duration = Duration::from_millis(2_000);

#[derive(Clone, Debug, Default, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
#[serde(default)]
pub struct Spawned {
    pub code: i64,
    pub out: String,
    pub err: String,
}

impl Spawned {
    /// The error this answer is, for the call `argv`.
    pub fn failure(&self, argv: &[String]) -> String {
        let said = if self.err.is_empty() { &self.out } else { &self.err };
        format!("{} exited {}: {}", head(argv), self.code, js::cut(js::trim(said), 400))
    }
}

/// Runs an argv, never a shell string. It answers every failure as an exit code.
#[async_trait]
pub trait Spawn: Send + Sync {
    async fn run(&self, argv: &[String], cwd: &str, cap_ms: u64) -> Spawned;
}

pub fn argv(words: &[&str]) -> Vec<String> {
    words.iter().map(|w| (*w).to_string()).collect()
}

/// The server's door (`spawnCapped`): GitHub calls wait their turn BEFORE the
/// cap starts, everything runs at agent priority.
pub struct Capped {
    pub priority: Arc<dyn Priority>,
}

#[async_trait]
impl Spawn for Capped {
    async fn run(&self, argv: &[String], cwd: &str, cap_ms: u64) -> Spawned {
        if is_github_call(argv) {
            if let Err(err) = github_gate().acquire(github_lane(argv)).await {
                return Spawned { code: QUEUE_FULL_CODE, out: String::new(), err };
            }
        }
        let auth = github_token::auth_for_async(argv).await;
        if matches!(auth, Auth::Locked) {
            return Spawned { code: github_token::LOCKED_CODE, out: String::new(), err: github_token::LOCKED_WHY.into() };
        }
        let low = self.priority.low(argv);
        let env = |auth: &Auth| {
            let mut env = vec![("GIT_TERMINAL_PROMPT".to_string(), "0".to_string()), ("GH_PROMPT_DISABLED".to_string(), "1".to_string())];
            env.extend(auth.env().into_iter().map(|(k, v)| (k.to_string(), v.to_string())));
            env
        };
        let once = |env: Vec<(String, String)>| {
            let low = &low;
            async move {
                let env: Vec<(&str, &str)> = env.iter().map(|(k, v)| (k.as_str(), v.as_str())).collect();
                run_piped(low, cwd, None, &env, cap_ms).await
            }
        };
        let done = once(env(&auth)).await;
        match github_token::retry_async(argv, &auth, done.code, &done.err).await {
            Some(next) => once(env(&next)).await,
            None => done,
        }
    }
}

/// `spawnCapped` followed by the reading of its output.
pub async fn call<T>(spawn: &dyn Spawn, argv: &[String], cwd: &str, parse: impl FnOnce(&str) -> Got<T>) -> Got<T> {
    let r = spawn.run(argv, cwd, CALL_TIMEOUT_MS).await;
    if r.code != 0 {
        return Err(r.failure(argv));
    }
    parse(&r.out).map_err(|e| format!("{}: unreadable answer ({e})", head(argv)))
}

type Buffer = Arc<Mutex<Vec<u8>>>;

fn drain(pipe: Option<impl AsyncRead + Unpin + Send + 'static>) -> (Buffer, JoinHandle<()>) {
    let buffer = Buffer::default();
    let into = buffer.clone();
    let task = tokio::spawn(async move {
        let Some(mut pipe) = pipe else { return };
        let mut chunk = vec![0u8; 16 * 1024];
        while let Ok(n @ 1..) = pipe.read(&mut chunk).await {
            into.lock().unwrap_or_else(|p| p.into_inner()).extend_from_slice(&chunk[..n]);
        }
    });
    (buffer, task)
}

fn taken(buffer: &Buffer) -> String {
    String::from_utf8_lossy(&buffer.lock().unwrap_or_else(|p| p.into_inner())).into_owned()
}

/// Kills the whole group the child leads (only the child on Windows).
fn kill_group(child: &mut tokio::process::Child, pid: Option<u32>) {
    #[cfg(unix)]
    if let Some(pid) = pid.and_then(|p| i32::try_from(p).ok()).filter(|p| *p > 0) {
        // SAFETY: a plain signal to the group this call created.
        unsafe { libc::kill(-pid, libc::SIGKILL) };
    }
    #[cfg(not(unix))]
    let _ = pid;
    let _ = child.start_kill();
}

pub(super) async fn run_piped(argv: &[String], cwd: &str, input: Option<&str>, env: &[(&str, &str)], cap_ms: u64) -> Spawned {
    let failed = |err: String| Spawned { code: 127, out: String::new(), err };
    let Some((bin, args)) = argv.split_first() else { return failed("empty command".into()) };
    let mut command = Command::new(bin);
    command.args(args).current_dir(cwd).stdout(Stdio::piped()).stderr(Stdio::piped()).envs(env.iter().copied());
    command.stdin(if input.is_some() { Stdio::piped() } else { Stdio::null() });
    #[cfg(unix)]
    command.process_group(0);
    let mut child = match command.spawn() {
        Ok(child) => child,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return failed(format!("spawn {bin} ENOENT")),
        Err(e) => return failed(format!("spawn {bin}: {e}")),
    };
    let pid = child.id();
    let (out, out_read) = drain(child.stdout.take());
    let (err, err_read) = drain(child.stderr.take());
    if let (Some(mut stdin), Some(input)) = (child.stdin.take(), input.map(str::to_string)) {
        // It may exit before reading it all: its code says why.
        tokio::spawn(async move {
            let _ = stdin.write_all(input.as_bytes()).await;
        });
    }
    let cap = tokio::time::sleep(Duration::from_millis(cap_ms));
    tokio::pin!(cap);
    let killed = || {
        let text = format!("{}\nkilled after {} s", taken(&err), js::round(cap_ms as f64 / 1000.0));
        Spawned { code: 137, out: taken(&out), err: js::trim(&text).to_string() }
    };
    let status = tokio::select! {
        status = child.wait() => status,
        () = &mut cap => {
            kill_group(&mut child, pid);
            return killed();
        }
    };
    let code = status.ok().map_or(1, |s| s.code().map_or(137, i64::from));
    let read = async {
        let _ = out_read.await;
        let _ = err_read.await;
    };
    // The call is over when it exits: a child it left holding the pipe gets a
    // moment, then the answer leaves with the call's own code.
    tokio::select! {
        () = read => {}
        () = tokio::time::sleep(EXIT_DRAIN) => kill_group(&mut child, pid),
        () = &mut cap => {
            kill_group(&mut child, pid);
            return killed();
        }
    }
    Spawned { code, out: taken(&out), err: taken(&err) }
}
