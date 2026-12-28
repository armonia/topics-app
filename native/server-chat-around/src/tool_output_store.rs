//! Tool call output stored out of the message row, in `message_tool_outputs`
//! (`server/lib/tool-output-store.ts`).
//!
//! This module is the one writer of `message_tool_outputs` and of its backfill
//! cursor. The output leaves the row only in the transaction that writes it
//! there, and only after it was read back and found to rebuild the row. The row
//! itself is `messages`, which the chat entry writes too: the writes here run in
//! the process that writes that table.

use std::collections::{HashMap, HashSet};
use std::time::Instant;

use serde_json::{Map, Value};
use topics_server_core::js::{iso_time, stringify};
use topics_server_core::rusqlite::{self, params, types::Value as SqlValue, Connection, OptionalExtension};

use crate::ports::{BlockRules, ColumnCodec, DetailSchema, Warnings};
use text::{parse_js, transaction, truthy, utf16_len};

/// JavaScript values and SQLite transactions, shared by the modules of this group.
pub(crate) mod text {
    use serde_json::Value;
    use topics_server_core::rusqlite::{types::Value as SqlValue, Connection};

    pub(crate) fn is_js_space(c: char) -> bool {
        matches!(c, '\t'..='\r' | ' ' | '\u{A0}' | '\u{1680}' | '\u{2000}'..='\u{200A}' | '\u{2028}' | '\u{2029}' | '\u{202F}' | '\u{205F}' | '\u{3000}' | '\u{FEFF}')
    }

    /// `String.prototype.trim`.
    pub(crate) fn js_trim(text: &str) -> &str {
        text.trim_matches(is_js_space)
    }

    /// `text.length`.
    pub(crate) fn utf16_len(text: &str) -> usize {
        text.encode_utf16().count()
    }

    pub(crate) fn truthy(value: Option<&Value>) -> bool {
        match value {
            None | Some(Value::Null) => false,
            Some(Value::Bool(b)) => *b,
            Some(Value::Number(n)) => n.as_f64().is_some_and(|n| n != 0.0),
            Some(Value::String(s)) => !s.is_empty(),
            Some(_) => true,
        }
    }

    /// `String(value)` for the values a text field can hold.
    pub(crate) fn js_string(value: Option<&Value>) -> String {
        match value {
            None => "undefined".into(),
            Some(Value::String(s)) => s.clone(),
            Some(Value::Number(n)) => topics_server_core::js::number(n.as_f64().unwrap_or(f64::NAN)),
            Some(Value::Object(_)) => "[object Object]".into(),
            Some(other) => other.to_string(),
        }
    }

    pub(crate) fn sql_json(value: SqlValue) -> Value {
        match value {
            SqlValue::Null => Value::Null,
            SqlValue::Integer(n) => n.into(),
            SqlValue::Real(n) => n.into(),
            SqlValue::Text(s) => s.into(),
            SqlValue::Blob(b) => b.into(),
        }
    }

    /// `JSON.parse`. A lone surrogate, which `JSON.stringify` writes when a text
    /// was cut inside a pair, becomes U+FFFD instead of failing the whole text.
    pub(crate) fn parse_js(json: &str) -> serde_json::Result<Value> {
        serde_json::from_str(json).or_else(|error| match without_lone_surrogates(json) {
            Some(fixed) => serde_json::from_str(&fixed),
            None => Err(error),
        })
    }

    fn surrogate(bytes: &[u8], at: usize) -> Option<u16> {
        let escape = bytes.get(at..at + 6)?;
        if escape[0] != b'\\' || escape[1] != b'u' {
            return None;
        }
        let unit = u16::from_str_radix(std::str::from_utf8(&escape[2..]).ok()?, 16).ok()?;
        (0xD800..=0xDFFF).contains(&unit).then_some(unit)
    }

