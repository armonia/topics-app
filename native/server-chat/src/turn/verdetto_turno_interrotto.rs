//! `lib/verdetto-turno-interrotto.ts`: the boot's verdict on a turn that died
//! without saying why.

use std::collections::HashSet;

use serde_json::{json, Value};
use topics_server_core::rusqlite::types::Value as SqlValue;
use topics_server_core::rusqlite::{params, params_from_iter, Connection};

use super::js_values::kind;
use super::shared_message_blob::{decode_col, encode_col};
use crate::ports::RepairScope;

fn signs_of_interruption(error: &str) -> bool {
    ["Interrotto: ", "Interrotto, ", "[comando interrotto:"].iter().any(|p| error.starts_with(p))
}

/// The block to add to a row the boot closed, or `None`.
pub fn verdict_to_append(blocks: Option<&[Value]>, text: &str) -> Option<Value> {
    let blocks = blocks.filter(|b| !b.is_empty())?;
    if blocks.iter().any(|b| kind(b) == "error") {
        return None;
    }
    let interrupted = blocks.iter().any(|b| {
        kind(b) == "tool" && b.pointer("/toolCall/error").and_then(Value::as_str).is_some_and(signs_of_interruption)
    });
    interrupted.then(|| json!({ "kind": "error", "text": text }))
}

/// The boot's orphan window: extra SQL (starting with `AND`) and its named
/// parameters. It comes from the server, never from a client.
pub struct Window<'a> {
    pub sql: &'a str,
    pub params: &'a [(String, SqlValue)],
}

fn stopped_on_purpose(db: &Connection, causes: &[String]) -> HashSet<String> {
    let marks = vec!["?"; causes.len()].join(",");
    let sql = format!(
        "SELECT json_extract(metadata, '$.messageId') AS id FROM activity_log
          WHERE category = 'stream' AND timestamp >= date('now', '-30 days')
            AND json_extract(metadata, '$.cause') IN ({marks})"
    );
    let read = || -> topics_server_core::rusqlite::Result<HashSet<String>> {
        let mut statement = db.prepare(&sql)?;
        let mut rows = statement.query(params_from_iter(causes))?;
        let mut ids = HashSet::new();
        while let Some(row) = rows.next()? {
            if let topics_server_core::rusqlite::types::ValueRef::Text(id) = row.get_ref(0)? {
                ids.insert(String::from_utf8_lossy(id).into_owned());
            }
        }
        Ok(ids)
    };
    // A database without that table is no evidence.
    read().unwrap_or_default()
}

/// Puts the verdict on the recent rows that died without saying so; returns
/// how many it repaired.
pub fn repair_mute_turns(db: &Connection, text: &str, window: Option<&Window<'_>>, scope: &dyn RepairScope) -> Result<usize, String> {
    let said = |e: topics_server_core::rusqlite::Error| e.to_string();
    let sql = format!(
        "SELECT id, blocks FROM messages WHERE role = 'assistant'
           AND blocks IS NOT NULL AND partial = 0
           AND COALESCE(end_reason, '') <> 'cut-by-restart'
           AND timestamp >= date('now', '-30 days') {} AND {}",
        window.map_or("", |w| w.sql),
        scope.not_archived_sql(),
    );
    let on_purpose = stopped_on_purpose(db, &scope.machine_stop_causes());
    let mut repairs: Vec<(String, String)> = Vec::new();
    {
        let mut statement = db.prepare(&sql).map_err(said)?;
        for (name, value) in window.map_or(&[][..], |w| w.params) {
            // Bun binds `$name`, `:name` or `@name` as written in the SQL.
            if let Some(index) = statement.parameter_index(name).map_err(said)? {
                statement.raw_bind_parameter(index, value).map_err(said)?;
            }
        }
        let mut rows = statement.raw_query();
        while let Some(row) = rows.next().map_err(said)? {
            let id: String = row.get(0).map_err(said)?;
            if on_purpose.contains(&id) {
                continue;
            }
            let Some(raw) = decode_col(row.get_ref(1).map_err(said)?)? else { continue };
            // Cheap discard before paying the parse.
            if !raw.contains("nterrotto") {
                continue;
            }
            let Ok(Value::Array(mut blocks)) = serde_json::from_str::<Value>(&raw) else { continue };
            let Some(verdict) = verdict_to_append(Some(&blocks), text) else { continue };
            blocks.push(verdict);
            repairs.push((id, topics_server_core::js::stringify(&Value::Array(blocks))));
        }
    }
    for (id, blocks) in &repairs {
        db.execute("UPDATE messages SET blocks = ?1 WHERE id = ?2", params![encode_col(Some(blocks)), id]).map_err(said)?;
    }
    Ok(repairs.len())
}
