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
}

/// The registry is keyed by type: this is the type.
#[derive(Clone)]
pub struct TerminalsHandle(pub Arc<dyn TerminalPort>);
