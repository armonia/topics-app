//! The words that report how a sub-agent ended
//! (`server/routes/subagent-exit.ts`).

use super::js;
use serde_json::{Map, Value};

/// The result a report carries, whatever optional fields its caller filled.
/// `info` is the exit information as the watcher builds it.
pub fn sub_agent_result_of(info: &Value) -> Value {
    let mut out = info.get("outcome").and_then(Value::as_object).cloned().unwrap_or_default();
    let get = |k: &str, or: Value| info.get(k).filter(|v| !v.is_null()).cloned().unwrap_or(or);
    if let Some(v) = info.get("childId") {
        out.insert("agentId".into(), v.clone());
    }
    if let Some(v) = info.get("name") {
        out.insert("name".into(), v.clone());
    }
    out.insert("turn".into(), get("turn", 1.into()));
    for key in ["model", "agentType", "durationMs"] {
        out.insert(key.into(), get(key, Value::Null));
    }
    out.insert("cwd".into(), get("cwd", "".into()));
    out.insert("branch".into(), get("branch", Value::Null));
    if info.get("stoppedByParent") == Some(&Value::Bool(true)) {
        out.insert("stoppedByParent".into(), true.into());
    }
    Value::Object(out)
}

/// Italian unless the chat's output language is English.
#[derive(Debug, Clone, Copy, PartialEq)]
pub enum ReportLanguage {
    It,
    En,
}

impl ReportLanguage {
    pub fn from_code(code: &str) -> Self {
        if code == "en" { Self::En } else { Self::It }
    }
}

fn field(reason: &Map<String, Value>, key: &str) -> String {
    reason.get(key).map_or_else(|| "undefined".into(), |v| match v {
        Value::Null => "null".into(),
        other => js::join_item(Some(other)),
    })
}

fn reason_text(r: &Map<String, Value>, language: ReportLanguage) -> String {
    let en = language == ReportLanguage::En;
    let detail = field(r, "detail");
    let has_detail = r.get("detail").and_then(Value::as_str).is_some_and(|d| !d.is_empty());
    let fixed = |it: &str, english: &str| (if en { english } else { it }).to_string();
    match r.get("code").and_then(Value::as_str) {
        Some("api-error") => {
            let d = if has_detail { detail } else { fixed("senza dettaglio", "no detail") };
            if en { format!("API error: {d}") } else { format!("errore dell'API: {d}") }
        }
        Some("no-prompt") => fixed("il suo transcript non contiene il prompt", "its transcript holds no prompt"),
        Some("no-transcript") => fixed("nessun transcript trovato", "no transcript was found"),
        Some("exit-code") => {
            let code = field(r, "exitCode");
            if en { format!("exited with code {code}") } else { format!("uscito con codice {code}") }
        }
        Some("exited-mid-turn") => fixed("uscito a metà turno", "exited mid-turn"),
        Some("stopped-by-parent") => fixed("fermato con stop_agent", "stopped with stop_agent"),
        Some("tab-closed") => fixed("la sua tab è stata chiusa", "its tab was closed"),
        Some("reloaded") => fixed("la sua tab è stata ricaricata", "its tab was reloaded"),
        Some("machine-cut") => {
            if en { format!("stopped by the system ({detail})") } else { format!("fermato dal sistema ({detail})") }
        }
        Some("swept") => fixed(
            "ritirato perché chi l'ha lanciato non lavora più",
            "retired because its parent is no longer working",
        ),
        Some("terminal-lost") => fixed(
            "il suo terminale non è sopravvissuto al riavvio",
            "its terminal did not survive the restart",
        ),
        Some("wait-expired") => {
            if en { format!("closed after waiting with no news ({detail})") } else { format!("chiuso dopo l'attesa senza notizie ({detail})") }
        }
        _ => "undefined".into(),
    }
}

fn status_text(status: &str, language: ReportLanguage) -> &'static str {
    let en = language == ReportLanguage::En;
    let (it, english) = match status {
        "failed" => ("non ha finito il compito", "did not finish its task"),
        "stopped" => ("fermato prima di finire il turno", "stopped before its turn ended"),
        "undelivered" => ("il compito non gli è mai arrivato", "its task never reached it"),
        "lost" => ("perso prima di finire il turno", "lost before its turn ended"),
        _ => ("undefined", "undefined"),
    };
    if en { english } else { it }
}

/// Only a `completed` outcome is the child's own words.
pub fn format_sub_agent_exit_body(info: &Value, language: ReportLanguage) -> String {
    let en = language == ReportLanguage::En;
    let outcome = info.get("outcome");
    let status = outcome.and_then(|o| o.get("status")).and_then(Value::as_str).unwrap_or("");
    let trimmed = js::trim(outcome.and_then(|o| o.get("text")).and_then(Value::as_str).unwrap_or(""));
    if status == "completed" {
        return if !trimmed.is_empty() {
            trimmed.to_string()
        } else if en {
            "_(finished with no output)_".into()
        } else {
            "_(terminato senza output)_".into()
        };
    }
    let reason = outcome.and_then(|o| o.get("reason")).and_then(Value::as_object);
    let why = reason.map_or_else(String::new, |r| format!(": {}", reason_text(r, language)));
    let note = format!("_({}{why})_", status_text(status, language));
    let child = info.get("childId").and_then(Value::as_str).filter(|c| !c.is_empty());
    let cut = reason.and_then(|r| r.get("code")).and_then(Value::as_str) == Some("machine-cut");
    let resume = match child.filter(|_| cut) {
        Some(id) if en => format!("\n\nTo resume it from where it was: `send_to_agent` with agent_id `{id}` and a message telling it to carry on."),
        Some(id) => format!("\n\nPer riprenderlo dal punto in cui era: `send_to_agent` con agent_id `{id}` e un messaggio che dice di continuare."),
        None => String::new(),
    };
    if trimmed.is_empty() {
        return format!("{note}{resume}");
    }
    let quoted = trimmed.split('\n').map(|l| format!("> {l}")).collect::<Vec<_>>().join("\n");
    let seen = if en { "Last line seen, not a result:" } else { "Ultima riga vista, non un esito:" };
    format!("{note}\n\n{seen}\n\n{quoted}{resume}")
}

/// Header, body and, for a child with a worktree of its own, the branch.
pub fn format_sub_agent_exit_message(info: &Value, language: ReportLanguage) -> String {
    let en = language == ReportLanguage::En;
    let name = js::join_item(info.get("name"));
    let head = if en { format!("**Sub-agent \"{name}\", result:**") } else { format!("**Sotto-agente \"{name}\", esito:**") };
    let message = format!("{head}\n\n{}", format_sub_agent_exit_body(info, language));
    match info.get("branch").and_then(Value::as_str).filter(|b| !b.is_empty()) {
        Some(b) if en => format!("{message}\n\nBranch: `{b}`. To read it: `git log main..{b}`."),
        Some(b) => format!("{message}\n\nRamo: `{b}`. Per leggerlo: `git log main..{b}`."),
        None => message,
    }
}
