//! What the live terminals tell and ask of areas other crates own. The wiring
//! implements this over the registry; a neighbour that is not there is said out
//! loud by it, never answered with something made up.

use serde_json::Value;

/// What the park sweep needs from the phase tracker.
#[derive(Debug, Clone, Default)]
pub struct TrackedState {
    pub phase: Option<String>,
    pub awaiting_human: bool,
}

/// A terminal as the phase tracker and the sub-agent runtime are told of it.
#[derive(Debug, Clone, Default)]
pub struct EndedTerminal {
    pub id: String,
    pub name: String,
    pub cwd: String,
    pub created_at: String,
    pub claude_session_id: Option<String>,
    pub parent_session_key: Option<String>,
    pub spawn_prompt_snippet: Option<String>,
}

pub trait Neighbours: Send + Sync + 'static {
    /// A frame for every app window (`ctx.broadcastToAll`).
    fn broadcast(&self, frame: Value);

    // `server-claude-code`, the phase tracker.
    fn register_session(&self, claude_session_id: &str, cwd: &str);
    fn drop_session(&self, claude_session_id: &str);
    fn note_dormant(&self, claude_session_id: &str);
    fn note_pty_activity(&self, claude_session_id: &str);
    fn note_pty_crash(&self, claude_session_id: &str, exit_code: i32);
    fn tracked_state(&self, claude_session_id: &str) -> Option<TrackedState>;

    // `server-attention`.
    fn attention_activity(&self, id: &str, kind: &str, claude_session_id: Option<&str>, busy: bool);
    fn attention_exited(&self, id: &str, by_person: bool);
    fn attention_closed(&self, id: &str);

    // `server-native-agent`, the sub-agent runtime.
    fn child_phase(&self, id: &str) -> Option<Value>;
    fn report_child_end(&self, child: EndedTerminal, exit_code: Option<i64>, how: &str);

    /// The roster of the boot is compared with the bridge: the first time only.
    fn roster_ready(&self);

    /// Closes the browser context a terminal opened (`term-<id>`).
    fn close_browser(&self, context_id: &str);
    /// Topics holds one of this session's commands stopped (the swap freezer).
    fn holds_frozen_tree(&self, id: &str) -> bool;
    /// `resolveProjectPath`: the real path when it is inside a known project.
    /// Asked only for a folder a paired device sends; `None` refuses it.
    fn resolve_project_path(&self, path: &str) -> Option<String>;
    /// The machine's memory is at its ceiling; `None`: nobody to ask.
    fn memory_at_ceiling(&self) -> Option<bool>;
}
