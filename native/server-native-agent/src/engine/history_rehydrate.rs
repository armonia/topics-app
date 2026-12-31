//! `history-rehydrate.ts`: the history of a session rebuilt from the stored
//! thread, after a restart or an eviction, in the shape the API accepts.

use std::collections::HashSet;
use std::sync::LazyLock;

use regex::Regex;
use serde_json::{Map, Value};

use super::user_words::{person_words_of_rows, PersonWord};
use super::compaction::{clip_tool_result, compact_with_words, CompactOptions, RESULT_HEAD_CHARS, RESULT_TAIL_CHARS};
use super::deps::ImageNotes;
use super::text::{byte_at, len16};
use super::wire::text_block;
use crate::image_views;
use crate::api::{is_blank_for_api, AgentMessage, Block, ChatRole, Content};
use crate::ports::{EngineHost, ThreadStore};

/// One row of a conversation as the store holds it (`PersistedTurn`).
#[derive(Debug, Clone, Default, PartialEq)]
pub struct PersistedTurn {
    pub role: String,
    pub content: String,
    /// A turn cut halfway: a stump, not an answer.
    pub partial: bool,
    /// The row's tool calls (`ToolCall[]`), as stored.
    pub tool_calls: Option<Vec<Value>>,
    pub id: Option<String>,
    /// A person's row that the turn of this assistant row read mid-turn.
    pub steered_into: Option<String>,
    /// The row's marks (who wrote it) and its date: what `person_words_of_rows` reads.
    pub blocks: Option<Value>,
    pub timestamp: Option<String>,
}

impl PersistedTurn {
    /// From the row as `PersistedTurn` is written in JSON.
    pub fn from_value(row: &Value) -> Self {
        let text = |key: &str| row[key].as_str().map(str::to_owned);
        Self {
            role: text("role").unwrap_or_default(),
            content: text("content").unwrap_or_default(),
            partial: row["partial"] == true || row["partial"].as_f64() == Some(1.0),
            tool_calls: row["toolCalls"].as_array().cloned(),
            id: text("id"),
            steered_into: text("steeredInto"),
            blocks: row.get("blocks").filter(|b| b.is_array()).cloned(),
            timestamp: text("timestamp"),
        }
    }
}

/// What a call gets when its row recorded no outcome: silence must not read as success.
const NO_RESULT_RECORDED: &str =
    "[no result recorded: the turn was interrupted before this call finished; run it again if its outcome matters]";

/// The window a rebuilt history is compacted against, in estimated tokens. It
/// runs before a model is chosen, and a tool-heavy history is far denser than
/// the estimate.
pub const REHYDRATE_WINDOW_TOKENS: u64 = 110_000;

/// The person's words among the rows of a thread.
fn person_words_of(thread: &[PersistedTurn]) -> Vec<PersonWord> {
    person_words_of_rows(thread.iter().map(|r| (r.role.as_str(), r.content.as_str(), r.blocks.as_ref(), r.timestamp.as_deref())))
}

/// The thread without the rows of the message about to be sent: it is not quoted as removed.
fn before_message(thread: &[PersistedTurn], message_rows: usize) -> &[PersistedTurn] {
    let mut end = thread.len();
    for _ in 0..message_rows.max(1) {
        if end == 0 || thread[end - 1].role != "user" {
            break;
        }
        end -= 1;
    }
    &thread[..end]
}

/// The thread without the cut answers at its end whose message is being sent
/// again on its own row: behind them that row would read as history too.
fn without_resent_cut(thread: &[PersistedTurn]) -> &[PersistedTurn] {
    let resent = |r: &PersistedTurn| r.blocks.as_ref().and_then(Value::as_array).is_some_and(|b| b.iter().any(|b| b["kind"] == "ripreso"));
    let empty = |r: &PersistedTurn| r.tool_calls.as_ref().is_none_or(|c| c.is_empty()) && (r.partial || is_blank_for_api(&r.content) || resent(r));
    let mut end = thread.len();
    let mut cut = false;
    while end > 0 && thread[end - 1].role == "assistant" && empty(&thread[end - 1]) {
        cut |= resent(&thread[end - 1]);
        end -= 1;
    }
    if cut {
        &thread[..end]
    } else {
        thread
    }
}