    fn without_lone_surrogates(json: &str) -> Option<String> {
        let mut out = json.as_bytes().to_vec();
        let (mut i, mut changed) = (0, false);
        while i < out.len() {
            if out[i] != b'\\' {
                i += 1;
                continue;
            }
            match surrogate(&out, i) {
                Some(high) if high < 0xDC00 && surrogate(&out, i + 6).is_some_and(|low| low >= 0xDC00) => i += 12,
                Some(_) => {
                    out[i..i + 6].copy_from_slice(b"\\ufffd");
                    changed = true;
                    i += 6;
                }
                // Skip the escaped character, so that `\\u` is not read as an escape.
                None => i += 2,
            }
        }
        changed.then(|| String::from_utf8(out).ok()).flatten()
    }

    /// `db.transaction(body)()`, `.immediate()` when asked: a savepoint inside
    /// an open transaction. Any error rolls back.
    pub(crate) fn transaction<T, E: From<topics_server_core::rusqlite::Error>>(
        db: &Connection,
        immediate: bool,
        body: impl FnOnce() -> Result<T, E>,
    ) -> Result<T, E> {
        let nested = !db.is_autocommit();
        let (begin, commit, rollback) = if nested {
            ("SAVEPOINT chat_around", "RELEASE chat_around", "ROLLBACK TO chat_around; RELEASE chat_around")
        } else if immediate {
            ("BEGIN IMMEDIATE", "COMMIT", "ROLLBACK")
        } else {
            ("BEGIN", "COMMIT", "ROLLBACK")
        };
        db.execute_batch(begin)?;
        let answer = body().and_then(|value| {
            db.execute_batch(commit)?;
            Ok(value)
        });
        if answer.is_err() && !db.is_autocommit() {
            let _ = db.execute_batch(rollback);
        }
        answer
    }
}

/// A tool call moves only when this much text would leave it (UTF-16 units).
pub const MIN_MOVED_CHARS: usize = 1024;

/// The fields of `detail` the history wire blanks (`STRIP_FIELDS`).
const STRIP_FIELDS: [&str; 3] = ["output", "content", "result"];

/// `MOVED_OUTPUT_MARK` of `shared/message-blob.ts`.
const MOVED_OUTPUT_MARK: &str = "\"movedOutput\":";

/// What left one tool call: `{detail?: {field: text}, result?: text}`, by tool call id.
pub type Moved = HashMap<String, Value>;

/// What the store needs from the other entries.
#[derive(Clone, Copy)]
pub struct OutputPorts<'a> {
    pub codec: &'a dyn ColumnCodec,
    pub schema: &'a dyn DetailSchema,
    pub rules: &'a dyn BlockRules,
    pub warnings: &'a dyn Warnings,
}

#[derive(Debug)]
pub enum StoreError {
    Sqlite(rusqlite::Error),
    /// A stored body or row that cannot be read, or that does not rebuild.
    Invalid(String),
}

impl StoreError {
    /// `SQLITE_BUSY|SQLITE_LOCKED|database is locked`.
    pub fn is_busy(&self) -> bool {
        matches!(self, StoreError::Sqlite(error) if matches!(error.sqlite_error_code(), Some(rusqlite::ErrorCode::DatabaseBusy | rusqlite::ErrorCode::DatabaseLocked)))
    }
}

impl std::fmt::Display for StoreError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            StoreError::Sqlite(error) => write!(f, "{error}"),
            StoreError::Invalid(why) => f.write_str(why),
        }
    }
}

impl std::error::Error for StoreError {}

impl From<rusqlite::Error> for StoreError {
    fn from(error: rusqlite::Error) -> Self {
        StoreError::Sqlite(error)
    }
}

fn tool_call(block: &Value) -> Option<&Map<String, Value>> {
    if block.get("kind").and_then(Value::as_str) != Some("tool") {
        return None;
    }
    block.get("toolCall").and_then(Value::as_object)
}

