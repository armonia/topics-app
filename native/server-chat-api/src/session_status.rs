//! `server/routes/sessionStatus.ts`: what `/status` answers.

use serde_json::Value;

/// The `/status` report. `topic` is the topic as the API sends it (camelCase),
/// `Null` when there is none. The sentences are the app's, shown to the user.
pub fn session_status(session_key: &str, topic: &Value, fallback_model: Option<&str>) -> String {
    let text = |key: &str| match &topic[key] {
        Value::String(s) if !s.is_empty() => Some(s.clone()),
        Value::Number(n) if n.as_f64() != Some(0.0) => Some(topics_server_core::js::number(n.as_f64().unwrap_or(f64::NAN))),
        _ => None,
    };
    let truthy = |v: &Value| match v {
        Value::Null => false,
        Value::Bool(b) => *b,
        Value::Number(n) => n.as_f64().is_some_and(|n| n != 0.0),
        Value::String(s) => !s.is_empty(),
        _ => true,
    };
    let mut rows = Vec::new();
    match (text("model"), fallback_model.filter(|m| !m.is_empty())) {
        (Some(model), _) => rows.push(format!("Modello: {model} (fissato su questo topic)")),
        (None, Some(model)) => rows.push(format!("Modello: {model} (default, non fissato qui)")),
        (None, None) => {}
    }
    if let Some(effort) = text("effort") {
        rows.push(format!("Effort: {effort}"));
    }
    if truthy(&topic["fastMode"]) {
        rows.push("Fast mode: acceso".into());
    }
    if let Some(level) = text("autonomyLevel") {
        let meaning = match level.as_str() {
            "ask" => "propone e aspetta (non tocca file, non esegue comandi)",
            "auto-apply" => "scrive sui file da sé, il resto lo propone",
            "yolo" => "fa tutto senza chiedere",
            _ => "livello sconosciuto",
        };
        rows.push(format!("Autonomia: {level}. {meaning}"));
    }
    if topic["mcpPolicy"] == "bridge-only" {
        rows.push("MCP: solo il ponte `topics` (flotta ridotta, profilo di dispatch)".into());
    }
    if let Some(files) = topic["contextFiles"].as_array().filter(|f| !f.is_empty()) {
        rows.push(format!("File di contesto: {}", files.len()));
    }
    if let Some(worktree) = text("worktreeId") {
        rows.push(format!("Worktree: {worktree}"));
    }
    if let Some(provider) = text("provider") {
        rows.push(format!("Provider: {provider}"));
    }
    rows.push(format!("Sessione: {session_key}"));
    rows.join("\n")
}
