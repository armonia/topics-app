//! `server/lib/wake-adoption.ts`: who takes a turn the CLI opened by itself.
//! Writes one table: `system_chats`.

use crate::server::provider_hold::ProviderHolds;
use topics_server_core::rusqlite::{params, params_from_iter, Connection, OptionalExtension};

/// "adopt", "no-topic", "archived" or "stopped".
pub type WakeVerdict = &'static str;

/// A topic as the verdict reads it.
#[derive(Clone, Debug, Default, serde::Deserialize)]
pub struct WakeTopic {
    pub id: String,
    #[serde(default)]
    pub archived: Option<bool>,
    #[serde(default)]
    pub provider: Option<String>,
}

pub fn wake_verdict(
    topic: Option<&WakeTopic>,
    owned_by_running_task: impl FnOnce(&str) -> bool,
    stopped_child: impl FnOnce(&str) -> bool,
    launched_since_retired: Option<&dyn Fn(&str) -> bool>,
) -> WakeVerdict {
    let Some(topic) = topic else { return "no-topic" };
    if stopped_child(&topic.id) {
        return "stopped";
    }
    if topic.archived != Some(true) || owned_by_running_task(&topic.id) {
        return "adopt";
    }
    if launched_since_retired.is_some_and(|f| f(&topic.id)) {
        "adopt"
    } else {
        "archived"
    }
}

fn exists(db: &Connection, sql: &str, id: &str) -> topics_server_core::rusqlite::Result<bool> {
    Ok(db.query_row(sql, [id], |_| Ok(())).optional()?.is_some())
}

pub fn stopped_subagent_chat(db: &Connection, topic_id: &str) -> bool {
    exists(db, "SELECT 1 FROM subagents WHERE id = ? AND runtime = 'topics' AND state = 'stopped' LIMIT 1", topic_id).unwrap_or(false)
}

pub fn running_task_owns_topic(db: &Connection, topic_id: &str) -> bool {
    match exists(db, "SELECT 1 FROM tasks WHERE status = 'in_progress' AND assigned_topic_id = ? LIMIT 1", topic_id) {
        Ok(true) => return true,
        Ok(false) => {}
        Err(error) => {
            eprintln!("[wake] task ownership lookup failed for {topic_id}: {error}");
            return false;
        }
    }
    exists(
        db,
        "SELECT 1 FROM task_attempts a JOIN tasks t ON t.id = a.task_id
        WHERE a.topic_id = ? AND a.state = 'running' AND t.status = 'in_progress' LIMIT 1",
        topic_id,
    )
    .unwrap_or(false)
}

/// The launch a wake answers.
#[derive(Clone, Debug, serde::Deserialize)]
#[serde(untagged)]
pub enum WakeLaunch {
    StartedAt {
        #[serde(rename = "startedAt")]
        started_at: String,
    },
    Subagent {
        #[serde(rename = "subagentId")]
        subagent_id: String,
    },
    Task {
        #[serde(rename = "taskId")]
        task_id: String,
    },
}

/// The `retirements.reason` values a person writes.
pub const PERSON_ARCHIVE_REASONS: [&str; 3] = ["archive", "bulk-archive", "tab-close"];

fn launch_time(db: &Connection, topic_id: &str, session_key: &str, launch: &WakeLaunch) -> Option<String> {
    let at = |sql: &str, a: &str, b: &str| db.query_row(sql, [a, b], |r| r.get::<_, Option<String>>(0)).optional().ok().flatten().flatten();
    match launch {
        WakeLaunch::StartedAt { started_at } => Some(started_at.clone()),
        WakeLaunch::Subagent { subagent_id } => {
            at("SELECT created_at AS at FROM subagents WHERE id = ? AND parent_session_key = ?", subagent_id, session_key)
        }
        WakeLaunch::Task { task_id } => at("SELECT created_at AS at FROM tasks WHERE id = ? AND created_by_topic_id = ?", task_id, topic_id),
    }
}

/// Marks a chat the system created for work: "task", "attempt" or "subagent".
/// `at` is `new Date().toISOString()`.
pub fn mark_system_chat(db: &Connection, topic_id: &str, kind: &str, at: &str) {
    // A database without the table: nothing to mark.
    let _ = db.execute("INSERT OR IGNORE INTO system_chats (topic_id, kind, created_at) VALUES (?, ?, ?)", params![topic_id, kind, at]);
}

pub fn is_system_chat(db: &Connection, topic_id: &str) -> bool {
    exists(db, "SELECT 1 FROM system_chats WHERE topic_id = ? LIMIT 1", topic_id).unwrap_or(false)
}

/// Is an archived chat alive for this wake?
pub fn launched_since_retired(db: &Connection, topic_id: &str, session_key: &str, launch: Option<&WakeLaunch>) -> bool {
    let Some(launch) = launch else { return false };
    if is_system_chat(db, topic_id) {
        return false;
    }
    let Some(launched_at) = launch_time(db, topic_id, session_key, launch).filter(|at| !at.is_empty()) else { return false };
    let marks = PERSON_ARCHIVE_REASONS.map(|_| "?").join(", ");
    let sql = format!("SELECT retired_at AS at FROM retirements WHERE kind = 'topic' AND ref_id = ? AND reason IN ({marks}) LIMIT 1");
    let args = std::iter::once(topic_id).chain(PERSON_ARCHIVE_REASONS);
    let retired = db.query_row(&sql, params_from_iter(args), |r| r.get::<_, Option<String>>(0)).optional();
    match retired {
        // A row with no date compares as `null`, which every text is above.
        Ok(Some(None)) => true,
        // JavaScript compares strings by UTF-16 code units.
        Ok(Some(Some(at))) => launched_at.encode_utf16().gt(at.encode_utf16()),
        _ => false,
    }
}

/// What [`launching_chat_can_wake`] asks its caller.
pub trait CanWakeDeps {
    fn topic_by_session_key(&self, session_key: &str) -> Option<WakeTopic>;
    fn default_provider(&self) -> Option<String>;
}

/// The `canWake` of the launch-answering wakes: "wake", "wait" or "row".
pub fn launching_chat_can_wake(
    db: &Connection,
    deps: &dyn CanWakeDeps,
    holds: &ProviderHolds,
    session_key: &str,
    launch: Option<&WakeLaunch>,
) -> &'static str {
    let Some(topic) = deps.topic_by_session_key(session_key) else { return "row" };
    let verdict = wake_verdict(
        Some(&topic),
        |id| running_task_owns_topic(db, id),
        |id| stopped_subagent_chat(db, id),
        Some(&|id| launched_since_retired(db, id, session_key, launch)),
    );
    if verdict != "adopt" {
        return "row";
    }
    let provider = topic
        .provider
        .filter(|p| !p.is_empty())
        .or_else(|| deps.default_provider().filter(|p| !p.is_empty()))
        .unwrap_or_else(|| "claude-code".to_string());
    if holds.is_provider_held(&provider, holds.now()) {
        "wait"
    } else {
        "wake"
    }
}