/// `blocks` with the movable output of every eligible tool call replaced by `''`
/// and a mark, plus what left. `None` when nothing moves.
pub fn split_tool_outputs(blocks: &[Value], schema: &dyn DetailSchema, rules: &dyn BlockRules) -> Option<(Vec<Value>, Moved)> {
    let mut seen: HashMap<&str, usize> = HashMap::new();
    for id in blocks.iter().filter_map(tool_call).filter_map(|tc| tc.get("id").and_then(Value::as_str)) {
        *seen.entry(id).or_default() += 1;
    }
    let mut moved = Moved::new();
    let mut out: Option<Vec<Value>> = None;
    for (i, block) in blocks.iter().enumerate() {
        let Some(tc) = tool_call(block) else { continue };
        let Some(id) = tc.get("id").and_then(Value::as_str).filter(|id| !id.is_empty() && seen.get(id) == Some(&1)) else { continue };
        if tc.contains_key("movedOutput") || !matches!(tc.get("status").and_then(Value::as_str), Some("success" | "error")) {
            continue;
        }
        let Some(detail @ Value::Object(raw)) = tc.get("detail") else { continue };
        // What the wire strips is decided on the sanitized detail.
        let Some(clean) = schema.parse(detail) else { continue };
        let mut detail_out = Map::new();
        let mut detail_mark = Map::new();
        let mut chars = 0;
        for key in STRIP_FIELDS {
            let Some(v) = clean.get(key).and_then(Value::as_str) else { continue };
            if !v.is_empty() && raw.get(key).and_then(Value::as_str) == Some(v) {
                let length = utf16_len(v);
                detail_out.insert(key.into(), v.into());
                detail_mark.insert(key.into(), length.into());
                chars += length;
            }
        }
        let result = tc.get("result").and_then(Value::as_str).filter(|r| !r.is_empty() && rules.contains_same_string(&clean, r));
        chars += result.map_or(0, utf16_len);
        if chars < MIN_MOVED_CHARS {
            continue;
        }

        let mut stub_detail = raw.clone();
        for key in detail_out.keys() {
            stub_detail.insert(key.clone(), "".into());
        }
        let mut mark = Map::new();
        let mut entry = Map::new();
        if !detail_out.is_empty() {
            mark.insert("detail".into(), detail_mark.into());
            entry.insert("detail".into(), detail_out.into());
        }
        let mut stub = tc.clone();
        if let Some(result) = result {
            mark.insert("result".into(), utf16_len(result).into());
            entry.insert("result".into(), result.into());
            stub.shift_remove("result");
        }
        stub.insert("detail".into(), stub_detail.into());
        stub.insert("movedOutput".into(), mark.into());
        moved.insert(id.to_string(), entry.into());
        if let Some(target) = out.get_or_insert_with(|| blocks.to_vec()).get_mut(i).and_then(Value::as_object_mut) {
            target.insert("toolCall".into(), stub.into());
        }
    }
    out.map(|out| (out, moved))
}

/// Puts the stored text back into the marked tool calls, in place, and removes
/// the marks. A field the row filled again keeps the row's text. `only` limits it
/// to those ids. Returns the ids whose text was not found.
pub fn restore_tool_outputs(blocks: &mut [Value], stored: &Moved, only: Option<&HashSet<String>>) -> Vec<String> {
    let mut missing = Vec::new();
    for block in blocks {
        if block.get("kind").and_then(Value::as_str) != Some("tool") {
            continue;
        }
        let Some(tc) = block.get_mut("toolCall").and_then(Value::as_object_mut) else { continue };
        if !tc.contains_key("movedOutput") {
            continue;
        }
        let id = tc.get("id").and_then(Value::as_str);
        if only.is_some_and(|only| !id.is_some_and(|id| only.contains(id))) {
            continue;
        }
        let entry = id.and_then(|id| stored.get(id));
        let named = text::js_string(tc.get("id"));
        tc.shift_remove("movedOutput");
        let Some(entry) = entry else {
            missing.push(named);
            continue;
        };
        if let (Some(fields), Some(detail)) = (entry.get("detail").and_then(Value::as_object), tc.get_mut("detail").and_then(Value::as_object_mut)) {
            for (key, value) in fields {
                if detail.get(key).is_none_or(|v| v.as_str() == Some("")) {
                    detail.insert(key.clone(), value.clone());
                }
            }
        }
        if let Some(result) = entry.get("result") {
            if tc.get("result").is_none_or(|v| v.as_str() == Some("")) {
                tc.insert("result".into(), result.clone());
            }
        }
    }
    missing
}

