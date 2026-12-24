//! `server/lib/session-policy.ts`: what a chat may do on its own, read once for
//! the two doors a shell command goes through, the permission request and the
//! start of a `run_command`.

use std::collections::VecDeque;
use std::sync::{Mutex, PoisonError};

use rusqlite::{Connection, OptionalExtension};
use serde_json::json;

use super::policy::{effective_policy_for_topic, PermissionPolicy};
use super::reviewer::{fixed_refusal, ReviewRequest, RUN_COMMAND_TOOL};

#[derive(Debug, Clone, Default)]
pub struct SessionPolicy {
    pub project_path: Option<String>,
    /// `None`: no topic row behind this key; the caller reads the legacy level.
    pub policy: Option<PermissionPolicy>,
}

impl SessionPolicy {
    pub fn reviewing(&self) -> bool {
        self.policy == Some(PermissionPolicy::Review)
    }

    /// The effective policy decides, not a leftover legacy level; `legacy` answers
    /// only where there is no row.
    pub fn free(&self, legacy: impl FnOnce() -> bool) -> bool {
        self.policy.map_or_else(legacy, |p| p == PermissionPolicy::Yolo)
    }
}

pub fn session_policy(db: &Connection, session_key: &str) -> SessionPolicy {
    let row = db
        .query_row("SELECT permission_policy, project_path FROM topics WHERE session_key = ? LIMIT 1", [session_key], |r| {
            Ok((r.get::<_, Option<String>>(0)?, r.get::<_, Option<String>>(1)?))
        })
        .optional()
        .ok()
        .flatten();
    let Some((own, project_path)) = row else { return SessionPolicy::default() };
    let policy = effective_policy_for_topic(db, own.as_deref(), project_path.as_deref());
    SessionPolicy { project_path, policy: Some(policy) }
}

/// The `run_command` calls the reviewer let through and that have not started yet.
static REVIEWED_COMMANDS: Mutex<VecDeque<(String, String, String)>> = Mutex::new(VecDeque::new());
const MAX_REVIEWED_COMMANDS: usize = 500;

fn key(session_key: &str, command: &str, cwd: &str) -> (String, String, String) {
    (session_key.into(), command.trim().into(), cwd.into())
}

pub fn remember_reviewed_command(session_key: &str, command: &str, cwd: &str) {
    let mut list = REVIEWED_COMMANDS.lock().unwrap_or_else(PoisonError::into_inner);
    let key = key(session_key, command, cwd);
    if list.len() >= MAX_REVIEWED_COMMANDS {
        list.pop_front();
    }
    if !list.contains(&key) {
        list.push_back(key);
    }
}

fn take_reviewed_command(session_key: &str, command: &str, cwd: &str) -> bool {
    let mut list = REVIEWED_COMMANDS.lock().unwrap_or_else(PoisonError::into_inner);
    let key = key(session_key, command, cwd);
    list.iter().position(|k| *k == key).and_then(|at| list.remove(at)).is_some()
}

/// The words the agent reads, the same at both doors.
pub fn fixed_refusal_notice(tool_name: &str, refusal: &str) -> String {
    format!("permission for {tool_name} refused by a fixed rule: {refusal}")
}

/// Why a `run_command` may not start, or `None`. Only the fixed rules; a leased
/// push needs the reviewer to have judged it on the permission request.
/// `legacy_free` answers only where there is no topic row.
pub fn command_start_refusal(
    db: &Connection,
    session_key: &str,
    command: &str,
    cwd: &str,
    production_root: Option<&str>,
    legacy_free: impl FnOnce() -> bool,
) -> Option<String> {
    let session = session_policy(db, session_key);
    let reviewing = session.reviewing();
    let reviewed = take_reviewed_command(session_key, command, cwd);
    let request = ReviewRequest {
        tool_name: RUN_COMMAND_TOOL.into(),
        input: Some(json!({ "command": command })),
        cwd: Some(cwd.into()),
        production_root: production_root.map(str::to_string),
        ..Default::default()
    };
    fixed_refusal(&request, !reviewing && session.free(legacy_free), reviewing && reviewed)
        .map(|refusal| fixed_refusal_notice(RUN_COMMAND_TOOL, &refusal))
}
