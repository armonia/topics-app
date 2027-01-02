//! A test server ends with its run, by itself.
//!
//! `start-test-server.sh` passes `--exit-with=<pid>` and `--exit-after=<seconds>`.
//! The server watches them instead of waiting for a signal: the watcher of the
//! launcher signals its own parent, and the signal guard of a Topics chat refuses
//! that `kill`, so a server started there stayed up. Arguments and not variables,
//! so that nothing this server starts inherits them.

use std::time::Duration;

#[derive(Debug, Default, PartialEq, Eq)]
struct Limits {
    /// The process that started the run.
    owner: Option<u32>,
    lifetime: Option<Duration>,
}

/// `0` or `1` name no owner, and a lifetime of `0` is no lifetime.
fn limits(args: impl Iterator<Item = String>) -> Limits {
    let mut found = Limits::default();
    for arg in args {
        if let Some(pid) = arg.strip_prefix("--exit-with=") {
            found.owner = pid.parse().ok().filter(|pid| *pid > 1);
        } else if let Some(seconds) = arg.strip_prefix("--exit-after=") {
            found.lifetime = seconds.parse().ok().filter(|s| *s > 0).map(Duration::from_secs);
        }
    }
    found
}

/// Calls `end` once the owner is gone or the lifetime is over, and ends the
/// process if that was not enough. A thread of its own: a stuck runtime ends too.
#[cfg(unix)]
pub fn watch(mut end: impl FnMut() + Send + 'static) {
    const GRACE: Duration = Duration::from_secs(10);
    let Limits { owner, lifetime } = limits(std::env::args().skip(1));
    if owner.is_none() && lifetime.is_none() {
        return;
    }
    let born = std::time::Instant::now();
    std::thread::spawn(move || {
        while !(owner.is_some_and(gone) || lifetime.is_some_and(|l| born.elapsed() >= l)) {
            std::thread::sleep(Duration::from_secs(1));
        }
        end();
        std::thread::sleep(GRACE);
        std::process::exit(0);
    });
}

/// Windows: `start-test-server.win.mjs` ends the tree itself.
#[cfg(not(unix))]
pub fn watch(_end: impl FnMut() + Send + 'static) {}

#[cfg(unix)]
fn gone(pid: u32) -> bool {
    // SAFETY: signal 0 sends nothing, it only asks whether the process is there.
    let there = unsafe { libc::kill(pid as libc::pid_t, 0) } == 0 || std::io::Error::last_os_error().raw_os_error() == Some(libc::EPERM);
    if !there {
        return true;
    }
    // Dead and not yet collected by its own parent: signal 0 still finds it.
    let state = std::process::Command::new("ps").args(["-o", "stat=", "-p", &pid.to_string()]).output();
    state.is_ok_and(|out| out.stdout.trim_ascii_start().first() == Some(&b'Z'))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn of(args: &[&str]) -> Limits {
        limits(args.iter().map(|a| a.to_string()))
    }

    #[test]
    fn a_server_with_no_argument_has_no_limit() {
        assert_eq!(of(&["--started-by=start-test-server"]), Limits::default());
        assert_eq!(of(&["--exit-with=0", "--exit-after=0"]), Limits::default());
        assert_eq!(of(&["--exit-with=1", "--exit-after=x"]), Limits::default());
        assert_eq!(of(&["--exit-with=42", "--exit-after=5"]), Limits { owner: Some(42), lifetime: Some(Duration::from_secs(5)) });
    }

    #[cfg(unix)]
    #[test]
    fn an_owner_is_gone_once_it_has_ended_even_uncollected() {
        assert!(!gone(std::process::id()));
        let mut child = std::process::Command::new("sleep").arg("30").spawn().unwrap();
        assert!(!gone(child.id()));
        child.kill().unwrap();
        std::thread::sleep(Duration::from_millis(500));
        assert!(gone(child.id()));
        child.wait().unwrap();
        assert!(gone(child.id()));
    }
}
