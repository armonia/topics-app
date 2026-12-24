//! The sub-agent processes of a topic, from a provider's session list
//! (`server/routes/subagentProcesses.ts`).

use serde_json::{Map, Value};

use crate::ports::truthy;

/// `now` is asked only for a date the session does not carry.
pub fn subagent_processes(sessions: &[Value], mut now: impl FnMut() -> String) -> Vec<Value> {
    sessions
        .iter()
        .filter_map(|session| {
            let key = session.get("sessionKey")?.as_str().filter(|key| key.contains("subagent"))?;
            let active = session.get("status").and_then(Value::as_str) == Some("active");
            let stored = |name: &str| session.get(name).filter(|v| truthy(v)).cloned();
            let label = stored("label").unwrap_or_else(|| {
                let last = key.rsplit(':').next().unwrap_or_default();
                Value::from(if last.is_empty() { "Sub-agent" } else { last })
            });
            let mut out = Map::new();
            out.insert("sessionKey".into(), key.into());
            out.insert("label".into(), label);
            out.insert("status".into(), if active { "running" } else { "done" }.into());
            out.insert("startedAt".into(), stored("createdAt").unwrap_or_else(|| now().into()));
            if !active {
                out.insert("completedAt".into(), stored("updatedAt").unwrap_or_else(|| now().into()));
            }
            Some(Value::Object(out))
        })
        .collect()
}
