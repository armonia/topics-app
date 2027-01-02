//! `server/lib/wake-adoption.ts`: who takes a turn the CLI opened by itself.
//! Writes one table: `system_chats`.

use crate::server::provider_hold::ProviderHolds;
use topics_server_core::rusqlite::{self, params, params_from_iter, Connection, OptionalExtension};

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

/// A native child at work again in a chat its own earlier end archived: a goal or a
/// wake opened the turn, which puts the row back to `running` and leaves the chat
/// archived. A person's archive writes another reason.
fn child_back_at_work(db: &Connection, topic_id: &str) -> bool {
    let sql = "SELECT 1 FROM subagents s JOIN retirements r ON r.kind = 'topic' AND r.ref_id = s.id
        WHERE s.id = ? AND s.runtime = 'topics' AND s.state = 'running' AND r.reason = 'subagent-end' LIMIT 1";
    exists(db, sql, topic_id).unwrap_or(false)
}

/// May the server carry on, after a restart, the turn this chat has in flight?
/// An open chat always. A child back at work too ([`child_back_at_work`]). An archived one when its last message arrived after a
/// person archived it: a channel chat is archived to stay out of the sidebar
/// while people keep writing in it. Archived with the turn already in flight, it
/// stays closed.
pub fn chat_takes_turns(db: &Connection, topic_id: Option<&str>, archived: bool, session_key: &str) -> bool {
    if !archived {
        return true;
    }
    let Some(topic_id) = topic_id.filter(|id| !id.is_empty()) else { return false };
    if child_back_at_work(db, topic_id) {
        return true;
    }
    let last = db
        .query_row("SELECT timestamp FROM messages WHERE session_key = ? AND role = 'user' ORDER BY rowid DESC LIMIT 1", [session_key], |r| r.get::<_, Option<String>>(0))
        .optional();
    let Ok(Some(Some(started_at))) = last else { return false };
    launched_since_retired(db, topic_id, session_key, Some(&WakeLaunch::StartedAt { started_at }))
}

/// [`chat_takes_turns`] by session key; a chat that does not exist takes none.
/// The one answer for every wait a chat leaves open: a copy that looked only at
/// `archived` cancelled every pull request wait of the channel chats.
/// A stopped sub-agent takes none: woken, it worked with no ceiling and told nobody.
pub fn session_takes_turns(db: &Connection, session_key: &str) -> rusqlite::Result<bool> {
    let chat = db
        .query_row("SELECT id, archived FROM topics WHERE session_key = ?", [session_key], |r| Ok((r.get::<_, String>(0)?, r.get::<_, Option<i64>>(1)?)))
        .optional()?;
    Ok(chat.is_some_and(|(id, archived)| !stopped_subagent_chat(db, &id) && chat_takes_turns(db, Some(&id), archived.unwrap_or(0) != 0, session_key)))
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

#[cfg(test)]
mod chat_takes_turns_tests {
    use super::*;

    #[test]
    fn an_archived_chat_takes_turns_only_while_it_is_written_in() {
        let db = Connection::open_in_memory().unwrap();
        db.execute_batch(
            "CREATE TABLE messages (session_key TEXT, role TEXT, timestamp TEXT);
             CREATE TABLE retirements (kind TEXT, ref_id TEXT, reason TEXT, retired_at TEXT);
             CREATE TABLE system_chats (topic_id TEXT, kind TEXT, created_at TEXT);
             INSERT INTO retirements VALUES ('topic', 't', 'tab-close', '2026-01-02T00:00:00.000Z');
             INSERT INTO messages VALUES ('s', 'user', '2026-01-01T00:00:00.000Z');",
        )
        .unwrap();
        let takes = |archived| chat_takes_turns(&db, Some("t"), archived, "s");
        assert!(takes(false));
        assert!(!takes(true), "archived with the turn already in flight");
        db.execute_batch("INSERT INTO messages VALUES ('s', 'assistant', '2026-01-03T00:00:00.000Z');").unwrap();
        assert!(!takes(true), "the machine's own rows do not reopen it");
        db.execute_batch("INSERT INTO messages VALUES ('s', 'user', '2026-01-03T00:00:00.000Z');").unwrap();
        assert!(takes(true));
        db.execute_batch("CREATE TABLE topics (id TEXT, session_key TEXT, archived INTEGER); INSERT INTO topics VALUES ('t', 's', 1);").unwrap();
        assert_eq!((session_takes_turns(&db, "s"), session_takes_turns(&db, "nobody")), (Ok(true), Ok(false)));
        db.execute_batch("CREATE TABLE subagents (id TEXT, runtime TEXT, state TEXT); INSERT INTO topics VALUES ('c', 'child', 0); INSERT INTO subagents VALUES ('c', 'topics', 'running');").unwrap();
        assert_eq!(session_takes_turns(&db, "child"), Ok(true), "a child at work");
        db.execute_batch("UPDATE subagents SET state = 'stopped';").unwrap();
        assert_eq!(session_takes_turns(&db, "child"), Ok(false), "a stopped child is not woken by the wait it left open");
        mark_system_chat(&db, "t", "task", "2026-01-01T00:00:00.000Z");
        assert!(!takes(true), "a chat the system made was never archived by a person");

        let child = |state: &str, reason: &str| {
            db.execute_batch(&format!("UPDATE subagents SET state = '{state}'; DELETE FROM retirements WHERE ref_id = 'c'; INSERT INTO retirements VALUES ('topic', 'c', '{reason}', '2026-01-01T00:00:00.000Z');")).unwrap();
            chat_takes_turns(&db, Some("c"), true, "child")
        };
        assert!(child("running", "subagent-end"), "archived by its own earlier end, then at work again");
        assert!(!child("running", "archive"), "a person archived it");
        assert!(!child("retired", "subagent-end"), "it is over");
        assert!(!child("stopped", "subagent-end"), "it was stopped");
    }
}
