//! The native engine's settings for each always-on agent
//! (`server/lib/agent-engine-settings.ts`). The path comes from the instance
//! files of another slice.

use super::js;
use serde_json::{Map, Value};
use std::path::Path;

/// `{ "agents": { id: { "compactAtTokens": n } } }`, well-formed entries only.
pub fn parse_agent_engine_settings(raw: &Value) -> Value {
    let mut agents = Map::new();
    if let Some(source) = raw.get("agents") {
        for (id, value) in js::entries(source) {
            let cap = value.get("compactAtTokens").and_then(Value::as_f64);
            if let Some(cap) = cap.filter(|c| c.is_finite() && *c >= 1.0) {
                let mut profile = Map::new();
                profile.insert("compactAtTokens".into(), serde_json::Number::from_f64(cap.floor()).into());
                agents.insert(id, Value::Object(profile));
            }
        }
    }
    let mut out = Map::new();
    out.insert("agents".into(), Value::Object(agents));
    Value::Object(out)
}

/// A missing or broken file is the empty settings.
pub fn read_agent_engine_settings(path: &Path) -> Value {
    let raw = std::fs::read(path).ok().and_then(|b| js::parse(&String::from_utf8_lossy(&b)));
    parse_agent_engine_settings(&raw.unwrap_or(Value::Null))
}

/// The ceiling of the agent that owns the chat.
pub fn compact_at_tokens_for(agent_id: Option<&str>, settings: &Value) -> Option<f64> {
    let id = agent_id.filter(|i| !i.is_empty())?;
    settings.get("agents")?.get(id)?.get("compactAtTokens")?.as_f64()
}
