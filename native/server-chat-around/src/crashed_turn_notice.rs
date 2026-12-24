//! What to write in the bubble when the turn dies inside the server
//! (`server/routes/crashedTurnNotice.ts`).

use std::sync::LazyLock;

use regex::Regex;
use serde_json::Value;

use crate::tool_output_store::text::{js_trim, parse_js};

/// The assistant row as the database holds it at the crash.
#[derive(Debug, Clone, Default)]
pub struct CrashedTurnRow {
    pub content: String,
    /// The raw `tool_calls` column.
    pub tool_calls_json: Option<String>,
    /// The raw `blocks` column.
    pub blocks_json: Option<String>,
}

/// How much of the real error the reader sees, in UTF-16 units.
const MAX_DETAIL_CHARS: usize = 200;

static CODE_FRAME: LazyLock<Option<Regex>> = LazyLock::new(|| Regex::new(r"^(?:[0-9]+[\s\x{FEFF}]*\||\^+$)").ok());

/// The first meaningful line of the error, without the code frame Bun appends.
/// `error` is the message of an `Error`, or `String(value)` of anything else.
pub fn short_error_detail(error: &str) -> String {
    let first = error
        .split('\n')
        .map(js_trim)
        .find(|l| !l.is_empty() && !CODE_FRAME.as_ref().is_some_and(|re| re.is_match(l)));
    let chosen = first.unwrap_or_else(|| js_trim(error));
    let line = chosen.split(crate::tool_output_store::text::is_js_space).filter(|w| !w.is_empty()).collect::<Vec<_>>().join(" ");
    // Runs of spaces at either end collapse to one space in JavaScript.
    let line = match (chosen.starts_with(crate::tool_output_store::text::is_js_space), line.is_empty()) {
        (true, false) => format!(" {line}"),
        _ => line,
    };
    if line.is_empty() {
        return "errore senza messaggio".into();
    }
    let units: Vec<u16> = line.encode_utf16().collect();
    if units.len() > MAX_DETAIL_CHARS {
        format!("{}…", String::from_utf16_lossy(&units[..MAX_DETAIL_CHARS - 1]))
    } else {
        line
    }
}

/// The text that closes the bubble, or `None` when the bubble is left alone.
pub fn crashed_turn_notice(row: Option<&CrashedTurnRow>, error: &str) -> Option<String> {
    let row = row?;
    if row_carries_work(Some(row)) {
        return None;
    }
    Some(format!(
        "⚠️ Errore interno di Topics: {}. Il turno è morto prima di rispondere, non è il servizio AI. Il tuo messaggio è ancora qui: «Riprova» lo rimanda.",
        short_error_detail(error)
    ))
}

/// The twin for a turn that could not be driven at all: an unread row gets the notice too.
pub fn send_failure_notice(row: Option<&CrashedTurnRow>, error: &str) -> Option<String> {
    if row_carries_work(row) {
        return None;
    }
    Some(format!(
        "⚠️ Non sono riuscito ad avviare il turno: {}. Il tuo messaggio è ancora qui: «Riprova» lo rimanda.",
        short_error_detail(error)
    ))
}

/// Does the row already carry work worth more than any notice? All three columns count.
pub fn row_carries_work(row: Option<&CrashedTurnRow>) -> bool {
    let Some(row) = row else { return false };
    !js_trim(&row.content).is_empty() || has_entries(row.tool_calls_json.as_deref()) || has_entries(row.blocks_json.as_deref())
}

fn has_entries(json: Option<&str>) -> bool {
    match json.filter(|j| !j.is_empty()).map(parse_js) {
        None => false,
        Some(Ok(Value::Array(items))) => !items.is_empty(),
        Some(Ok(_)) => false,
        Some(Err(_)) => true,
    }
}