/// Does this timeline carry at least one mark?
pub fn has_moved_output(blocks: &[Value]) -> bool {
    blocks.iter().filter_map(tool_call).any(|tc| tc.contains_key("movedOutput"))
}

fn column(db: &Connection, sql: &str, id: &str) -> rusqlite::Result<Option<SqlValue>> {
    db.query_row(sql, params![id], |r| r.get(0)).optional()
}

/// The stored text of `message_id`, by tool call id.
pub fn read_tool_outputs(db: &Connection, codec: &dyn ColumnCodec, message_id: &str) -> Result<Moved, StoreError> {
    let Some(body) = column(db, "SELECT body FROM message_tool_outputs WHERE message_id = ?", message_id)? else { return Ok(Moved::new()) };
    let text = codec.decode(&body).map_err(StoreError::Invalid)?.unwrap_or_else(|| "{}".into());
    match parse_js(&text).map_err(|e| StoreError::Invalid(e.to_string()))? {
        Value::Object(entries) => Ok(entries.into_iter().collect()),
        _ => Ok(Moved::new()),
    }
}

fn marked_ids(blocks: &[Value]) -> impl Iterator<Item = &str> {
    blocks
        .iter()
        .filter_map(tool_call)
        .filter(|tc| tc.contains_key("movedOutput"))
        .filter_map(|tc| tc.get("id").and_then(Value::as_str))
}

/// The full read of a parsed timeline: marked tool calls get their text back.
pub fn restore_from_store(db: &Connection, ports: OutputPorts<'_>, message_id: &str, blocks: &mut [Value]) -> Result<(), StoreError> {
    if !has_moved_output(blocks) {
        return Ok(());
    }
    let stored = read_tool_outputs(db, ports.codec, message_id)?;
    let missing = restore_tool_outputs(blocks, &stored, None);
    if !missing.is_empty() {
        let message = format!("[tool-outputs] message {message_id}: no stored output for {}", missing.join(", "));
        ports.warnings.warn_throttled("tool-output-store:missing", &message);
    }
    Ok(())
}

/// The window read: only the calls whose output is drawn by a closed row (`holds`)
/// get their text back, and the wire then ships its beginning. A page without one
/// costs no query.
pub fn restore_session_answers(db: &Connection, ports: OutputPorts<'_>, message_id: &str, blocks: &mut [Value], holds: &dyn Fn(&Value) -> bool) -> Result<(), StoreError> {
    let only: HashSet<String> = blocks
        .iter()
        .map(|block| &block["toolCall"])
        .filter(|tc| tc.get("movedOutput").is_some() && holds(tc))
        .filter_map(|tc| tc["id"].as_str().map(str::to_string))
        .collect();
    if !only.is_empty() {
        let stored = read_tool_outputs(db, ports.codec, message_id)?;
        restore_tool_outputs(blocks, &stored, Some(&only));
    }
    Ok(())
}

/// The same on the JSON text of a `blocks` column; unchanged when it carries no mark.
pub fn restore_blocks_json(db: &Connection, ports: OutputPorts<'_>, message_id: &str, json: Option<String>) -> Result<Option<String>, StoreError> {
    let Some(text) = json.as_deref().filter(|t| t.contains(MOVED_OUTPUT_MARK)) else { return Ok(json) };
    let Ok(Value::Array(mut blocks)) = parse_js(text) else { return Ok(json) };
    restore_from_store(db, ports, message_id, &mut blocks)?;
    Ok(Some(stringify(&Value::Array(blocks))))
}

/// The `blocks` column of a write, and the output that leaves the row with it.
pub struct BlocksColumn {
    /// What goes in `messages.blocks`.
    pub value: SqlValue,
    pub moved: Option<Moved>,
    /// The split timeline before encoding, for the read-back check.
    pub stubbed: Option<Vec<Value>>,
    /// The whole timeline before encoding, and its JSON text.
    pub original: Option<(Vec<Value>, String)>,
}

