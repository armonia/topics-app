//! `server/services/session-consumption-wiring.ts`: where each source of the
//! consumption comes from. The pieces owned by other crates arrive through
//! [`ConsumptionSources`]; the reading of them lives here.

use indexmap::IndexMap;
use serde_json::Value;
use topics_server_core::rusqlite::{params, params_from_iter, Connection};

use super::session_consumption::*;
use super::util::{parse_date, row, rows, text};
use crate::checks::session_attribution::AttrRow;
use crate::ports::{ConsumptionDeps, ConsumptionSources};
use topics_server_core::server_jobs::ServerJob;

/// The live [`ConsumptionDeps`]: database reads here, the rest from the sources.
pub struct LiveConsumption<'a> {
    pub db: &'a Connection,
    pub sources: &'a dyn ConsumptionSources,
}

/// The cards in progress as the consumption needs them (`tasks()` of Bun).
pub fn consumption_tasks(list: &[Value], local_machine: Option<&str>) -> Vec<ConsumptionTask> {
    list.iter()
        .map(|t| {
            let get = |k| text(t, k).map(str::to_string);
            ConsumptionTask {
                id: get("id").unwrap_or_default(),
                text: get("text").unwrap_or_default(),
                project_id: get("projectId").unwrap_or_default(),
                model: get("model"),
                machine_id: get("machineId").filter(|m| !m.is_empty() && Some(m.as_str()) != local_machine),
                assigned_topic_id: get("assignedTopicId"),
                in_progress_at: get("inProgressAt"),
                updated_at: get("updatedAt"),
                agent_tokens: t.get("agentTokens").and_then(Value::as_f64).unwrap_or(0.0),
                awaiting_answer: t.get("awaitingAnswer") == Some(&Value::Bool(true)),
                from: get("runInitiatorDeviceName").or_else(|| get("runInitiatorPersonName")),
            }
        })
        .collect()
}

/// When the turn now running began: the last user message of the chat.
pub fn turn_started_at(db: &Connection, session_key: &str) -> Option<i64> {
    let found = row(db, "SELECT timestamp FROM messages WHERE session_key = ? AND role = 'user' ORDER BY sort_order DESC LIMIT 1", params![session_key]).ok()??;
    text(&found, "timestamp").and_then(parse_date)
}

pub fn topics_by_session_key(db: &Connection, keys: &[String]) -> IndexMap<String, ConsumptionTopic> {
    let mut out = IndexMap::new();
    if keys.is_empty() {
        return out;
    }
    let holes = vec!["?"; keys.len()].join(",");
    let sql = format!("SELECT id, name, session_key, project_path, model, icon FROM topics WHERE session_key IN ({holes})");
    // A topic that cannot be read is a session without a name: its key stands in.
    let Ok(found) = rows(db, &sql, params_from_iter(keys)) else { return out };
    for r in found {
        let get = |k| text(&r, k).map(str::to_string);
        out.insert(
            get("session_key").unwrap_or_default(),
            ConsumptionTopic { id: get("id").unwrap_or_default(), name: get("name").unwrap_or_default(), project_path: get("project_path"), model: get("model"), icon: get("icon") },
        );
    }
    out
}

impl ConsumptionDeps for LiveConsumption<'_> {
    fn now(&self) -> i64 {
        self.sources.now()
    }
    fn table(&self) -> Option<ConsumptionTable> {
        self.sources.table()
    }
    fn responsible_of(&self, pid: i64) -> Option<i64> {
        self.sources.responsible_of(pid)
    }
    fn tasks(&self) -> Vec<ConsumptionTask> {
        consumption_tasks(&self.sources.in_progress_tasks(), self.sources.local_machine_id().as_deref())
    }
    fn terminals(&self) -> Vec<TerminalOwner> {
        self.sources.terminals()
    }
    fn cli_pids(&self) -> Vec<OwnedPid> {
        self.sources.cli_pids()
    }
    fn native_commands(&self) -> Vec<OwnedPid> {
        self.sources.native_commands()
    }
    fn script_owners(&self) -> Vec<OwnedPid> {
        self.sources.script_owners()
    }
    fn unowned_scripts(&self) -> Vec<i64> {
        self.sources.unowned_scripts()
    }
    fn usage_of(&self, session_key: &str) -> Option<UsageReading> {
        if let Some(native) = self.sources.native_usage(session_key) {
            return Some(UsageReading { source: "native".into(), ..native });
        }
        self.sources.transcript_usage(session_key).map(|u| UsageReading { source: "transcript".into(), ..u })
    }
    fn turn_started_at(&self, session_key: &str) -> Option<i64> {
        turn_started_at(self.db, session_key)
    }
    fn topics_by_session_key(&self, keys: &[String]) -> IndexMap<String, ConsumptionTopic> {
        topics_by_session_key(self.db, keys)
    }
    fn project_name(&self, board_id: Option<&str>, path: Option<&str>) -> Option<String> {
        if let Some(board) = board_id.filter(|b| !b.is_empty()) {
            let names: IndexMap<String, String> = self.sources.projects().into_iter().map(|(path, name)| (self.sources.project_id_for_path(&path), name)).collect();
            return self.sources.project_label(board, &names);
        }
        let path = path.filter(|p| !p.is_empty())?;
        if let Some((_, name)) = self.sources.projects().into_iter().find(|(p, _)| p == path) {
            return Some(name);
        }
        let trimmed = path.trim_end_matches(['\\', '/']);
        trimmed.rsplit(['\\', '/']).next().filter(|s| !s.is_empty()).map(str::to_string)
    }
    fn remote_machine_name(&self, machine_id: Option<&str>) -> Option<String> {
        let id = machine_id.filter(|m| !m.is_empty())?;
        Some(self.sources.machine_name(id).unwrap_or_else(|| id.to_string()))
    }
    fn topic_session_key(&self, topic_id: &str) -> String {
        self.sources.topic_session_key(topic_id)
    }
    fn project_id_for_path(&self, path: &str) -> String {
        self.sources.project_id_for_path(path)
    }
    fn subagents(&self) -> Vec<SubagentLink> {
        self.sources.subagents()
    }
    fn detached(&self, rows: &[AttrRow], heads: &[OwnedPid]) -> Vec<(String, Vec<i64>)> {
        self.sources.detached(rows, heads)
    }
    fn server_jobs(&self) -> Vec<ServerJob> {
        self.sources.server_jobs()
    }
    fn card_by_id(&self, task_id: &str) -> Option<ConsumptionTask> {
        let task = self.sources.task_by_id(task_id)?;
        consumption_tasks(&[task], self.sources.local_machine_id().as_deref()).pop()
    }
}
