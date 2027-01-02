//! `routes/processes-persist.ts`: `scripts.json`, the files beside each log and
//! the identity of a persisted pid.

use std::io::Read;
use std::path::PathBuf;
use std::process::{Command, Stdio};
use std::time::{Duration, Instant};

use serde_json::{json, Map, Value};
use topics_server_core::js;

use super::groups::lock;
use super::state::{Commands, ScriptProcess, State, SAVE_STATE_COALESCE_MS};

/// Stdout of a short command, or `None` when it cannot start or overruns.
pub(crate) fn output_within(mut command: Command, limit: Duration) -> Option<String> {
    let mut child = command.stdin(Stdio::null()).stdout(Stdio::piped()).stderr(Stdio::null()).spawn().ok()?;
    let deadline = Instant::now() + limit;
    loop {
        match child.try_wait() {
            Ok(Some(_)) => break,
            Ok(None) if Instant::now() < deadline => std::thread::sleep(Duration::from_millis(5)),
            _ => {
                let _ = child.kill();
                let _ = child.wait();
                return None;
            }
        }
    }
    let mut out = Vec::new();
    child.stdout.take()?.read_to_end(&mut out).ok()?;
    Some(String::from_utf8_lossy(&out).into_owned())
}

/// Which process `pid` is, `None` when it is gone: kept with its row and compared after a
/// restart. On Linux the mark of the kernel, elsewhere the start time `ps` tells.
pub(crate) fn pid_start_time(pid: i64) -> Option<String> {
    if cfg!(target_os = "linux") {
        return crate::chat_procs::started_of(u32::try_from(pid).ok()?);
    }
    lstart(pid)
}

/// Written by a server before the marks of the kernel: a date, with its spaces.
pub(super) fn is_lstart(stored: &str) -> bool {
    stored.contains(' ')
}

/// The same question in the words of `stored`, which an earlier server may have written.
pub(super) fn pid_start_like(pid: i64, stored: &str) -> Option<String> {
    if is_lstart(stored) { lstart(pid) } else { pid_start_time(pid) }
}

/// `ps -o lstart=`.
fn lstart(pid: i64) -> Option<String> {
    let mut ps = Command::new("ps");
    ps.args(["-o", "lstart=", "-p", &pid.to_string()]);
    let out = output_within(ps, Duration::from_secs(3))?;
    Some(out.trim().to_string()).filter(|s| !s.is_empty())
}

/// `readoptVerdict`: true to adopt. A pid alone is not an identity.
pub fn readopt_verdict(pid: Option<i64>, lstart: Option<&str>, probe: impl Fn(i64) -> Option<String>) -> bool {
    let Some(pid) = pid.filter(|p| *p > 0) else { return false };
    let Some(live) = probe(pid) else { return false };
    lstart.filter(|s| !s.is_empty()).is_some_and(|stored| live == stored)
}

#[cfg(test)]
mod tests {
    use super::*;

    /// @covers PROC-CLOCK-02
    #[cfg(unix)]
    #[test]
    fn a_row_of_an_earlier_server_is_read_in_its_own_words() {
        let pid = i64::from(std::process::id());
        let (date, now) = (lstart(pid).expect("ps"), pid_start_time(pid).expect("a mark"));
        assert!(is_lstart(&date));
        assert_eq!(is_lstart(&now), !cfg!(target_os = "linux"), "{now}");
        for stored in [&date, &now] {
            assert!(readopt_verdict(Some(pid), Some(stored), |pid| pid_start_like(pid, stored)), "{stored}");
        }
        for another in ["Mon Jan  5 10:00:00 2026", "cfb9b65c.1"] {
            assert!(!readopt_verdict(Some(pid), Some(another), |pid| pid_start_like(pid, another)), "{another}");
        }
    }
}

fn put(map: &mut Map<String, Value>, key: &str, value: Option<impl Into<Value>>) {
    if let Some(value) = value {
        map.insert(key.into(), value.into());
    }
}

/// The serialisable subset of a row (`PersistedScript`).
fn persisted(row: &ScriptProcess) -> Value {
    let mut out = Map::new();
    out.insert("processId".into(), json!(row.process_id));
    out.insert("scriptName".into(), json!(row.script_name));
    out.insert("command".into(), json!(row.command));
    out.insert("projectPath".into(), json!(row.project_path));
    out.insert("status".into(), json!(row.status));
    out.insert("pid".into(), json!(row.pid));
    put(&mut out, "pidLstart", row.pid_lstart.clone());
    out.insert("startedAt".into(), json!(row.started_at));
    put(&mut out, "completedAt", row.completed_at.clone());
    put(&mut out, "exitCode", row.exit_code);
    if let Some(cmd) = &row.cmd {
        out.insert("source".into(), json!("command"));
        let mut cmd = cmd.clone();
        cmd.closing = None;
        out.insert("cmd".into(), json!(cmd));
    }
    if let Some(card) = &row.card_run {
        out.insert("cardRun".into(), json!(card));
    }
    Value::Object(out)
}

impl Commands {
    pub(crate) fn file_of(&self, process_id: &str, extension: &str) -> PathBuf {
        self.dir.join("scripts").join(format!("{process_id}.{extension}"))
    }
    /// `logPathOf`.
    pub fn log_path(&self, process_id: &str) -> PathBuf {
        self.file_of(process_id, "log")
    }
    /// `exitPathOf`.
    pub fn exit_path(&self, process_id: &str) -> PathBuf {
        self.file_of(process_id, "exit")
    }
    /// `stderrPathOf`.
    pub fn stderr_path(&self, process_id: &str) -> PathBuf {
        self.file_of(process_id, "err")
    }
    /// `stdinPathOf`.
    pub fn stdin_path(&self, process_id: &str) -> PathBuf {
        self.file_of(process_id, "in")
    }
    /// `timeoutMarkPathOf`.
    pub fn timeout_mark_path(&self, process_id: &str) -> PathBuf {
        self.file_of(process_id, "timeout")
    }
    /// `persistPath`.
    pub fn persist_path(&self) -> PathBuf {
        self.dir.join("scripts.json")
    }

    /// `saveState`: calls within one window share one write.
    pub(crate) fn save(&self, state: &mut State) {
        state.response_cache = None;
        if state.save_pending {
            return;
        }
        state.save_pending = true;
        let me = self.me.clone();
        std::thread::spawn(move || {
            std::thread::sleep(Duration::from_millis(SAVE_STATE_COALESCE_MS));
            if let Some(commands) = me.upgrade() {
                commands.flush_state();
            }
        });
    }

    pub(crate) fn flush_locked(&self, state: &mut State) {
        if state.save_pending {
            state.save_pending = false;
            self.write_state_now(state);
        }
    }

    /// `flushState`: writes now if a save is pending (shutdown, readers of the file).
    pub fn flush_state(&self) {
        self.flush_locked(&mut lock(&self.state));
    }

    pub(crate) fn write_state_now(&self, state: &State) {
        // Detected processes and shells are never persisted: a pid read back
        // after a restart may belong to somebody else.
        let running: Vec<Value> = state
            .running
            .iter()
            .filter(|r| matches!(r.source.as_deref(), None | Some("script")) || r.cmd.is_some())
            .map(persisted)
            .collect();
        let data = json!({ "running": running, "recent": state.recent.iter().map(persisted).collect::<Vec<_>>(), "ended": state.forgotten });
        let path = self.persist_path();
        if let Err(error) = self.host.write_file_atomic(&path, &js::stringify(&data)) {
            eprintln!("[processes] saving {} failed: {error}", path.display());
        }
    }
}
