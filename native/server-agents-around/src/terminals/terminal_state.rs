//! `server/routes/terminal-state.ts`: the roster of live terminals and the
//! per-session marks, as one value the host owns.

use std::collections::HashSet;

use indexmap::IndexMap;

#[derive(Debug, Clone, Default)]
pub struct TerminalSession {
    pub id: String,
    pub name: String,
    /// `default`, `auto` or `user` (a manual rename, never overwritten).
    pub name_source: String,
    pub created_at: String,
    pub cwd: String,
    pub command: String,
    pub cols: u16,
    pub rows: u16,
    pub topic_id: Option<String>,
    pub kind: String,
    pub skip_permissions: bool,
    pub claude_session_id: Option<String>,
    /// Pid of the PTY's root process, as the bridge reports it.
    pub pty_pid: Option<i64>,
    /// The orchestrator that spawned this session as a sub-agent.
    pub parent_session_key: Option<String>,
    pub spawn_prompt_snippet: Option<String>,
}

#[derive(Debug, Clone, Copy, Default, PartialEq)]
pub struct TerminalActivity {
    pub busy: bool,
    /// When the busy session goes idle if nothing else arrives.
    pub idle_at: Option<i64>,
    pub last_at: i64,
}

/// `R` is whatever the host shares between concurrent revives of one id.
pub struct TerminalState<R = ()> {
    /// Insertion order, as the TypeScript `Map`.
    pub sessions: IndexMap<String, TerminalSession>,
    /// Attached sockets per session, by an id of the host.
    pub session_sockets: IndexMap<String, HashSet<u64>>,
    pub reloading: HashSet<String>,
    /// Ids the idle park asked the bridge to kill: their exit code is not a diagnosis.
    pub parked_by_server: HashSet<String>,
    pub reviving: IndexMap<String, R>,
    pub activity: IndexMap<String, TerminalActivity>,
    /// Tears down the browser context `term-<id>` of a deleted terminal.
    pub browser_closer: Option<Box<dyn Fn(&str) + Send + Sync>>,
    /// Answers whether memory is at its ceiling.
    pub mem_pressure: Option<Box<dyn Fn() -> bool + Send + Sync>>,
}

impl<R> Default for TerminalState<R> {
    fn default() -> Self {
        TerminalState {
            sessions: IndexMap::new(),
            session_sockets: IndexMap::new(),
            reloading: HashSet::new(),
            parked_by_server: HashSet::new(),
            reviving: IndexMap::new(),
            activity: IndexMap::new(),
            browser_closer: None,
            mem_pressure: None,
        }
    }
}