/// Steered rows go back before the turn that read them.
pub fn place_steered_rows(thread: &[PersistedTurn]) -> Vec<&PersistedTurn> {
    let ids: HashSet<&str> = thread.iter().filter_map(|r| r.id.as_deref()).collect();
    let steered = |r: &PersistedTurn| r.steered_into.as_deref().filter(|into| !into.is_empty() && ids.contains(into)).is_some();
    let mut out: Vec<(usize, &PersistedTurn)> = thread.iter().enumerate().filter(|(_, r)| !steered(r)).collect();
    for (index, row) in thread.iter().enumerate() {
        let Some(into) = row.steered_into.as_deref().filter(|i| !i.is_empty()) else { continue };
        if out.iter().any(|(i, _)| *i == index) {
            continue;
        }
        if let Some(at) = out.iter().position(|(_, r)| r.id.as_deref() == Some(into)) {
            out.insert(at, (index, row));
        }
    }
    out.into_iter().map(|(_, r)| r).collect()
}

/// From a stored thread to the history a session restarts with. Stumps and empty
/// rows go, it opens on `user`, the row of the turn about to start is dropped,
/// roles alternate, tool calls come back as pairs, and the whole is compacted
/// against `window_tokens` (`None`: the caller sizes it itself).
pub fn history_from_persisted_thread(
    thread: &[PersistedTurn],
    message_rows: usize,
    window_tokens: Option<u64>,
    host: &dyn EngineHost,
    notes: &dyn ImageNotes,
) -> Vec<AgentMessage> {
    let mut rows = Vec::new();
    for row in place_steered_rows(without_resent_cut(thread)) {
        let assistant = row.role == "assistant";
        let calls = row.tool_calls.as_deref().filter(|c| assistant && !c.is_empty());
        if let Some(calls) = calls {
            expand_tool_calls(&mut rows, &row.content, calls, row.partial, host, notes);
            continue;
        }
        if row.partial || is_blank_for_api(&row.content) {
            continue;
        }
        let role = if assistant { ChatRole::Assistant } else { ChatRole::User };
        rows.push(AgentMessage { role, content: Content::Text(row.content.clone()) });
    }
    let Some(first_user) = rows.iter().position(|m| m.role == ChatRole::User) else { return Vec::new() };
    let mut rows = rows.split_off(first_user);
    // Only the user's prose: a tail of results answers the call before it.
    for _ in 0..message_rows.max(1) {
        match rows.last() {
            Some(AgentMessage { role: ChatRole::User, content: Content::Text(_) }) => rows.pop(),
            _ => break,
        };
    }
    let mut merged: Vec<AgentMessage> = Vec::new();
    for m in rows {
        match merged.last_mut() {
            Some(previous) if previous.role == m.role => {
                let before = std::mem::replace(&mut previous.content, Content::Text(String::new()));
                previous.content = join_content(before, m.content);
            }
            _ => merged.push(m),
        }
    }
    match window_tokens {
        None => merged,
        Some(window) => {
            let options = CompactOptions { window_tokens: Some(window as f64), ..CompactOptions::default() };
            let words = person_words_of(before_message(thread, message_rows));
            compact_with_words(&merged, options, Some(&words), notes).messages
        }
    }
}

/// Two neighbours of one role become one. When one text starts with the whole of
/// the other it is the same turn written twice: the longer one wins, or the API
/// reads the repeat as an attempt to copy model output and refuses.
fn join_content(a: Content, b: Content) -> Content {
    match (a, b) {
        (Content::Text(a), Content::Text(b)) => {
            if !a.is_empty() && b.starts_with(&a) {
                Content::Text(b)
            } else if !b.is_empty() && a.starts_with(&b) {
                Content::Text(a)
            } else {
                Content::Text(format!("{a}\n\n{b}"))
            }
        }
        (a, b) => {
            let mut blocks = to_blocks(a);
            blocks.extend(to_blocks(b));
            Content::Blocks(blocks)
        }
    }
}

fn to_blocks(content: Content) -> Vec<Block> {
    match content {
        Content::Blocks(blocks) => blocks,
        Content::Text(text) if is_blank_for_api(&text) => Vec::new(),
        Content::Text(text) => vec![text_block(text)],
    }
}

