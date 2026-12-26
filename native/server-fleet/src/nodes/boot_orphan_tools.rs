//! Boot cleanup (`lib/boot-orphan-tools.ts`): a finalized message must never
//! carry a tool still marked running. `messages` and `owed_answers` belong to
//! the chat slice, so every read and write goes through [`OrphanStore`].

use std::collections::HashSet;

use serde_json::Value;

use crate::nodes::jsval::{parse_time, stringify, trim};
use crate::nodes::orphan_tools::finalize_orphan_tool;
use crate::ports::nodes::{OrphanRow, OrphanStore, OwedAnswer, OwedMark, ScanWindow};

pub const INTERRUPTED_MARKER: &str = "⚠️ Turno interrotto prima di una risposta finale: la sessione si è chiusa mentre un tool era ancora in corso (probabile comando che non è terminato). Il tool interessato risulta in errore qui sotto. Puoi rilanciarlo o riprendere da qui.";

fn mentions_running(text: &str) -> bool {
    ["running", "pending", "waiting_for_input", "awaiting_permission"]
        .iter()
        .any(|s| text.contains(&format!("\"status\":\"{s}\"")))
        || text.contains("\"answerRelay\":\"queued\"")
}

fn joined(tool_calls: &Option<String>, blocks: &Option<String>) -> String {
    format!("{}{}", tool_calls.as_deref().unwrap_or(""), blocks.as_deref().unwrap_or(""))
}

struct Walk<'a, S> {
    store: &'a S,
    owed: Vec<OwedAnswer>,
    seen: HashSet<(String, String)>,
    row_owed: Vec<OwedMark>,
    alive: bool,
    now: i64,
    closed_any: bool,
    tools: usize,
}

impl<S: OrphanStore> Walk<'_, S> {
    fn collect(&mut self, tc: &Value, row: &OrphanRow) {
        let Some(owed) = self.store.owed_answer_of(tc, row.session_key.as_deref(), &row.id) else { return };
        // By chat and tool call: a fork keeps the ids of the chat it came from.
        if !self.seen.insert((owed.session_key.clone(), owed.tool_call_id.clone())) {
            return;
        }
        let at = tc["userResponse"]["submittedAt"].as_str().and_then(parse_time).unwrap_or(self.now);
        self.row_owed.push(OwedMark { tool_call_id: owed.tool_call_id.clone(), session_key: owed.session_key.clone(), row_id: row.id.clone(), at });
        self.owed.push(owed);
    }

    fn sweep(&mut self, tc: &mut Value) -> bool {
        let was = tc.get("status").cloned();
        if !finalize_orphan_tool(tc, self.alive, self.now) {
            return false;
        }
        if tc["status"] == "error" && was != Some("error".into()) {
            self.closed_any = true;
        }
        self.tools += 1;
        true
    }

    /// One JSON column: `calls` gives the tool call inside each item. Returns the
    /// new text when something was closed. A malformed column is left alone.
    fn column(&mut self, text: Option<&str>, row: &OrphanRow, blocks: bool) -> Option<String> {
        let mut parsed: Value = serde_json::from_str(text.filter(|t| !t.is_empty())?).ok()?;
        let items = parsed.as_array_mut()?;
        let mut changed = false;
        let tool_of = |item: &mut Value| -> bool { !blocks || item["kind"] == "tool" };
        for item in items.iter_mut() {
            if !tool_of(item) {
                continue;
            }
            let call = if blocks { item.get_mut("toolCall") } else { Some(item) };
            if let Some(call) = call {
                changed |= self.sweep(call);
            }
        }
        for item in items.iter_mut() {
            if !tool_of(item) {
                continue;
            }
            let call = if blocks { item.get_mut("toolCall") } else { Some(item) };
            if let Some(call) = call {
                self.collect(call, row);
            }
        }
        changed.then(|| stringify(&parsed))
    }
}

/// `live_sessions`: the chats whose child the broker still lists alive. Returns
/// the answers still owed to the model.
pub fn finalize_orphaned_running_tools(store: &impl OrphanStore, live_sessions: &HashSet<String>, scan: Option<&ScanWindow>, now: i64) -> Vec<OwedAnswer> {
    let mut walk = Walk { store, owed: Vec::new(), seen: HashSet::new(), row_owed: Vec::new(), alive: false, now, closed_any: false, tools: 0 };
    if let Err(error) = run(&mut walk, live_sessions, scan) {
        eprintln!("[boot] finalizeOrphanedRunningTools failed: {error}");
    }
    walk.owed
}

fn run<S: OrphanStore>(walk: &mut Walk<'_, S>, live: &HashSet<String>, scan: Option<&ScanWindow>) -> Result<(), String> {
    let store = walk.store;
    let mut rows = Vec::new();
    store.candidates(scan, &mut |row| {
        // Only what will be rewritten is kept.
        if mentions_running(&joined(&row.tool_calls, &row.blocks)) {
            rows.push(row);
        }
    })?;
    if rows.is_empty() {
        return Ok(());
    }
    for row in &rows {
        walk.alive = row.session_key.as_ref().is_some_and(|s| !s.is_empty() && live.contains(s));
        walk.row_owed.clear();
        walk.closed_any = false;
        let tool_calls = walk.column(row.tool_calls.as_deref(), row, false);
        let blocks = walk.column(row.blocks.as_deref(), row, true);
        if tool_calls.is_some() || blocks.is_some() {
            let content = store.content_of(&row.id)?;
            let has_prose = content.as_deref().is_some_and(|c| !trim(c).is_empty());
            // Not on a live session, nor over the restart notice of a cut row.
            let content = if has_prose || walk.alive || !walk.closed_any || row.end_reason.as_deref() == Some("cut-by-restart") {
                content
            } else {
                Some(INTERRUPTED_MARKER.to_string())
            };
            store.rewrite(&row.id, content.as_deref(), tool_calls.as_deref(), blocks.as_deref(), &walk.row_owed)?;
        } else {
            for mark in &walk.row_owed {
                store.mark_owed(mark)?;
            }
        }
    }
    // Second pass: an interrupted turn with no final prose gets the explanation.
    // The ids are collected before writing.
    let mut explain = Vec::new();
    store.silent_rows(scan, &mut |row| {
        if joined(&row.tool_calls, &row.blocks).contains("Interrotto") {
            explain.push(row.id);
        }
    })?;
    for id in explain {
        store.set_content(&id, INTERRUPTED_MARKER)?;
    }
    // Third pass: the mute turns with prose, which the chat slice judges.
    let marker = INTERRUPTED_MARKER.strip_prefix("⚠️").unwrap_or(INTERRUPTED_MARKER).trim_start();
    store.explain_mute_turns(marker, scan)
}
