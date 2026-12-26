//! What the loops ask of the terminals, answered by the public port of
//! `server-terminals`. Built when a loop needs it, after every `install` ran.

use std::collections::HashSet;
use std::sync::Arc;

use serde_json::Value;
use topics_server_fleet::api::commands::DetectionSession;
use topics_server_fleet::api::processes::{Terminals, TerminalsPort};
use topics_server_terminals::api::TerminalsHandle;

use crate::App;

/// `ORPHAN_PARK_IDLE_MS` of `boot/post-listen.ts`.
const ORPHAN_PARK_IDLE_MS: i64 = 30 * 60_000;

struct Port(TerminalsHandle);

impl Terminals for Port {
    /// The pids of `getFleetSessionRefs`: the PTYs, then the chats' CLIs of the
    /// sessions that have no PTY.
    fn fleet_pids(&self) -> Vec<u32> {
        let mut seen = HashSet::new();
        let mut pids = Vec::new();
        for terminal in self.0 .0.list() {
            if let Some(pid) = terminal.pty_pid.and_then(|p| u32::try_from(p).ok()).filter(|p| *p > 0) {
                seen.insert(terminal.id);
                pids.push(pid);
            }
        }
        let chats = topics_server_providers::core::procs::list_session_cli_pids();
        pids.extend(chats.into_iter().filter(|(key, pid)| !key.is_empty() && *pid > 0 && !seen.contains(key)).map(|(_, pid)| pid));
        pids
    }

    fn agent_sessions(&self) -> Vec<DetectionSession> {
        self.0 .0.claude_sessions_for_detection().iter().filter_map(detection_session).collect()
    }

    fn roster(&self) -> Vec<(String, bool, bool)> {
        self.0 .0.session_snapshot().iter().filter_map(roster_row).collect()
    }

    fn park(&self, ids: &[String]) {
        self.0 .0.park_orphans(ids, ORPHAN_PARK_IDLE_MS);
    }
}

fn detection_session(row: &Value) -> Option<DetectionSession> {
    Some(DetectionSession {
        session_id: row["sessionId"].as_str()?.to_string(),
        pty_pid: row["ptyPid"].as_u64().and_then(|p| u32::try_from(p).ok())?,
        cwd: row["cwd"].as_str().unwrap_or_default().to_string(),
    })
}

/// A row that does not say whether a window shows it counts as shown: the census
/// only ever parks what it knows nobody looks at.
fn roster_row(row: &Value) -> Option<(String, bool, bool)> {
    Some((row["id"].as_str()?.to_string(), row["attached"].as_bool().unwrap_or(true), row["isSubAgent"].as_bool().unwrap_or(false)))
}

/// `None` when the terminals area is not installed.
pub(super) fn find(app: &App) -> Option<Arc<TerminalsPort>> {
    let handle = app.services.find::<TerminalsHandle>()?;
    Some(Arc::new(TerminalsPort(Arc::new(Port((*handle).clone())))))
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn the_rows_of_the_terminals_are_read_by_their_wire_names() {
        let found = detection_session(&json!({ "ptyPid": 42, "cwd": "/w", "sessionId": "s", "name": "n" })).expect("row");
        assert_eq!((found.session_id.as_str(), found.pty_pid, found.cwd.as_str()), ("s", 42, "/w"));
        assert_eq!(roster_row(&json!({ "id": "a", "attached": false, "isSubAgent": true })), Some(("a".into(), false, true)));
        assert_eq!(roster_row(&json!({ "id": "a" })), Some(("a".into(), true, false)));
    }
}