/// A row with tool calls back in the API's shape: calls that started at the same
/// cursor are one round.
fn expand_tool_calls(
    out: &mut Vec<AgentMessage>,
    content: &str,
    calls: &[Value],
    partial: bool,
    host: &dyn EngineHost,
    notes: &dyn ImageNotes,
) {
    let mut rounds: Vec<(Option<f64>, Vec<&Value>)> = Vec::new();
    for call in calls {
        let offset = call["contentOffset"].as_f64();
        match rounds.last_mut() {
            Some((current, list)) if offset.is_none() || *current == offset => list.push(call),
            _ => rounds.push((offset, vec![call])),
        }
    }
    let total = len16(content);
    let mut cursor = 0usize;
    for (offset, round) in rounds {
        let at = offset.map_or(cursor, |o| (o.max(cursor as f64) as usize).min(total));
        let before = content.get(byte_at(content, cursor)..byte_at(content, at)).unwrap_or_default();
        cursor = at;
        let mut blocks = to_blocks(Content::Text(before.to_string()));
        blocks.extend(round.iter().map(|call| {
            let args = match &call["args"] {
                Value::Null => Value::Object(Map::new()),
                args => host.redact_deep(args.clone()),
            };
            Block {
                kind: "tool_use".into(),
                id: Some(api_tool_id(call["id"].as_str().unwrap_or_default())),
                name: Some(api_tool_name(call["name"].as_str())),
                // Stored args that are not an object cannot be a tool's input.
                input: Some(args.as_object().cloned().unwrap_or_default()),
                ..Block::default()
            }
        }));
        out.push(AgentMessage { role: ChatRole::Assistant, content: Content::Blocks(blocks) });
        let results = round.iter().map(|call| result_block(call, host, notes)).collect();
        out.push(AgentMessage { role: ChatRole::User, content: Content::Blocks(results) });
    }
    // The closing sentence of a cut turn is a stump.
    let trailing = content.get(byte_at(content, cursor)..).unwrap_or_default();
    if !partial && !is_blank_for_api(trailing) {
        out.push(AgentMessage { role: ChatRole::Assistant, content: Content::Text(trailing.to_string()) });
    }
}

static API_TOOL_NAME: LazyLock<Option<Regex>> = LazyLock::new(|| Regex::new(r"^[a-zA-Z0-9_-]{1,128}$").ok());

/// A stored name as the API accepts it: some engines store the row's title.
pub fn api_tool_name(name: Option<&str>) -> String {
    let name = name.unwrap_or_default();
    if API_TOOL_NAME.as_ref().is_some_and(|re| re.is_match(name)) {
        return name.to_string();
    }
    let mut slug = String::new();
    let mut gap = false;
    for c in name.chars() {
        if c.is_ascii_alphanumeric() || c == '_' || c == '-' {
            if gap {
                slug.push('_');
                gap = false;
            }
            slug.push(c);
        } else {
            gap = true;
        }
    }
    if gap {
        slug.push('_');
    }
    let slug: String = slug.trim_matches('_').chars().take(64).collect();
    if slug.is_empty() { "tool".into() } else { slug }
}

pub fn api_tool_id(id: &str) -> String {
    let fine = |c: char| c.is_ascii_alphanumeric() || c == '_' || c == '-';
    let mut out = String::new();
    for c in id.chars() {
        if fine(c) {
            out.push(c);
        } else {
            // One per UTF-16 unit, as a regex without the `u` flag replaces.
            out.extend(std::iter::repeat_n('_', c.len_utf16()));
        }
    }
    if out.is_empty() { "tool_call".into() } else { out }
}

fn result_block(call: &Value, host: &dyn EngineHost, notes: &dyn ImageNotes) -> Block {
    let text = host.tool_call_result_text(call);
    let error = call["error"].as_str().filter(|e| !e.is_empty());
    let id = Some(api_tool_id(call["id"].as_str().unwrap_or_default()));
    let block = |content: String, is_error: bool| Block {
        kind: "tool_result".into(),
        tool_use_id: id.clone(),
        content: Some(content.into()),
        is_error: is_error.then_some(true),
        ..Block::default()
    };
    if text.is_none() && error.is_none() {
        return block(NO_RESULT_RECORDED.into(), true);
    }
    let is_error = call["status"] == "error" || text.is_none();
    let body = match &text {
        // The image is not stored: the caption alone would claim it is there.
        Some(text) => match notes.image_caption_path(text).filter(|p| !p.is_empty()) {
            Some(path) => image_views::placeholder_text(Some(&path), Some(text), true),
            None => text.clone(),
        },
        None => error.unwrap_or_default().to_string(),
    };
    // Capped like a live result.
    block(clip_tool_result(&host.redact_secrets(&body), RESULT_HEAD_CHARS, RESULT_TAIL_CHARS), is_error)
}

/// The history to restart this session with; empty when it cannot be known, so
/// that a failed repair costs a turn without memory and not the turn.
pub fn rehydrate_history(
    store: Option<&dyn ThreadStore>,
    session_key: &str,
    message_rows: usize,
    window_tokens: Option<u64>,
    host: &dyn EngineHost,
    notes: &dyn ImageNotes,
) -> Vec<AgentMessage> {
    let Some(store) = store else { return Vec::new() };
    let Ok(rows) = store.load_active_thread(session_key) else { return Vec::new() };
    let thread = super::history_source::persisted_turns(&rows);
    // Cutting the carried rows twice took an unanswered message of the person with them.
    let message_rows = if store.leaves_out_waiting() { 1 } else { message_rows };
    history_from_persisted_thread(&thread, message_rows, window_tokens, host, notes)
}
