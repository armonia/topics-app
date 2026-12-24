//! `server/routes/terminal-shared.ts`: the roster frame of the terminals and
//! the handles it is built from. The Claude session tracker, which this module
//! only holds for the others, stays with the terminal slice.

use std::sync::Arc;

use serde_json::{json, Map, Value};

use crate::ports::{TerminalRoster, WorktreeBranches};
use crate::shared::provider_hold::truthy;

type Broadcast = Arc<dyn Fn(Value) + Send + Sync>;

#[derive(Default)]
pub struct TerminalShared {
    broadcast: Option<Broadcast>,
    worktrees: Option<Arc<dyn WorktreeBranches>>,
    /// The roster was compared with the truth: an empty one can be believed.
    pub roster_reconciled: bool,
}

impl TerminalShared {
    pub fn set_terminal_broadcast(&mut self, broadcast: Broadcast) {
        self.broadcast = Some(broadcast);
    }

    pub fn set_terminal_worktree_store(&mut self, store: Arc<dyn WorktreeBranches>) {
        self.worktrees = Some(store);
    }

    pub fn set_roster_reconciled(&mut self, reconciled: bool) {
        self.roster_reconciled = reconciled;
    }

    /// The branch of the worktree checked out at exactly this path.
    pub fn branch_of_cwd(&self, cwd: Option<&str>) -> Option<String> {
        let cwd = cwd.filter(|c| !c.is_empty())?;
        self.worktrees.as_ref()?.branch_at(cwd).ok().flatten()
    }

    pub fn broadcast_terminal_sessions(&self, roster: &dyn TerminalRoster) {
        if let Some(broadcast) = &self.broadcast {
            broadcast(sessions_frame(roster, self.roster_reconciled));
        }
    }
}

/// The `terminal:sessions` frame.
pub fn sessions_frame(roster: &dyn TerminalRoster, reconciled: bool) -> Value {
    let sessions: Vec<Value> = roster
        .sessions()
        .iter()
        .map(|s| {
            let id = s.get("id").and_then(Value::as_str).unwrap_or("");
            let mut out = Map::new();
            // An absent field is `undefined`: JSON leaves it out.
            let copy = |out: &mut Map<String, Value>, key: &str| {
                if let Some(v) = s.get(key) {
                    out.insert(key.to_string(), v.clone());
                }
            };
            for key in ["id", "name", "createdAt", "cwd", "command"] {
                copy(&mut out, key);
            }
            out.insert("clients".into(), roster.socket_count(id).into());
            copy(&mut out, "topicId");
            copy(&mut out, "type");
            let or_null = |key: &str| s.get(key).filter(|v| truthy(Some(v))).cloned().unwrap_or(Value::Null);
            out.insert("claudeSessionId".into(), or_null("claudeSessionId"));
            out.insert("parentSessionKey".into(), or_null("parentSessionKey"));
            if truthy(s.get("parentSessionKey")) {
                if let Some(phase) = roster.child_phase(id) {
                    out.insert("subAgentPhase".into(), phase);
                }
            }
            out.insert("busy".into(), roster.busy(id).unwrap_or(false).into());
            Value::Object(out)
        })
        .collect();
    json!({ "type": "terminal:sessions", "sessions": sessions, "reconciled": reconciled })
}
