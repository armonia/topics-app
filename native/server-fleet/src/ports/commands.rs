//! What `commands` needs from other slices and from the `processes` area.
//! [`Host`] is wired by the integrator; [`fake::FakeHost`] serves the tests.

use std::collections::{HashMap, HashSet};
use std::io;
use std::path::Path;

use serde_json::Value;

use crate::api::commands::{CommandProcessGroup, ForgottenEnd, ScriptProcess, StdoutFile};

/// The part of a row `lib/log-cursor.ts` works on.
#[derive(Debug, Clone, Default, PartialEq)]
pub struct LogBuffer {
    pub output: Vec<String>,
    pub output_bytes: u64,
    pub dropped_lines: u64,
    pub pending_line: String,
}

/// A followed file (`lib/file-tail.ts`).
pub trait Tail: Send {
    fn path(&self) -> &Path;
    fn offset(&self) -> u64;
    /// What the file gained and how many bytes were skipped.
    fn read(&mut self) -> (String, u64);
    /// Cuts the file to its last `keep` bytes (`shrinkLog`).
    fn shrink(&mut self, keep: u64);
}

/// What `stdoutTargetOf` answers.
#[derive(Debug, Clone, PartialEq)]
pub enum StdoutTarget {
    File { path: String, append: bool },
    Unresolved { target: String, reason: String },
}

/// What `wakeOwedAtExit` decides on.
#[derive(Debug, Clone, PartialEq)]
pub struct ExitWake<'a> {
    pub wake: bool,
    pub topic_id: Option<&'a str>,
    pub stopped: bool,
    pub watched_by_session: bool,
}

/// The request handed to `requestProcessExitWake`.
pub struct WakeRequest {
    pub process_id: String,
    pub topic_id: String,
    pub label: String,
    pub exit_code: Option<i64>,
    pub timed_out_after_minutes: Option<u64>,
    pub started_at: String,
    pub duration_ms: Option<i64>,
    pub lines: Vec<String>,
    pub settle: Box<dyn Fn() + Send + Sync>,
    pub owed: Box<dyn Fn() -> bool + Send + Sync>,
    pub fail: Box<dyn Fn() + Send + Sync>,
}

/// Calls into code this area does not own. Every method may be called from any
/// thread; none of them is called while the registry is locked unless its
/// documentation says it is pure.
pub trait Host: Send + Sync + 'static {
    // ── files (atomic-write, state-file, log-cursor, file-tail) ──────────
    /// `writeFileAtomic`.
    fn write_file_atomic(&self, path: &Path, data: &str) -> io::Result<()>;
    /// `readJsonStateFile`: a torn file is set aside and reads as `None`.
    fn read_json_state_file(&self, path: &Path, label: &str) -> Option<Value>;
    /// `appendToLogBuffer` (pure).
    fn append_to_log_buffer(&self, buffer: &mut LogBuffer, text: &str, max_bytes: u64, whole: bool);
    /// `flushLogBuffer` (pure).
    fn flush_log_buffer(&self, buffer: &mut LogBuffer);
    /// `openTail`.
    fn open_tail(&self, path: &Path, offset: u64) -> Box<dyn Tail>;
    /// `readFileEnd`: the last `max` bytes and the size; `None` without a file.
    fn read_file_end(&self, path: &Path, max: u64) -> Option<(String, u64)>;
    /// `stripAnsi` (pure).
    fn strip_ansi(&self, line: &str) -> String;

    // ── processes (the `processes` area) ─────────────────────────────────
    fn is_pid_alive(&self, pid: u32) -> bool;
    /// `watchPidExits` for one adopted process: calls `gone` once, when it is.
    fn watch_exit(&self, pid: u32, gone: Box<dyn FnOnce() + Send>);
    /// `killProcessTree`; returns at once, the escalation runs behind.
    fn kill_process_tree(&self, pid: u32, grace_ms: u64, group: bool);
    fn descendant_pids(&self, pid: u32) -> HashSet<u32>;
    /// `getListeningPorts`: `(port, pid)`.
    fn listening_ports(&self) -> Vec<(u16, u32)>;
    fn is_watched_by_session(&self, process_id: &str, session_key: &str) -> bool;
    /// `wakeOwedAtExit` (pure).
    fn wake_owed_at_exit(&self, exit: ExitWake<'_>) -> bool;
    /// `WAKE_TAIL_LINES`.
    fn wake_tail_lines(&self) -> usize;
    fn request_exit_wake(&self, request: WakeRequest);
    fn wake_delivered(&self, session_key: &str, process_id: &str) -> bool;

    // ── chat, board, agents, settings ────────────────────────────────────
    /// `augmentEnv(agentBaseEnv(), extra)`.
    fn command_env(&self, extra: Vec<(String, String)>) -> HashMap<String, String>;
    fn apply_job_quota(&self, session_key: &str, env: &mut HashMap<String, String>);
    /// The parent's session of a sub-agent that was not adopted, else `None`.
    fn replaceable_parent_session(&self, session_key: &str) -> Option<String>;
    /// `commandLabel` (pure).
    fn command_label(&self, command: &str, description: Option<&str>) -> String;
    /// `stdoutTargetOf`.
    fn stdout_target_of(&self, command: &str, cwd: &str) -> Option<StdoutTarget>;
    /// `resolveCommandMaxMinutes`.
    fn command_max_minutes(&self) -> u64;
    /// `topicIdOfSubject` (pure).
    fn topic_id_of_subject(&self, subject: &str) -> Option<String>;
    /// `isTopicsSpawned` (pure).
    fn is_topics_spawned(&self, source: Option<&str>) -> bool;
    /// `commandLife(group) === "dead"` (`schedule/command-life.ts`).
    fn job_group_is_dead(&self, group: Option<&CommandProcessGroup>) -> bool;
    /// `closeRegistryRun`: the row of `command_runs` (not owned here).
    fn close_registry_run(&self, row: &ScriptProcess);
    /// `noteRunAlive`.
    fn note_run_alive(&self, process_id: &str);
    /// The service watch (`lib/command-services.ts`): addresses of a row (pure).
    fn listen_of(&self, process_id: &str) -> Option<Vec<Value>>;
    fn forget_service(&self, process_id: &str);
    fn kick_services(&self);
    /// `pushBackgroundChanged`.
    fn push_background_changed(&self, session_key: &str, topic_id: Option<&str>);
    /// `ctx.broadcastToAll`.
    fn publish(&self, frame: Value);
    /// A run that left the recent list (for tests and diagnostics).
    fn forgot_end(&self, _end: &ForgottenEnd) {}
}

/// The stdout file a row follows, as its metadata keeps it.
pub fn follow_fields(target: Option<StdoutTarget>, size_of: impl Fn(&str) -> u64) -> StdoutFile {
    match target {
        None => StdoutFile::default(),
        Some(StdoutTarget::Unresolved { target, reason }) => {
            StdoutFile { follow: None, unfollowed: Some(serde_json::json!({ "target": target, "reason": reason })) }
        }
        Some(StdoutTarget::File { path, append }) => {
            let from = if append { size_of(&path) } else { 0 };
            StdoutFile { follow: Some(crate::api::commands::Follow { path, from }), unfollowed: None }
        }
    }
}

pub mod fake;