impl BlocksColumn {
    /// The whole timeline as it would be stored without the split, encoded only when asked.
    pub fn whole(&self, codec: &dyn ColumnCodec) -> SqlValue {
        match &self.original {
            Some((_, text)) => codec.encode(text),
            None => self.value.clone(),
        }
    }
}

/// The `blocks` column for a row about to be written. A row that is not final,
/// or that stays plain text, is written whole.
pub fn blocks_column(ports: OutputPorts<'_>, blocks: Option<&[Value]>, last: bool) -> BlocksColumn {
    let whole = |value| BlocksColumn { value, moved: None, stubbed: None, original: None };
    let Some(blocks) = blocks else { return whole(SqlValue::Null) };
    let lean = Value::Array(ports.rules.redact_deep(ports.rules.lean_blocks(blocks)));
    let text = stringify(&lean);
    let Value::Array(lean) = lean else { return whole(SqlValue::Null) };
    let split = (last && ports.codec.encodes_as_blob(&text)).then(|| split_tool_outputs(&lean, ports.schema, ports.rules)).flatten();
    let Some((stubbed, moved)) = split else { return whole(ports.codec.encode(&text)) };
    let value = Value::Array(stubbed);
    let encoded = ports.codec.encode(&stringify(&value));
    let Value::Array(stubbed) = value else { return whole(ports.codec.encode(&text)) };
    BlocksColumn { value: encoded, moved: Some(moved), stubbed: Some(stubbed), original: Some((lean, text)) }
}

fn compress(body: &str) -> Result<Vec<u8>, StoreError> {
    zstd::bulk::compress(body.as_bytes(), 3).map_err(|e| StoreError::Invalid(e.to_string()))
}

/// Writes the stored text of `message_id` and checks that it rebuilds `original`
/// from `stubbed`: an error, so that the caller's transaction rolls back. The
/// message row must already exist.
pub fn put_tool_outputs(
    db: &Connection,
    ports: OutputPorts<'_>,
    message_id: &str,
    moved: &Moved,
    stubbed: &[Value],
    original: &[Value],
) -> Result<(), StoreError> {
    let before = read_tool_outputs(db, ports.codec, message_id)?;
    let mut body = Map::new();
    for id in marked_ids(stubbed) {
        let entry = moved.get(id).or_else(|| before.get(id)).ok_or_else(|| {
            StoreError::Invalid(format!("tool output {id} of {message_id} is marked but stored nowhere"))
        })?;
        body.insert(id.to_string(), entry.clone());
    }
    db.execute(
        "INSERT OR REPLACE INTO message_tool_outputs (message_id, body) VALUES (?, ?)",
        params![message_id, compress(&stringify(&Value::Object(body)))?],
    )?;
    // Only the calls moved now are put back: an earlier split keeps its mark in `original` too.
    let stored = read_tool_outputs(db, ports.codec, message_id)?;
    let only: HashSet<String> = moved.keys().cloned().collect();
    let bad = stubbed.len() != original.len()
        || stubbed.iter().zip(original).filter(|(s, o)| s != o).any(|(s, o)| {
            let mut block = [s.clone()];
            !restore_tool_outputs(&mut block, &stored, Some(&only)).is_empty() || block[0] != *o
        });
    if bad {
        return Err(StoreError::Invalid(format!("tool outputs of {message_id} do not rebuild the row")));
    }
    Ok(())
}

/// Runs `write_row` and stores the moved output in one transaction. If storing or
/// the check fails, the row is written whole; a busy database goes to the caller.
pub fn write_split_row(
    db: &Connection,
    ports: OutputPorts<'_>,
    message_id: &str,
    col: &BlocksColumn,
    write_row: &mut dyn FnMut(&SqlValue) -> rusqlite::Result<()>,
) -> Result<(), StoreError> {
    let (Some(moved), Some(stubbed), Some((original, _))) = (&col.moved, &col.stubbed, &col.original) else {
        return Ok(write_row(&col.value)?);
    };
    let split = transaction(db, false, || {
        write_row(&col.value)?;
        put_tool_outputs(db, ports, message_id, moved, stubbed, original)
    });
    match split {
        Ok(()) => Ok(()),
        Err(error) if error.is_busy() => Err(error),
        Err(error) => {
            let message = format!("[tool-outputs] message {message_id}: output kept in the row: {error}");
            ports.warnings.warn_throttled("tool-output-store:write", &message);
            Ok(write_row(&col.whole(ports.codec))?)
        }
    }
}

