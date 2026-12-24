//! `server/services/global-orchestrator-session.ts`: the durable registry of
//! the one global orchestrator topic. This crate is the writer of
//! `global_orchestrator_sessions`. Every read fails closed.

use serde::Serialize;
use serde_json::Value;
use topics_server_core::rusqlite::{params, Connection};

use super::util::{row, rows, text, truthy};
use crate::ports::OrchestratorHost;

pub const GLOBAL_ORCHESTRATOR_SCOPE: &str = "global";

#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct GlobalOrchestratorSession {
    pub scope: &'static str,
    pub topic_id: String,
    pub created_at: String,
    pub updated_at: String,
}

fn to_session(r: &Value) -> GlobalOrchestratorSession {
    let get = |k| text(r, k).unwrap_or_default().to_string();
    GlobalOrchestratorSession { scope: GLOBAL_ORCHESTRATOR_SCOPE, topic_id: get("topic_id"), created_at: get("created_at"), updated_at: get("updated_at") }
}

fn one(db: &Connection, sql: &str, key: &str) -> Option<GlobalOrchestratorSession> {
    if key.is_empty() {
        return None;
    }
    row(db, sql, params![GLOBAL_ORCHESTRATOR_SCOPE, key]).ok().flatten().map(|r| to_session(&r))
}

pub fn session_by_topic_id(db: &Connection, topic_id: &str) -> Option<GlobalOrchestratorSession> {
    one(db, "SELECT scope, topic_id, created_at, updated_at FROM global_orchestrator_sessions WHERE scope = ? AND topic_id = ? LIMIT 1", topic_id)
}

pub fn session_by_session_key(db: &Connection, session_key: &str) -> Option<GlobalOrchestratorSession> {
    one(
        db,
        "SELECT registry.scope, registry.topic_id, registry.created_at, registry.updated_at FROM global_orchestrator_sessions AS registry JOIN topics ON topics.id = registry.topic_id WHERE registry.scope = ? AND topics.session_key = ? LIMIT 1",
        session_key,
    )
}

/// The usable capability: only while the topic is unbound, top level and on Codex.
pub fn eligible_session_by_session_key(db: &Connection, session_key: &str) -> Option<GlobalOrchestratorSession> {
    one(
        db,
        "SELECT registry.scope, registry.topic_id, registry.created_at, registry.updated_at FROM global_orchestrator_sessions AS registry JOIN topics ON topics.id = registry.topic_id WHERE registry.scope = ? AND topics.session_key = ? AND topics.project_path IS NULL AND topics.worktree_id IS NULL AND topics.parent_id IS NULL AND topics.provider = 'codex' LIMIT 1",
        session_key,
    )
}

pub fn is_global_orchestrator_topic(db: &Connection, topic_id: &str) -> bool {
    session_by_topic_id(db, topic_id).is_some()
}

pub fn is_global_orchestrator_session(db: &Connection, session_key: &str) -> bool {
    session_by_session_key(db, session_key).is_some()
}

pub fn is_eligible_global_orchestrator_session(db: &Connection, session_key: &str) -> bool {
    eligible_session_by_session_key(db, session_key).is_some()
}

pub fn list_global_orchestrator_topic_ids(db: &Connection) -> Vec<String> {
    let sql = "SELECT topic_id FROM global_orchestrator_sessions WHERE scope = ?";
    let found = rows(db, sql, params![GLOBAL_ORCHESTRATOR_SCOPE]).unwrap_or_default();
    found.iter().filter_map(|r| text(r, "topic_id").map(str::to_string)).collect()
}

/// The registry's marker on a topic going to the client; a forged one is stripped.
pub fn present_global_orchestrator_topic(db: &Connection, mut topic: Value) -> Value {
    let marked = is_global_orchestrator_topic(db, text(&topic, "id").unwrap_or_default());
    if let Some(map) = topic.as_object_mut() {
        if !marked {
            map.shift_remove("isGlobalOrchestrator");
        } else if !map.get("isGlobalOrchestrator").is_some_and(truthy) {
            map.insert("isGlobalOrchestrator".into(), true.into());
        }
    }
    topic
}

