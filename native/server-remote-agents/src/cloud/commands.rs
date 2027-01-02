//! External commands with a real deadline (`scripts/lib/git/bounded-spawn.ts`,
//! `scripts/lib/git/run-git.ts`), and git on top of them.

use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::Arc;
use std::time::Duration;

use async_trait::async_trait;
use tokio::io::AsyncReadExt;

#[derive(Clone, Debug, Default)]
pub struct Command {
    pub argv: Vec<String>,
    pub cwd: Option<PathBuf>,
    /// Added to the environment of the server.
    pub env: Vec<(String, String)>,
    pub timeout: Duration,
}

impl Command {
    pub fn new(argv: &[&str], timeout: Duration) -> Self {
        Self { argv: argv.iter().map(|a| (*a).to_owned()).collect(), timeout, ..Self::default() }
    }
}

#[derive(Clone, Debug, Default)]
pub struct CommandOutput {
    /// `None` at the deadline, or when the process never started.
    pub code: Option<i32>,
    pub stdout: String,
    pub stderr: String,
    pub timed_out: bool,
    /// Why it did not start.
    pub spawn_error: Option<String>,
}

#[async_trait]
pub trait Commands: Send + Sync {
    async fn run(&self, command: Command) -> CommandOutput;
}

/// `timeout_cap` is the ceiling of `TOPICS_SPAWN_TIMEOUT_CAP_MS`.
#[derive(Clone, Copy, Debug, Default)]
pub struct SystemCommands {
    pub timeout_cap: Option<Duration>,
}

#[cfg(unix)]
const TERM_GRACE: Duration = Duration::from_secs(2);

/// Stops the child and whoever holds its pipes: politely, then by force.
async fn stop(child: &mut tokio::process::Child) {
    #[cfg(unix)]
    if let Some(pid) = child.id().and_then(|p| i32::try_from(p).ok()).filter(|p| *p > 1) {
        // The child leads a group of its own (`process_group(0)`).
        unsafe { libc::kill(-pid, libc::SIGTERM) };
        let _ = tokio::time::timeout(TERM_GRACE, child.wait()).await;
        unsafe { libc::kill(-pid, libc::SIGKILL) };
    }
    let _ = child.kill().await;
}

/// On Windows a bare name also finds the `.cmd` shims npm writes, as Bun does.
#[cfg(windows)]
fn located(program: &str) -> PathBuf {
    let bare = !program.contains(['/', '\\', '.']);
    let path = std::env::var_os("PATH").filter(|_| bare).unwrap_or_default();
    let mut candidates = std::env::split_paths(&path).flat_map(|dir| ["exe", "cmd", "bat"].map(|ext| dir.join(program).with_extension(ext)));
    candidates.find(|c| c.is_file()).unwrap_or_else(|| program.into())
}

#[cfg(not(windows))]
fn located(program: &str) -> &str {
    program
}

fn exit_code(status: std::process::ExitStatus) -> Option<i32> {
    #[cfg(unix)]
    if let Some(signal) = std::os::unix::process::ExitStatusExt::signal(&status) {
        return Some(128 + signal);
    }
    status.code()
}

#[async_trait]
impl Commands for SystemCommands {
    async fn run(&self, command: Command) -> CommandOutput {
        let Some((program, args)) = command.argv.split_first() else {
            return CommandOutput { spawn_error: Some("empty command".into()), ..Default::default() };
        };
        let mut c = tokio::process::Command::new(located(program));
        c.args(args).envs(command.env).stdin(Stdio::null()).stdout(Stdio::piped()).stderr(Stdio::piped()).kill_on_drop(true);
        if let Some(cwd) = &command.cwd {
            c.current_dir(cwd);
        }
        #[cfg(unix)]
        c.process_group(0);
        #[cfg(windows)]
        c.creation_flags(0x0800_0000); // CREATE_NO_WINDOW
        let mut child = match c.spawn() {
            Ok(child) => child,
            Err(e) => return CommandOutput { spawn_error: Some(e.to_string()), ..Default::default() },
        };
        let (mut out, mut err) = (Vec::new(), Vec::new());
        let (stdout, stderr) = (child.stdout.take(), child.stderr.take());
        let read_out = async {
            if let Some(mut pipe) = stdout {
                let _ = pipe.read_to_end(&mut out).await;
            }
        };
        let read_err = async {
            if let Some(mut pipe) = stderr {
                let _ = pipe.read_to_end(&mut err).await;
            }
        };
        let limit = self.timeout_cap.map_or(command.timeout, |cap| cap.min(command.timeout));
        // The answer is complete when the child has exited AND its pipes have ended.
        let answered = tokio::time::timeout(limit, async { tokio::join!(read_out, read_err, child.wait()).2 }).await;
        let text = |bytes: &[u8]| String::from_utf8_lossy(bytes).into_owned();
        match answered {
            Ok(status) => CommandOutput {
                code: status.ok().and_then(exit_code),
                stdout: text(&out),
                stderr: text(&err),
                ..Default::default()
            },
            Err(_) => {
                stop(&mut child).await;
                CommandOutput { stdout: text(&out), stderr: text(&err), timed_out: true, ..Default::default() }
            }
        }
    }
}

/// Every call to GitHub waits its turn here (`services/github-gate.ts`).
#[async_trait]
pub trait GithubGate: Send + Sync {
    /// `Err`: the queue is full, the call must not leave.
    async fn acquire(&self) -> Result<(), String>;
}

#[derive(Clone, Debug, Default, PartialEq)]
pub struct GitOutput {
    pub code: i32,
    pub stdout: String,
    pub stderr: String,
}

#[async_trait]
pub trait Git: Send + Sync {
    /// 124 is «git did not answer in time»; 1 with the reason in `stderr` is
    /// also what a git that never started answers.
    async fn run(&self, args: &[&str], cwd: Option<&Path>, timeout: Duration) -> GitOutput;
}

pub const GIT_TIMEOUT_CODE: i32 = 124;

pub struct SystemGit {
    pub commands: Arc<dyn Commands>,
    pub gate: Option<Arc<dyn GithubGate>>,
}

fn talks_to_github(args: &[&str]) -> bool {
    let mut rest = args.iter();
    while let Some(arg) = rest.next() {
        if ["-C", "-c", "--git-dir", "--work-tree"].contains(arg) {
            rest.next();
        } else if !arg.starts_with('-') {
            return ["push", "fetch", "pull", "ls-remote", "clone"].contains(arg);
        }
    }
    false
}

#[async_trait]
impl Git for SystemGit {
    async fn run(&self, args: &[&str], cwd: Option<&Path>, timeout: Duration) -> GitOutput {
        if let Some(gate) = self.gate.as_ref().filter(|_| talks_to_github(args)) {
            if let Err(full) = gate.acquire().await {
                return GitOutput { code: 1, stdout: String::new(), stderr: full };
            }
        }
        let mut argv = vec!["git".to_owned()];
        if let Some(cwd) = cwd {
            argv.extend(["-C".to_owned(), cwd.to_string_lossy().into_owned()]);
        }
        argv.extend(args.iter().map(|a| (*a).to_owned()));
        let r = self.commands.run(Command { argv, cwd: None, env: vec![("GIT_TERMINAL_PROMPT".into(), "0".into())], timeout }).await;
        if let Some(why) = r.spawn_error {
            return GitOutput { code: 1, stdout: String::new(), stderr: why };
        }
        let stderr = if r.stderr.is_empty() && r.timed_out { "timeout".into() } else { r.stderr };
        GitOutput { code: r.code.unwrap_or(GIT_TIMEOUT_CODE), stdout: r.stdout, stderr }
    }
}
