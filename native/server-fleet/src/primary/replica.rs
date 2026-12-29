//! The replica of the live DB around a switch (`primary-replica.ts`). Every
//! process started here is waited for or killed before the call returns.

use std::path::Path;
use std::process::{Command, ExitStatus, Stdio};
use std::time::{Duration, Instant};

pub const REPLICA_STOP_ENV: &str = "TOPICS_REPLICA_STOP_COMMAND";
pub const REPLICA_START_ENV: &str = "TOPICS_REPLICA_START_COMMAND";
pub const REPLICA_COMMAND_TIMEOUT: Duration = Duration::from_secs(60);

#[derive(Debug, Clone, Default, serde::Deserialize, serde::Serialize)]
pub struct ReplicaCommands {
    pub stop: Option<String>,
    pub start: Option<String>,
}

pub fn replica_commands_from_env(env: &super::store::Env) -> ReplicaCommands {
    let read = |name: &str| env.get(name).map(|v| v.trim().to_string()).filter(|v| !v.is_empty());
    ReplicaCommands { stop: read(REPLICA_STOP_ENV), start: read(REPLICA_START_ENV) }
}

/// Waits for a child up to `timeout`; past it the child is killed and reaped.
fn wait_bounded(mut child: std::process::Child, timeout: Duration) -> std::io::Result<Option<ExitStatus>> {
    let deadline = Instant::now() + timeout;
    loop {
        if let Some(status) = child.try_wait()? {
            return Ok(Some(status));
        }
        if Instant::now() >= deadline {
            let _ = child.kill();
            child.wait()?;
            return Ok(None);
        }
        std::thread::sleep(Duration::from_millis(10));
    }
}

/// Process ids holding `path` open, by `lsof`; none where it is missing.
pub fn lsof_holders(path: &Path) -> Vec<i64> {
    if cfg!(windows) || !path.exists() {
        return Vec::new();
    }
    let spawned = Command::new("lsof").arg("-t").arg("--").arg(path).stdin(Stdio::null()).stdout(Stdio::piped()).stderr(Stdio::null()).spawn();
    let Ok(mut child) = spawned else { return Vec::new() };
    let reader = child.stdout.take().map(|mut out| {
        std::thread::spawn(move || {
            let mut text = String::new();
            let _ = std::io::Read::read_to_string(&mut out, &mut text);
            text
        })
    });
    // A timed out `lsof` answers nothing, as in Bun.
    if !matches!(wait_bounded(child, Duration::from_secs(10)), Ok(Some(_))) {
        return Vec::new();
    }
    let text = reader.and_then(|r| r.join().ok()).unwrap_or_default();
    text.split_whitespace().filter_map(|p| p.parse().ok()).collect()
}

fn held_by(db_path: &Path, holders_of: &dyn Fn(&Path) -> Vec<i64>) -> Option<String> {
    let own = i64::from(std::process::id());
    let pids: Vec<String> = holders_of(db_path).into_iter().filter(|p| *p != own).map(|p| p.to_string()).collect();
    (!pids.is_empty()).then(|| format!("process {} holds the DB open", pids.join(", ")))
}

/// Why the live DB looks replicated, or `None`.
pub fn replica_watching(db_path: &Path, holders_of: &dyn Fn(&Path) -> Vec<i64>) -> Option<String> {
    let name = db_path.file_name()?.to_string_lossy().into_owned();
    let sidecar = format!(".{name}-litestream");
    if db_path.parent().is_some_and(|dir| dir.join(&sidecar).exists()) {
        return Some(format!("a Litestream folder ({sidecar}) sits next to the DB"));
    }
    held_by(db_path, holders_of)
}

pub fn refuse_if_held(db_path: &Path, holders_of: &dyn Fn(&Path) -> Vec<i64>, when: &str) -> Result<(), String> {
    match held_by(db_path, holders_of) {
        Some(held) => Err(format!("{held} {when}: a supervisor may have started the replica again (stop it through the service manager, not with a kill), so the DB is not replaced under it")),
        None => Ok(()),
    }
}

/// Runs one configured command through the shell; the reason it failed, or `None`.
pub fn run_replica_command(what: &str, command: &str, log: &dyn Fn(&str)) -> Option<String> {
    run_replica_command_within(what, command, log, REPLICA_COMMAND_TIMEOUT)
}

pub fn run_replica_command_within(what: &str, command: &str, log: &dyn Fn(&str), timeout: Duration) -> Option<String> {
    let (shell, flag) = if cfg!(windows) { ("cmd", "/c") } else { ("sh", "-c") };
    // No pipe: a replica started in the background must not keep one of ours open.
    let spawned = Command::new(shell).arg(flag).arg(command).stdin(Stdio::null()).stdout(Stdio::null()).stderr(Stdio::null()).spawn();
    let failure = match spawned.and_then(|child| wait_bounded(child, timeout)) {
        Ok(Some(status)) if status.success() => None,
        Ok(Some(status)) => Some(describe(status)),
        Ok(None) => Some(format!("spawnSync {shell} ETIMEDOUT")),
        Err(error) => Some(error.to_string()),
    };
    match &failure {
        Some(why) => log(&format!("[primary] replica {what} command failed ({why})")),
        None => log(&format!("[primary] replica {what} command ok")),
    }
    failure
}

pub(super) fn describe(status: ExitStatus) -> String {
    #[cfg(unix)]
    if let Some(signal) = std::os::unix::process::ExitStatusExt::signal(&status) {
        let name = match signal {
            libc::SIGKILL => "SIGKILL".to_string(),
            libc::SIGTERM => "SIGTERM".to_string(),
            libc::SIGINT => "SIGINT".to_string(),
            libc::SIGHUP => "SIGHUP".to_string(),
            other => other.to_string(),
        };
        return format!("exit null, signal {name}");
    }
    format!("exit {}, signal null", status.code().map_or_else(|| "null".into(), |c| c.to_string()))
}
