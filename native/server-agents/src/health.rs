//! `jarvis-channels health`, the check `GET /api/agent-config` shows: run with a
//! deadline, answered once a minute at most.

use std::process::{Command, Output, Stdio};
use std::sync::mpsc;
use std::time::Duration;

const DEADLINE: Duration = Duration::from_secs(10);

pub struct Health {
    pub ok: bool,
    pub text: String,
}

/// The program is the channel engine's own command, the one Bun runs.
pub fn check() -> Health {
    let (code, out) = run("jarvis-channels", &["health"], DEADLINE);
    let text = if out.is_empty() { "ok".to_string() } else { out };
    Health { ok: code == 0 && !text.starts_with('\u{26a0}'), text }
}

/// What a finished program printed, errors after the rest, trimmed.
fn printed(done: &Output) -> String {
    let both = [String::from_utf8_lossy(&done.stdout), String::from_utf8_lossy(&done.stderr)].concat();
    crate::js::trim(&both).to_string()
}

/// Exit code (127 when it did not start or ran past the deadline) and trimmed output.
pub(crate) fn run(program: &str, args: &[&str], deadline: Duration) -> (i32, String) {
    let mut command = Command::new(program);
    command.args(args).stdin(Stdio::null()).stdout(Stdio::piped()).stderr(Stdio::piped());
    // A group of its own, so that the deadline takes whoever holds the pipe too.
    #[cfg(unix)]
    std::os::unix::process::CommandExt::process_group(&mut command, 0);
    let Ok(child) = command.spawn() else { return (127, String::new()) };
    let pid = child.id();
    let (send, receive) = mpsc::channel();
    std::thread::spawn(move || send.send(child.wait_with_output()));
    match receive.recv_timeout(deadline) {
        Ok(Ok(done)) => (done.status.code().unwrap_or(127), printed(&done)),
        Ok(Err(_)) => (127, String::new()),
        Err(_) => {
            stop(pid);
            let partial = receive.recv_timeout(Duration::from_secs(2)).ok().and_then(Result::ok);
            (127, partial.map(|d| printed(&d)).unwrap_or_default())
        }
    }
}

#[cfg(unix)]
fn stop(pid: u32) {
    if let Ok(group) = i32::try_from(pid) {
        if group > 1 {
            // SAFETY: a signal to the group this process just created.
            unsafe { libc::kill(-group, libc::SIGKILL) };
        }
    }
}

#[cfg(not(unix))]
fn stop(pid: u32) {
    let _ = Command::new("taskkill").args(["/PID", &pid.to_string(), "/T", "/F"]).stdout(Stdio::null()).stderr(Stdio::null()).status();
}

#[cfg(all(test, unix))]
mod tests {
    use super::*;

    #[test]
    fn a_deadline_ends_the_wait() {
        assert_eq!(run("sh", &["-c", "echo hi; sleep 30"], Duration::from_millis(300)), (127, "hi".to_string()));
        assert_eq!(run("sh", &["-c", "echo out; echo wrong >&2; exit 3"], Duration::from_secs(5)), (3, "out\nwrong".to_string()));
        assert_eq!(run("no-such-program-here", &[], Duration::from_secs(1)), (127, String::new()));
    }
}
