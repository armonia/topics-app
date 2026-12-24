//! `lib/outbound-cli.ts`: argv and never a shell string, a declared lookup of
//! the binary, a minimal environment and a deadline on the answer.

use std::collections::HashMap;
use std::io::Read;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::mpsc::{self, Receiver, RecvTimeoutError};
use std::time::{Duration, Instant};

use super::{js, outbound_config::ConfigError};

pub const CLI_SEARCH_DIRS: [&str; 8] = ["/opt/homebrew/bin", "/usr/local/bin", "~/.bun/bin", "~/.local/bin", "/usr/bin", "/bin", "/usr/sbin", "/sbin"];
const KILL_GRACE: Duration = Duration::from_millis(250);
const MAX_OUTPUT_CHARS: usize = 4000;

/// `lib/expand-home.ts`.
fn expand_home(input: &str, home: &str) -> String {
    let trimmed = js::trim(input);
    if trimmed == "~" {
        return home.into();
    }
    if trimmed.starts_with("~/") || trimmed.starts_with("~\\") {
        return format!("{home}{}", &trimmed[1..]);
    }
    trimmed.into()
}

/// The absolute path of the CLI named by `variable`, or an error naming it.
pub fn resolve_cli_path(value: &str, variable: &str, home: &str, search_dirs: Option<&[String]>, path_env: Option<&str>) -> Result<PathBuf, ConfigError> {
    let wanted = expand_home(value, home);
    if Path::new(&wanted).is_absolute() {
        if !Path::new(&wanted).is_file() {
            return Err(ConfigError::new(variable, format!("{variable} points at \"{wanted}\", which is not an executable file")));
        }
        return Ok(wanted.into());
    }
    if wanted.contains('/') {
        return Err(ConfigError::new(variable, format!("{variable} is the relative path \"{wanted}\": write an absolute path, or the bare name of a CLI on the system")));
    }
    let declared: Vec<String> = match search_dirs {
        Some(dirs) => dirs.to_vec(),
        None => CLI_SEARCH_DIRS.iter().map(|d| d.to_string()).collect(),
    };
    let dirs: Vec<String> = declared.into_iter().chain(path_env.unwrap_or("").split(':').filter(|d| !d.is_empty()).map(str::to_string)).collect();
    for dir in &dirs {
        let candidate = Path::new(&expand_home(dir, home)).join(&wanted);
        if candidate.is_file() {
            return Ok(candidate);
        }
    }
    Err(ConfigError::new(variable, format!("{variable} names \"{wanted}\", which is not in any known directory ({}): write the absolute path", dirs.join(", "))))
}

pub struct CliRun {
    /// `None` when killed at the deadline, by a signal, or never started.
    pub exit_code: Option<i32>,
    pub stdout: String,
    pub stderr: String,
    pub timed_out: bool,
    /// Only on a deadline: ends when the last process holding the pipes has exited.
    pub drained: Option<Receiver<()>>,
}

fn drain(pipe: Option<impl Read + Send + 'static>, done: mpsc::Sender<(bool, Vec<u8>)>, is_err: bool) {
    std::thread::spawn(move || {
        let mut all = Vec::new();
        if let Some(mut pipe) = pipe {
            let _ = pipe.read_to_end(&mut all);
        }
        let _ = done.send((is_err, all));
    });
}

/// Blocking: call from a blocking thread.
pub fn run_cli(file: &str, argv: &[String], env: &HashMap<String, String>, cwd: Option<&Path>, timeout: Duration, max_output_chars: Option<usize>) -> CliRun {
    let cap = max_output_chars.unwrap_or(MAX_OUTPUT_CHARS);
    let mut command = Command::new(file);
    command.args(argv).env_clear().envs(env).stdin(Stdio::null()).stdout(Stdio::piped()).stderr(Stdio::piped());
    if let Some(cwd) = cwd {
        command.current_dir(cwd);
    }
    let mut child = match command.spawn() {
        Ok(child) => child,
        Err(error) => return CliRun { exit_code: None, stdout: String::new(), stderr: error.to_string(), timed_out: false, drained: None },
    };
    let (send, pipes) = mpsc::channel();
    drain(child.stdout.take(), send.clone(), false);
    drain(child.stderr.take(), send, true);

    let deadline = Instant::now() + timeout;
    let (mut out, mut err, mut closed) = (Vec::new(), Vec::new(), 0);
    let mut status = None;
    while closed < 2 || status.is_none() {
        let left = deadline.saturating_duration_since(Instant::now());
        if left.is_zero() {
            break;
        }
        if closed < 2 {
            match pipes.recv_timeout(left) {
                Ok((is_err, bytes)) => {
                    closed += 1;
                    *(if is_err { &mut err } else { &mut out }) = bytes;
                }
                Err(RecvTimeoutError::Timeout) => {}
                Err(RecvTimeoutError::Disconnected) => closed = 2,
            }
        } else {
            status = child.try_wait().unwrap_or(None);
            if status.is_none() {
                std::thread::sleep(left.min(Duration::from_millis(5)));
            }
        }
    }
    if let (2, Some(status)) = (closed, status) {
        let text = |bytes: &[u8]| js::head(&String::from_utf8_lossy(bytes), cap).to_string();
        return CliRun { exit_code: status.code(), stdout: text(&out), stderr: text(&err), timed_out: false, drained: None };
    }

    #[cfg(unix)]
    if matches!(child.try_wait(), Ok(None)) {
        // SAFETY: a signal to our own child, not yet reaped.
        unsafe { libc::kill(child.id() as libc::pid_t, libc::SIGTERM) };
    }
    let (done, drained) = mpsc::channel();
    std::thread::spawn(move || {
        let grace = Instant::now() + KILL_GRACE;
        while matches!(child.try_wait(), Ok(None)) && Instant::now() < grace {
            std::thread::sleep(Duration::from_millis(5));
        }
        let _ = child.kill();
        let _ = child.wait();
        for _ in closed..2 {
            let _ = pipes.recv();
        }
        let _ = done.send(());
    });
    CliRun { exit_code: None, stdout: String::new(), stderr: String::new(), timed_out: true, drained: Some(drained) }
}
