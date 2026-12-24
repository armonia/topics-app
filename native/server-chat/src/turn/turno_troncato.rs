//! `lib/turno-troncato.ts`: a turn cut by a restart while it was on a tool
//! gets a notice saying so.

use serde_json::{json, Value};
use topics_server_core::rusqlite::{params, Connection, OptionalExtension};

use super::js_values::kind;
use super::shared_message_blob::{decode_col, encode_col};

pub const TRUNCATED_TURN: &str = "Turno interrotto: il server si è riavviato mentre la risposta era in corso, \
e quello che stava facendo non è arrivato in fondo.";

pub fn is_truncated(role: &str, blocks: Option<&[Value]>) -> bool {
    let Some(blocks) = blocks else { return false };
    role == "assistant"
        && !blocks.iter().any(|b| kind(b) == "error")
        && blocks.last().is_some_and(|b| kind(b) == "tool")
}

/// Writes the notice on the last row of the session if it needs one; `true`
/// when it wrote. A failure never takes the boot with it.
pub fn explain_truncated_turn(db: &Connection, session_key: &str) -> bool {
    match try_explain(db, session_key) {
        Ok(wrote) => wrote,
        Err(error) => {
            eprintln!("[turno-troncato] {session_key}: cannot explain the cut: {error}");
            false
        }
    }
}

fn try_explain(db: &Connection, session_key: &str) -> Result<bool, String> {
    let row = db
        .query_row(
            "SELECT id, role, blocks FROM messages WHERE session_key = ?1 ORDER BY sort_order DESC, rowid DESC LIMIT 1",
            params![session_key],
            |r| Ok((r.get::<_, String>(0)?, r.get::<_, Option<String>>(1)?, decode_col(r.get_ref(2)?))),
        )
        .optional()
        .map_err(|e| e.to_string())?;
    let Some((id, role, raw)) = row else { return Ok(false) };
    let Some(raw) = raw?.filter(|r| !r.is_empty()) else { return Ok(false) };
    let Ok(Value::Array(mut blocks)) = serde_json::from_str::<Value>(&raw) else { return Ok(false) };
    if !is_truncated(role.as_deref().unwrap_or(""), Some(&blocks)) {
        return Ok(false);
    }
    blocks.push(json!({ "kind": "error", "text": TRUNCATED_TURN }));
    let text = topics_server_core::js::stringify(&Value::Array(blocks));
    db.execute("UPDATE messages SET blocks = ?1 WHERE id = ?2", params![encode_col(Some(&text)), id])
        .map_err(|e| e.to_string())?;
    Ok(true)
}