#[derive(Debug, Clone, PartialEq)]
pub enum OrchestratorError {
    /// `GlobalOrchestratorSessionIntegrityError`.
    Integrity(String),
    /// `GlobalOrchestratorTopicInvariantError`.
    Invariant(String),
    Other(String),
}

impl std::fmt::Display for OrchestratorError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::Integrity(id) => write!(f, "Global orchestrator registry points to missing topic {id}"),
            Self::Invariant(m) | Self::Other(m) => f.write_str(m),
        }
    }
}

fn assert_shape(topic: &Value) -> Result<(), OrchestratorError> {
    let has = |k: &str| topic.get(k).is_some_and(truthy);
    let fail = |m: &str| Err(OrchestratorError::Invariant(m.into()));
    if !has("id") {
        return fail("Global orchestrator Topic needs an id");
    }
    if !has("sessionKey") {
        return fail("Global orchestrator Topic needs a session key");
    }
    if has("projectPath") || has("worktreeId") || has("parentId") {
        return fail("Global orchestrator Topic must be an unbound top-level Topic (no project path, worktree, or parent)");
    }
    Ok(())
}

fn assert_eligible(topic: &Value) -> Result<(), OrchestratorError> {
    assert_shape(topic)?;
    if text(topic, "provider") != Some("codex") {
        return Err(OrchestratorError::Invariant("Global orchestrator Topic must use the Codex provider".into()));
    }
    Ok(())
}

/// Creates or reuses the singleton inside one `BEGIN IMMEDIATE`. Returns the
/// topic and whether this call created it. The host's topic saver writes on the
/// same connection, so it joins the transaction.
pub fn ensure_global_orchestrator_session(db: &Connection, host: &dyn OrchestratorHost) -> Result<(Value, bool), OrchestratorError> {
    let other = |e: &dyn std::fmt::Display| OrchestratorError::Other(e.to_string());
    db.execute_batch("BEGIN IMMEDIATE").map_err(|e| other(&e))?;
    let outcome = (|| {
        let sql = "SELECT scope, topic_id, created_at, updated_at FROM global_orchestrator_sessions WHERE scope = ? LIMIT 1";
        if let Some(found) = row(db, sql, params![GLOBAL_ORCHESTRATOR_SCOPE]).map_err(OrchestratorError::Other)? {
            let id = text(&found, "topic_id").unwrap_or_default().to_string();
            let mut topic = host.topic_by_id(db, &id).ok_or(OrchestratorError::Integrity(id))?;
            assert_shape(&topic)?;
            if text(&topic, "provider") != Some("codex") {
                if let Some(map) = topic.as_object_mut() {
                    map.insert("provider".into(), "codex".into());
                }
                host.save_topic(db, &topic).map_err(OrchestratorError::Other)?;
            }
            assert_eligible(&topic)?;
            return Ok((topic, false));
        }
        let topic = host.create_topic().map_err(OrchestratorError::Other)?;
        assert_eligible(&topic)?;
        let id = text(&topic, "id").unwrap_or_default().to_string();
        if host.topic_by_id(db, &id).is_some() {
            return Err(OrchestratorError::Invariant("Global orchestrator factory must create a new Topic".into()));
        }
        host.save_topic(db, &topic).map_err(OrchestratorError::Other)?;
        let at = host.now_iso();
        db.execute(
            "INSERT INTO global_orchestrator_sessions (scope, topic_id, created_at, updated_at) VALUES (?, ?, ?, ?)",
            params![GLOBAL_ORCHESTRATOR_SCOPE, id, at, at],
        )
        .map_err(|e| other(&e))?;
        Ok((topic, true))
    })();
    let end = if outcome.is_ok() { "COMMIT" } else { "ROLLBACK" };
    let ended = db.execute_batch(end).map_err(|e| other(&e));
    let value = outcome?;
    ended?;
    Ok(value)
}