#[derive(Debug, Clone, Copy, Default, PartialEq)]
pub struct BackfillTick {
    pub scanned: usize,
    pub split: usize,
    pub moved_chars: usize,
    /// Nothing left after this tick.
    pub done: bool,
}

fn moved_chars(moved: &Moved) -> usize {
    let length = |v: &Value| v.as_str().map_or(0, utf16_len);
    moved
        .values()
        .map(|e| e.get("result").map_or(0, length) + e.get("detail").and_then(Value::as_object).into_iter().flat_map(Map::values).map(length).sum::<usize>())
        .sum()
}

/// One bounded step of the backfill of the rows written before the split existed.
/// Each row is one immediate transaction that also advances the cursor.
pub fn backfill_tool_outputs_tick(
    db: &Connection,
    ports: OutputPorts<'_>,
    max_rows: usize,
    max_ms: u128,
    now_ms: i64,
) -> Result<BackfillTick, StoreError> {
    let started = Instant::now();
    let state = db
        .query_row("SELECT after_id, finished_at FROM message_tool_outputs_backfill WHERE id = 1", [], |r| {
            Ok((r.get::<_, String>(0)?, r.get::<_, SqlValue>(1)?))
        })
        .optional()?;
    let mut tick = BackfillTick::default();
    let Some((after_id, _)) = state.filter(|(_, finished)| !truthy(Some(&text::sql_json(finished.clone())))) else {
        tick.done = true;
        return Ok(tick);
    };
    let ids: Vec<String> = db
        .prepare("SELECT id FROM messages WHERE id > ? AND partial = 0 AND typeof(blocks) = 'blob' ORDER BY id LIMIT ?")?
        .query_map(params![after_id, max_rows as i64], |r| r.get(0))?
        .collect::<rusqlite::Result<_>>()?;
    if ids.is_empty() {
        db.execute("UPDATE message_tool_outputs_backfill SET finished_at = ? WHERE id = 1", params![iso_time(now_ms)])?;
        tick.done = true;
        return Ok(tick);
    }
    let marks = ports.codec.machine_marks();
    let advance = |id: &str| db.execute("UPDATE message_tool_outputs_backfill SET after_id = ? WHERE id = 1", params![id]);
    for id in &ids {
        tick.scanned += 1;
        let done: Result<Option<Moved>, StoreError> = transaction(db, true, || {
            let row = db
                .query_row("SELECT blocks, partial FROM messages WHERE id = ?", params![id], |r| {
                    Ok((r.get::<_, SqlValue>(0)?, r.get::<_, SqlValue>(1)?))
                })
                .optional()?;
            advance(id)?;
            let Some((blocks @ SqlValue::Blob(_), partial)) = row else { return Ok(None) };
            if truthy(Some(&text::sql_json(partial))) {
                return Ok(None);
            }
            let Some(text) = ports.codec.decode(&blocks).map_err(StoreError::Invalid)? else { return Ok(None) };
            if text.is_empty() || marks.iter().any(|mark| text.contains(mark.as_str())) {
                return Ok(None);
            }
            let Value::Array(parsed) = parse_js(&text).map_err(|e| StoreError::Invalid(e.to_string()))? else { return Ok(None) };
            let Some((stubbed, moved)) = split_tool_outputs(&parsed, ports.schema, ports.rules) else { return Ok(None) };
            let value = Value::Array(stubbed);
            db.execute("UPDATE messages SET blocks = ? WHERE id = ?", params![ports.codec.encode(&stringify(&value)), id])?;
            let Value::Array(stubbed) = value else { return Ok(None) };
            put_tool_outputs(db, ports, id, &moved, &stubbed, &parsed)?;
            Ok(Some(moved))
        });
        match done {
            Ok(Some(moved)) => {
                tick.split += 1;
                tick.moved_chars += moved_chars(&moved);
            }
            Ok(None) => {}
            // Rolled back: a busy database is retried from the same row.
            Err(error) if error.is_busy() => break,
            // Anything else is stepped past, so one row cannot stall the backfill.
            Err(error) => {
                let message = format!("[tool-outputs] backfill left {id} whole: {error}");
                ports.warnings.warn_throttled("tool-output-store:backfill", &message);
                if advance(id).is_err() {
                    break;
                }
            }
        }
        if started.elapsed().as_millis() > max_ms {
            break;
        }
    }
    Ok(tick)
}

