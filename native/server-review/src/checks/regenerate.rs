//! `server/routes/regenerate-evidence.ts`: what a turn being rewritten is told, so
//! that it does not invent the measures it can no longer take.

use serde_json::Value;
use topics_server_core::js;

use super::text::{head16, js_string, len16, trim};
use crate::ports::checks::ToolCallText;

#[derive(Debug, Clone, Copy)]
pub struct EvidenceLimits {
    pub max_calls: usize,
    /// In UTF-16 units, per field.
    pub max_chars: usize,
}

impl Default for EvidenceLimits {
    fn default() -> Self {
        Self { max_calls: 20, max_chars: 4000 }
    }
}

const NO_TOOLS_NOTICE: &str = "In questo passaggio NON hai strumenti: non puoi eseguire comandi, leggere file, \
navigare o chiamare altri agenti. Riscrivi la risposta usando SOLO ciò che \
trovi qui. Se qualcosa non c'è, dillo apertamente invece di ricavarlo o \
stimarlo, e non scrivere mai una chiamata a uno strumento come se l'avessi \
eseguita.";

fn clip(value: &str, max: usize) -> String {
    let s = value.replace('\r', "");
    let len = len16(&s);
    if len <= max {
        return s;
    }
    format!("{}\n… [troncato: {} caratteri in più]", head16(&s, max), len - max)
}

fn describe_args(args: &Value, max: usize) -> Option<String> {
    let mut fields: Vec<(String, &Value)> = match args {
        Value::Object(map) => map.iter().map(|(k, v)| (k.clone(), v)).collect(),
        Value::Array(items) => items.iter().enumerate().map(|(i, v)| (i.to_string(), v)).collect(),
        _ => return None,
    };
    if fields.len() == 1 {
        let (key, only) = fields.remove(0);
        let text = only.as_str().map(str::to_string).unwrap_or_else(|| js::stringify(only));
        return Some(clip(&format!("{key}: {text}"), max));
    }
    (!fields.is_empty()).then(|| clip(&js::stringify(args), max))
}

/// A field that is there and not empty, as a template literal writes it.
fn said(call: &Value, field: &str) -> Option<String> {
    match &call[field] {
        Value::Null | Value::Bool(false) => None,
        Value::Number(n) if n.as_f64() == Some(0.0) => None,
        value => Some(js_string(value)).filter(|s| !s.is_empty()),
    }
}

fn evidence(calls: &[Value], limits: EvidenceLimits, result_text: ToolCallText) -> Option<String> {
    if calls.is_empty() {
        return None;
    }
    let max = limits.max_chars;
    let indent = |s: &str| s.replace('\n', "\n   ");
    let mut lines = Vec::new();
    for (i, call) in calls.iter().take(limits.max_calls).enumerate() {
        let name = call["name"].as_str().map(trim).filter(|n| !n.is_empty()).unwrap_or("(strumento senza nome)");
        // A missing outcome is said: silence would read as success.
        let outcome = match said(call, "error") {
            Some(error) => format!("ERRORE: {}", clip(&error, max)),
            None => match result_text(call).filter(|t| !t.is_empty()) {
                Some(text) => clip(&text, max),
                None => "(nessun esito registrato: NON dare per scontato che sia andata bene)".into(),
            },
        };
        let status = said(call, "status").map(|s| format!(" [{s}]")).unwrap_or_default();
        lines.push(format!("{}. {name}{status}", i + 1));
        if let Some(args) = describe_args(&call["args"], max).filter(|a| !a.is_empty()) {
            lines.push(format!("   ingresso: {}", indent(&args)));
        }
        lines.push(format!("   esito: {}", indent(&outcome)));
    }
    if calls.len() > limits.max_calls {
        lines.push(format!("… e altre {} azioni non riportate qui.", calls.len() - limits.max_calls));
    }
    Some(format!("Misure già raccolte dal turno che stai riscrivendo ({} azioni):\n{}", calls.len(), lines.join("\n")))
}

/// The block appended to the prompt: the constraint always, the evidence when there is some.
pub fn regeneration_prompt_block(calls: &[Value], limits: EvidenceLimits, result_text: ToolCallText) -> String {
    match evidence(calls, limits, result_text) {
        Some(evidence) => format!("{NO_TOOLS_NOTICE}\n\n{evidence}"),
        None => NO_TOOLS_NOTICE.into(),
    }
}
