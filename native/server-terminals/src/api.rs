//! What the rest of the server asks of the live terminals. The roster is owned by
//! one implementation in this crate; neighbours find it in the registry as
//! [`TerminalsHandle`] and never touch the PTY bridge themselves.

use std::future::Future;
use std::pin::Pin;
use std::sync::Arc;

use serde_json::Value;

pub type Pending<'a, T> = Pin<Box<dyn Future<Output = T> + Send + 'a>>;

/// A refusal as the HTTP routes of Bun would word it.
#[derive(Debug, Clone, PartialEq)]
pub struct TerminalError {
    pub status: u16,
    pub message: String,
}

#[derive(Debug, Clone, Default, PartialEq)]
pub struct TerminalInfo {
    pub id: String,
    pub name: String,
    pub cwd: String,
    pub session_type: String,
    pub topic_id: Option<String>,
    /// The orchestrator that spawned this terminal as a sub-agent.
    pub parent_session_key: Option<String>,
    pub claude_session_id: Option<String>,
    pub pty_pid: Option<i64>,
    pub busy: bool,
    pub created_at: String,
}

pub trait TerminalPort: Send + Sync {
    /// `createSession` of `server/routes/terminal-session-create.ts`; `request`
    /// holds its arguments under their camelCase names.
    fn create(&self, request: Value) -> Pending<'_, Result<TerminalInfo, TerminalError>>;
    fn get(&self, id: &str) -> Option<TerminalInfo>;
    fn list(&self) -> Vec<TerminalInfo>;
    /// Raw bytes to the PTY, as a key press.
    fn write(&self, id: &str, data: String) -> Pending<'_, Result<(), TerminalError>>;
    /// The rendered screen as text; `None` when there is no such terminal.
    fn screen(&self, id: &str) -> Pending<'_, Option<String>>;
    /// The scrollback the bridge holds; `None` when there is no such terminal.
    fn buffer(&self, id: &str) -> Pending<'_, Option<String>>;
    /// Retires the terminal and kills its PTY. `false`: there was none.
    fn close(&self, id: &str) -> Pending<'_, bool>;
    /// Called once per terminal whose process ended, with its exit code.
    fn on_exit(&self, listener: Box<dyn Fn(&TerminalInfo, Option<i64>) + Send + Sync>);

    // Added after the first eight, with defaults so that a stand-in of a neighbour
    // does not have to answer them. The roster of this crate overrides them all.

    /// `writeTopicsTerminal`: a long text goes to an agent TUI as one paste and
    /// its trailing Enter follows. `false`: the session is gone.
    fn submit(&self, _id: &str, _text: String) -> bool {
        false
    }
    /// Kills the PTY and keeps the pane: the bridge's `exit` frame does the rest.
    fn kill_pty(&self, _id: &str, _reason: &str, _caller: &str) {}
    /// `(cols, rows)`.
    fn size(&self, _id: &str) -> Option<(u16, u16)> {
        None
    }
    /// The fingerprint of a sub-agent's opening prompt.
    fn set_spawn_prompt_snippet(&self, _id: &str, _snippet: Option<String>) {}
    /// Moves a pane's resume id, row included, and announces the roster.
    fn set_claude_session_id(&self, _id: &str, _claude_session_id: &str) {}
    /// `false` while the roster of the boot is still being compared with the bridge.
    fn roster_reconciled(&self) -> bool {
        false
    }
    /// `broadcastTerminalSessions`.
    fn refresh_roster(&self) {}
    /// `listTopicsLiveTerminals`.
    fn live_rows(&self) -> Vec<Value> {
        Vec::new()
    }
    /// `listTerminalOwners`.
    fn owners(&self) -> Vec<Value> {
        Vec::new()
    }
    /// `getAgentPtyCliPids`.
    fn agent_cli_pids(&self) -> Vec<Value> {
        Vec::new()
    }
    fn claude_sessions_for_detection(&self) -> Vec<Value> {
        Vec::new()
    }
    /// `listTerminalSessionSnapshot`.
    fn session_snapshot(&self) -> Vec<Value> {
        Vec::new()
    }
    fn attached_count(&self) -> usize {
        0
    }
    fn busy_agent_count(&self) -> usize {
        0
    }
    /// `liveTerminalCwds`, for the worktree sweep.
    fn live_cwds(&self) -> Vec<String> {
        Vec::new()
    }
    /// `getClaudeSessionPtyIdleMs`.
    fn claude_pty_idle_ms(&self, _claude_session_id: &str) -> Option<i64> {
        None
    }
    /// A hook from a session id no pane knows is what a `/clear` sends first.
    fn note_claude_hook_session(&self, _claude_session_id: &str) {}
    /// `autoNameClaudeSession`.
    fn auto_name_claude(&self, _claude_session_id: &str, _transcript_path: Option<&str>) {}
    /// `retireTerminalSession(id, 'swept')`.
    fn retire_swept(&self, _id: &str) -> bool {
        false
    }
    /// `tryParkSession` of a finished sub-agent, whose turn its own transcript
    /// says is over; `before_kill` runs once every gate said yes.
    fn park_child(&self, _id: &str, _threshold_ms: i64, _before_kill: &dyn Fn()) -> bool {
        false
    }
    /// `parkIdleClaudeSessions`: `{parked, skipped}`.
    fn park_idle(&self, _threshold_ms: i64) -> Value {
        Value::Null
    }
    /// `parkOrphanSessions`.
    fn park_orphans(&self, _ids: &[String], _threshold_ms: i64) -> Value {
        Value::Null
    }
    /// `parkTerminalSession`, for `POST /api/test/terminal/:id/park`.
    fn park_for_test(&self, _id: &str, _exit_code: Option<i64>) -> bool {
        false
    }
    /// `orphanTerminalSession`, for the E2E router.
    fn orphan_for_test(&self, _id: &str, _session_type: &str) -> bool {
        false
    }
    /// The pane sockets of a revoked device, closed at once. How many there were.
    fn close_device_sockets(&self, _device_id: &str) -> usize {
        0
    }
}

/// The registry is keyed by type: this is the type.
#[derive(Clone)]
pub struct TerminalsHandle(pub Arc<dyn TerminalPort>);