/// Splits one stored closed row now (the e2e seed route).
pub fn split_stored_tool_outputs(db: &Connection, ports: OutputPorts<'_>, message_id: &str) -> Result<(), StoreError> {
    let stored = match column(db, "SELECT blocks FROM messages WHERE id = ?", message_id)? {
        Some(value) => ports.codec.decode(&value).map_err(StoreError::Invalid)?,
        None => None,
    };
    let Some(stored) = stored.filter(|s| !s.is_empty()) else { return Ok(()) };
    let Value::Array(parsed) = parse_js(&stored).map_err(|e| StoreError::Invalid(e.to_string()))? else { return Ok(()) };
    let Some((stubbed, moved)) = split_tool_outputs(&parsed, ports.schema, ports.rules) else { return Ok(()) };
    let value = Value::Array(stubbed);
    db.execute("UPDATE messages SET blocks = ? WHERE id = ?", params![ports.codec.encode(&stringify(&value)), message_id])?;
    let Value::Array(stubbed) = value else { return Ok(()) };
    put_tool_outputs(db, ports, message_id, &moved, &stubbed, &parsed)
}

pub const BACKFILL_EVERY_MS: i64 = 2_000;
pub const BACKFILL_MAX_ROWS: usize = 20;
pub const BACKFILL_MAX_MS: u128 = 15;
/// A timer this late means the server is busy with something else.
pub const BACKFILL_BUSY_LAG_MS: i64 = 100;

/// The background run of the backfill. Whoever owns the database sleeps the
/// delay [`Backfill::run`] returns and calls it again; `None` means stop.
/// The first delay is [`Backfill::start_delay_ms`].
#[derive(Debug, Clone)]
pub struct Backfill {
    pub every_ms: i64,
    pub start_delay_ms: i64,
    pub max_rows: usize,
    pub max_ms: u128,
    total: BackfillTick,
}

impl Default for Backfill {
    fn default() -> Self {
        Self { every_ms: BACKFILL_EVERY_MS, start_delay_ms: BACKFILL_EVERY_MS, max_rows: BACKFILL_MAX_ROWS, max_ms: BACKFILL_MAX_MS, total: BackfillTick::default() }
    }
}

impl Backfill {
    /// `late_ms`: how long after its due time the timer fired.
    pub fn run(&mut self, db: &Connection, ports: OutputPorts<'_>, late_ms: i64, now_ms: i64, log: &mut dyn FnMut(String)) -> Option<i64> {
        if late_ms > BACKFILL_BUSY_LAG_MS {
            return Some(self.every_ms * 5);
        }
        let tick = match backfill_tool_outputs_tick(db, ports, self.max_rows, self.max_ms, now_ms) {
            Ok(tick) => tick,
            Err(error) => {
                log(format!("[tool-outputs] backfill stopped: {error}"));
                return None;
            }
        };
        self.total.scanned += tick.scanned;
        self.total.split += tick.split;
        self.total.moved_chars += tick.moved_chars;
        if !tick.done {
            return Some(self.every_ms);
        }
        if self.total.scanned > 0 {
            log(format!(
                "[tool-outputs] backfill done: {} rows read, {} split, {:.1} MB of output moved out of the rows",
                self.total.scanned,
                self.total.split,
                self.total.moved_chars as f64 / 1_048_576.0
            ));
        }
        None
    }
}
