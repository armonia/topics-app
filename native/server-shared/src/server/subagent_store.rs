//! `server/lib/subagent-store.ts`: the `subagents` table. Writes `subagents`,
//! `subagent_reported_turns`, `subagent_started_turns` and, through
//! `mark_system_chat`, `system_chats`.
//!
//! Every read and write is best effort, as in Bun: a database without the table
//! gives the fallback. `at` is `new Date().toISOString()` of the caller.

use std::collections::HashSet;

use serde::{Deserialize, Serialize};
use serde_json::Value;
use topics_server_core::js;
use topics_server_core::rusqlite::{self, params, Connection, OptionalExtension, Params, Row};

use super::wake_adoption::mark_system_chat;
use crate::ports::SubagentWaitEvents;
use crate::shared::project_keys::PROJECT_PANES_PREFIX;
use crate::shared::provider_hold::js_date_parse;

/// "running", "retired", "stopped" or "lost".
pub type SubagentState = String;
/// "claude-code" or "topics".
pub type SubagentRuntime = String;
/// "asked", "fallback" or "default".
pub type SubagentRuntimeReason = String;

pub const SUBAGENT_RESUME_WINDOW_MS: i64 = 24 * 60 * 60_000;
pub const SUBAGENT_RETIRE_IDLE_MS: i64 = 15 * 60_000;

#[derive(Clone, Debug, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct SubagentRow {
    pub id: String,
    pub parent_session_key: String,
    pub name: String,
    pub model: Option<String>,
    pub agent_type: Option<String>,
    pub effort: Option<String>,
    pub prompt_snippet: Option<String>,
    pub cwd: String,
    pub branch: Option<String>,
    pub claude_session_id: Option<String>,
    pub state: SubagentState,
    pub turns_reported: i64,
    pub reported_at: Option<String>,
    pub created_at: String,
    pub ended_at: Option<String>,
    pub runtime: SubagentRuntime,
    pub session_key: Option<String>,
    pub tools: Option<Vec<String>>,
    pub remote_machine_id: Option<String>,
    pub remote_run_id: Option<String>,
}

/// What `insert_subagent` takes.
#[derive(Clone, Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct NewSubagent {
    pub id: String,
    pub parent_session_key: String,
    pub name: String,
    pub model: Option<String>,
    pub agent_type: Option<String>,
    pub effort: Option<String>,
    pub prompt_snippet: Option<String>,
    pub cwd: String,
    pub branch: Option<String>,
    pub claude_session_id: Option<String>,
    pub created_at: String,
    pub runtime: Option<String>,
    pub session_key: Option<String>,
    pub tools: Option<Vec<String>>,
    pub runtime_reason: Option<String>,
}

fn parse_tools(raw: Option<String>) -> Option<Vec<String>> {
    let raw = raw.filter(|r| !r.is_empty())?;
    match serde_json::from_str::<Value>(&raw) {
        Ok(Value::Array(items)) => Some(items.iter().filter_map(|t| t.as_str().map(str::to_string)).collect()),
        _ => None,
    }
}

fn from_raw(r: &Row<'_>) -> rusqlite::Result<SubagentRow> {
    Ok(SubagentRow {
        id: r.get(0)?,
        parent_session_key: r.get(1)?,
        name: r.get(2)?,
        model: r.get(3)?,
        agent_type: r.get(4)?,
        effort: r.get(5)?,
        prompt_snippet: r.get(6)?,
        cwd: r.get(7)?,
        branch: r.get(8)?,
        claude_session_id: r.get(9)?,
        state: r.get(10)?,
        turns_reported: r.get(11)?,
        reported_at: r.get(12)?,
        created_at: r.get(13)?,
        ended_at: r.get(14)?,
        runtime: if r.get::<_, Option<String>>(15)?.as_deref() == Some("topics") { "topics" } else { "claude-code" }.to_string(),
        session_key: r.get(16)?,
        tools: parse_tools(r.get(17)?),
        remote_machine_id: r.get(18)?,
        remote_run_id: r.get(19)?,
    })
}

const COLUMNS: &str = "id, parent_session_key, name, model, agent_type, effort, prompt_snippet, cwd, branch, claude_session_id, state, turns_reported, reported_at, created_at, ended_at, runtime, session_key, tools, remote_machine_id, remote_run_id";

fn one<T>(db: &Connection, sql: &str, args: impl Params, map: impl FnOnce(&Row<'_>) -> rusqlite::Result<T>) -> Option<T> {
    db.query_row(sql, args, map).optional().ok().flatten()
}

fn rows(db: &Connection, filter: &str, args: impl Params) -> Vec<SubagentRow> {
    let read = || -> rusqlite::Result<Vec<SubagentRow>> {
        let mut statement = db.prepare(&format!("SELECT {COLUMNS} FROM subagents {filter}"))?;
        let rows = statement.query_map(args, from_raw)?.collect();
        rows
    };
    read().unwrap_or_default()
}

fn run(db: &Connection, sql: &str, args: impl Params) -> usize {
    db.execute(sql, args).unwrap_or(0)
}

fn count(db: &Connection, sql: &str, args: impl Params) -> i64 {
    one(db, sql, args, |r| r.get(0)).unwrap_or(0)
}

/// The parent chat of a child, told that the children changed.
fn announce_child_change(db: &Connection, wait: &dyn SubagentWaitEvents, id: &str) {
    let parent: Option<String> =
        one(db, "SELECT parent_session_key AS p FROM subagents WHERE id = ?", [id], |r| r.get(0));
    wait.note_subagent_wait_changed(parent.as_deref());
}

pub fn insert_subagent(db: &Connection, wait: &dyn SubagentWaitEvents, row: &NewSubagent, at: &str) {
    let runtime = row.runtime.as_deref().unwrap_or("claude-code");
    let tools = row.tools.as_ref().map(|t| js::stringify(&Value::from(t.clone())));
    run(
        db,
        "INSERT OR REPLACE INTO subagents (id, parent_session_key, name, model, agent_type, effort, prompt_snippet, cwd, branch, claude_session_id, state, turns_reported, created_at, runtime, session_key, tools)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'running', 0, ?, ?, ?, ?)",
        params![row.id, row.parent_session_key, row.name, row.model, row.agent_type, row.effort, row.prompt_snippet, row.cwd, row.branch, row.claude_session_id, row.created_at, runtime, row.session_key, tools],
    );
    if runtime == "topics" {
        mark_system_chat(db, &row.id, "subagent", at);
    }
    // Its own statement: a database without the column still gets the row.
    if let Some(reason) = row.runtime_reason.as_deref().filter(|r| !r.is_empty()) {
        run(db, "UPDATE subagents SET runtime_reason = ? WHERE id = ?", params![reason, row.id]);
    }
    wait.note_subagent_wait_changed(Some(&row.parent_session_key));
}

pub fn subagent_runtime_reason(db: &Connection, id: &str) -> Option<SubagentRuntimeReason> {
    one(db, "SELECT runtime_reason AS v FROM subagents WHERE id = ?", [id], |r| r.get::<_, Option<String>>(0))
        .flatten()
        .filter(|v| matches!(v.as_str(), "asked" | "fallback" | "default"))
}

pub fn move_subagent_to_engine(db: &Connection, id: &str, session_key: &str, tools: Option<&[String]>, model: Option<&str>) {
    let tools = tools.map(|t| js::stringify(&Value::from(t.to_vec())));
    run(
        db,
        "UPDATE subagents SET runtime = 'topics', session_key = ?, tools = ?, model = COALESCE(?, model), state = 'running', ended_at = NULL WHERE id = ?",
        params![session_key, tools, model, id],
    );
}

pub fn mark_subagent_engaged(db: &Connection, id: &str, at: &str) {
    run(db, "UPDATE subagents SET engaged_at = COALESCE(engaged_at, ?) WHERE id = ?", [at, id]);
}

fn has_mark(db: &Connection, sql: &str, id: &str) -> bool {
    one(db, sql, [id], |r| r.get::<_, Option<String>>(0)).flatten().is_some_and(|v| !v.is_empty())
}

pub fn is_subagent_engaged(db: &Connection, id: &str) -> bool {
    has_mark(db, "SELECT engaged_at AS v FROM subagents WHERE id = ?", id)
}

pub fn mark_subagent_remote(db: &Connection, id: &str, machine_id: &str, run_id: &str) {
    run(db, "UPDATE subagents SET remote_machine_id = ?, remote_run_id = ? WHERE id = ?", [machine_id, run_id, id]);
}

/// `machine: "local"`: the caller asked for this machine, so a child in line never leaves it.
pub fn pin_subagent_local(db: &Connection, id: &str) {
    run(db, "UPDATE subagents SET pinned_local = 1 WHERE id = ?", [id]);
}

pub fn is_subagent_pinned_local(db: &Connection, id: &str) -> bool {
    has_mark(db, "SELECT pinned_local AS v FROM subagents WHERE id = ?", id)
}

/// A native child still in line left for a paired node (SUBAGENT-42): its row becomes a
/// node child's, with no chat and no queued prompt, so nothing here sends its task again.
pub fn move_queued_subagent_to_node(db: &Connection, id: &str, machine_id: &str, run_id: &str, branch: &str) -> bool {
    run(
        db,
        "UPDATE subagents SET runtime = 'claude-code', session_key = NULL, queued_prompt = NULL, branch = ?, remote_machine_id = ?, remote_run_id = ? WHERE id = ? AND state = 'running'",
        [branch, machine_id, run_id, id],
    ) > 0
}

// ── A child on a node: silence and follow-ups ──────────────────────────────

/// The node did not answer about this run: keeps the first such moment, across
/// restarts, and returns it.
pub fn mark_remote_silent(db: &Connection, id: &str, now: i64) -> i64 {
    run(db, "UPDATE subagents SET remote_silent_since = COALESCE(remote_silent_since, ?) WHERE id = ?", params![now, id]);
    remote_silent_since(db, id).unwrap_or(now)
}

pub fn remote_silent_since(db: &Connection, id: &str) -> Option<i64> {
    db.query_row("SELECT remote_silent_since FROM subagents WHERE id = ?", [id], |r| r.get(0)).ok().flatten()
}

pub fn clear_remote_silent(db: &Connection, id: &str) {
    run(db, "UPDATE subagents SET remote_silent_since = NULL WHERE id = ?", [id]);
}

pub fn remote_mandate_of(db: &Connection, id: &str) -> Option<String> {
    db.query_row("SELECT remote_mandate FROM subagents WHERE id = ?", [id], |r| r.get(0)).ok().flatten()
}

pub fn set_remote_mandate(db: &Connection, id: &str, mandate: &str) {
    run(db, "UPDATE subagents SET remote_mandate = ? WHERE id = ?", [mandate, id]);
}

/// A follow-up started a new run for an ended node child: the same row works again.
/// The spend rows with no run belong to the one that ended, so the new one is
/// measured from zero.
pub fn revive_remote_child(db: &Connection, wait: &dyn SubagentWaitEvents, id: &str, machine_id: &str, run_id: &str, branch: &str, prior_run_id: &str) -> bool {
    run(db, "UPDATE subagent_remote_spend SET run_id = ? WHERE subagent_id = ? AND run_id IS NULL", [prior_run_id, id]);
    let revived = run(
        db,
        "UPDATE subagents SET state = 'running', ended_at = NULL, remote_silent_since = NULL, remote_machine_id = ?, remote_run_id = ?, branch = ? WHERE id = ?",
        [machine_id, run_id, branch, id],
    ) > 0;
    announce_child_change(db, wait, id);
    revived
}

/// A child given up while its run was still going on the node: the same run is waited for again.
pub fn resume_remote_run(db: &Connection, wait: &dyn SubagentWaitEvents, id: &str, run_id: &str) {
    run(db, "UPDATE subagents SET state = 'running', ended_at = NULL, remote_silent_since = NULL WHERE id = ? AND state = 'lost' AND remote_run_id = ?", [id, run_id]);
    announce_child_change(db, wait, id);
}

pub fn count_running_local_children(db: &Connection) -> i64 {
    count(db, "SELECT COUNT(*) AS n FROM subagents WHERE remote_machine_id IS NULL AND state = 'running'", [])
}

pub fn count_local_children_born_since(db: &Connection, parent_session_key: &str, since: &str) -> i64 {
    count(db, "SELECT COUNT(*) AS n FROM subagents WHERE parent_session_key = ? AND remote_machine_id IS NULL AND created_at >= ?", [parent_session_key, since])
}

pub fn count_running_remote_children(db: &Connection, machine_id: &str) -> i64 {
    count(db, "SELECT COUNT(*) AS n FROM subagents WHERE remote_machine_id = ? AND state = 'running'", [machine_id])
}

/// The prompt of a turn not opened yet: under the machine ceiling a child waits
/// minutes for its place, and a restart meanwhile has to send it again.
pub fn set_queued_prompt(db: &Connection, id: &str, prompt: Option<&str>) {
    run(db, "UPDATE subagents SET queued_prompt = ? WHERE id = ?", params![prompt, id]);
}

pub fn queued_prompt_of(db: &Connection, id: &str) -> Option<String> {
    db.query_row("SELECT queued_prompt FROM subagents WHERE id = ?", [id], |r| r.get(0)).ok().flatten()
}

pub fn get_subagent_by_session_key(db: &Connection, session_key: &str) -> Option<SubagentRow> {
    one(db, &format!("SELECT {COLUMNS} FROM subagents WHERE session_key = ?"), [session_key], from_raw)
}

pub fn get_subagent(db: &Connection, id: &str) -> Option<SubagentRow> {
    one(db, &format!("SELECT {COLUMNS} FROM subagents WHERE id = ?"), [id], from_raw)
}

fn child_of_session(db: &Connection, key: &str) -> Option<SubagentRow> {
    get_subagent(db, key).or_else(|| get_subagent_by_session_key(db, key))
}

/// How many spawns sit above this session.
pub fn subagent_depth(db: &Connection, session_key: &str) -> u32 {
    let mut depth = 0;
    let mut seen = std::collections::HashSet::new();
    let mut key = session_key.to_string();
    while !key.is_empty() && seen.insert(key.clone()) {
        let Some(row) = child_of_session(db, &key) else { break };
        if is_adopted_subagent(db, &row.id) {
            break;
        }
        depth += 1;
        key = row.parent_session_key;
    }
    depth
}

/// The session at the top of the spawn chain.
pub fn root_session_key_of(db: &Connection, session_key: &str) -> String {
    let mut key = session_key.to_string();
    let mut seen = std::collections::HashSet::new();
    while seen.insert(key.clone()) {
        match child_of_session(db, &key) {
            Some(row) if !row.parent_session_key.is_empty() && !is_adopted_subagent(db, &row.id) => key = row.parent_session_key,
            _ => break,
        }
    }
    key
}

pub fn set_subagent_state(db: &Connection, wait: &dyn SubagentWaitEvents, id: &str, state: &str, at: &str) {
    run(db, "UPDATE subagents SET state = ?, ended_at = CASE WHEN ? = 'running' THEN NULL ELSE ? END WHERE id = ?", [state, state, at, id]);
    announce_child_change(db, wait, id);
}

pub fn set_subagent_session_id(db: &Connection, id: &str, claude_session_id: &str) {
    run(db, "UPDATE subagents SET claude_session_id = ? WHERE id = ?", [claude_session_id, id]);
}

pub fn mark_turn_reported(db: &Connection, id: &str, turn: i64, at: &str) {
    run(db, "UPDATE subagents SET turns_reported = MAX(turns_reported, ?), reported_at = ? WHERE id = ?", params![turn, at, id]);
}

/// `false`: this turn was already reported.
pub fn claim_turn_report(db: &Connection, id: &str, turn_id: &str, status: &str, at: &str) -> bool {
    run(db, "INSERT OR IGNORE INTO subagent_reported_turns (subagent_id, turn_id, status, reported_at) VALUES (?, ?, ?, ?)", [id, turn_id, status, at]) > 0
}

pub fn record_turn_started(db: &Connection, id: &str, turn_id: &str, at: &str) {
    run(db, "INSERT OR IGNORE INTO subagent_started_turns (subagent_id, turn_id, started_at) VALUES (?, ?, ?)", [id, turn_id, at]);
}

pub fn last_unreported_turn(db: &Connection, id: &str) -> Option<String> {
    let last: String = one(db, "SELECT turn_id FROM subagent_started_turns WHERE subagent_id = ? ORDER BY started_at DESC, rowid DESC LIMIT 1", [id], |r| r.get(0))?;
    (!turn_was_reported(db, id, &last)).then_some(last)
}

pub fn turn_was_reported(db: &Connection, id: &str, turn_id: &str) -> bool {
    one(db, "SELECT 1 FROM subagent_reported_turns WHERE subagent_id = ? AND turn_id = ?", [id, turn_id], |_| Ok(())).is_some()
}

pub fn last_reported_turn_status(db: &Connection, id: &str) -> Option<String> {
    one(db, "SELECT status FROM subagent_reported_turns WHERE subagent_id = ? ORDER BY reported_at DESC, rowid DESC LIMIT 1", [id], |r| r.get(0))
}

pub fn subagent_branches_of(db: &Connection, parent_session_key: &str) -> Vec<String> {
    let read = || -> rusqlite::Result<Vec<String>> {
        let mut statement = db.prepare("SELECT branch FROM subagents WHERE parent_session_key = ? AND branch IS NOT NULL AND branch <> ''")?;
        let rows = statement.query_map([parent_session_key], |r| r.get(0))?.collect();
        rows
    };
    read().unwrap_or_default()
}

pub fn running_subagents(db: &Connection, parent_session_key: Option<&str>) -> Vec<SubagentRow> {
    match parent_session_key.filter(|p| !p.is_empty()) {
        Some(parent) => rows(db, "WHERE state = 'running' AND parent_session_key = ? ORDER BY created_at", [parent]),
        None => rows(db, "WHERE state = 'running' ORDER BY created_at", []),
    }
}

pub fn ended_native_children(db: &Connection) -> Vec<SubagentRow> {
    rows(db, "WHERE runtime = 'topics' AND state != 'running' AND session_key IS NOT NULL", [])
}

/// The topic ids a saved layout shows as a chat tab: a live pane of the app store
/// (`pane-store-v2`), or an open chat of a project window (`topics-project-panes-*`).
/// `None` when the layouts cannot be read, which is not "no tab is open".
pub fn open_chat_tab_topic_ids(db: &Connection) -> Option<HashSet<String>> {
    let read = || -> rusqlite::Result<Vec<Option<String>>> {
        let mut statement = db.prepare("SELECT value FROM ui_state WHERE key = 'pane-store-v2' OR key LIKE ?")?;
        let rows = statement.query_map([format!("{PROJECT_PANES_PREFIX}%")], |r| r.get(0))?.collect();
        rows
    };
    let mut ids = HashSet::new();
    for value in read().ok()?.into_iter().flatten() {
        let Ok(layout) = serde_json::from_str::<Value>(&value) else { continue };
        let chats = layout["openChatTopicIds"].as_array().into_iter().flatten().filter_map(Value::as_str);
        let panes = layout["panes"].as_object().into_iter().flatten().filter_map(|(_, pane)| pane["topicId"].as_str());
        ids.extend(chats.chain(panes).map(String::from));
    }
    Some(ids)
}

pub fn ended_subagents(db: &Connection, parent_session_key: &str, now: i64) -> Vec<SubagentRow> {
    let since = js::iso_time(now - SUBAGENT_RESUME_WINDOW_MS);
    rows(db, "WHERE parent_session_key = ? AND state != 'running' AND ended_at >= ? ORDER BY ended_at DESC", [parent_session_key, &since])
}

#[derive(Clone, Debug, Serialize, PartialEq)]
pub struct ResumeVerdict {
    pub ok: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub status: Option<u16>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub reason: Option<String>,
}

fn refused(status: u16, reason: String) -> ResumeVerdict {
    ResumeVerdict { ok: false, status: Some(status), reason: Some(reason) }
}

/// Can this ended child still be resumed, and if not, why.
pub fn resume_verdict(state: &str, runtime: &str, claude_session_id: Option<&str>, ended_at: Option<&str>, now: i64) -> ResumeVerdict {
    if state == "running" {
        return refused(409, "the sub-agent is running".into());
    }
    if runtime != "topics" && claude_session_id.is_none_or(str::is_empty) {
        return refused(410, "the sub-agent has no session to resume: its transcript was never found".into());
    }
    if let Some(ended_at) = ended_at.filter(|e| !e.is_empty()) {
        let ended = js_date_parse(ended_at);
        if ended.is_finite() && now as f64 - ended > SUBAGENT_RESUME_WINDOW_MS as f64 {
            return refused(410, format!("the sub-agent ended more than 24 hours ago ({ended_at}); its transcript is still on disk, spawn a new one to continue"));
        }
    }
    ResumeVerdict { ok: true, status: None, reason: None }
}

// ── Results not yet delivered to the parent chat ─────────────────────────

/// Is this pending result the one of `turn` and `status`? `None` for a `null`
/// element, on which Bun throws.
fn is_result(r: &Value, turn: Option<f64>, status: Option<&str>) -> Option<bool> {
    if r.is_null() {
        return None;
    }
    Some(r.get("turn").and_then(Value::as_f64) == turn && r.get("status").and_then(Value::as_str) == status)
}

/// The results other than `turn`/`status`, or `None` where Bun throws.
fn others(all: Vec<Value>, turn: Option<f64>, status: Option<&str>) -> Option<Vec<Value>> {
    let mut rest = Vec::new();
    for r in all {
        if !is_result(&r, turn, status)? {
            rest.push(r);
        }
    }
    Some(rest)
}

fn store_pending(db: &Connection, id: &str, results: Option<Vec<Value>>) {
    let text = results.map(|r| js::stringify(&Value::Array(r)));
    run(db, "UPDATE subagents SET pending_results = ? WHERE id = ?", params![text, id]);
}

pub fn add_pending_result(db: &Connection, wait: &dyn SubagentWaitEvents, id: &str, result: &Value) {
    let turn = result.get("turn").and_then(Value::as_f64);
    let status = result.get("status").and_then(Value::as_str);
    if let Some(mut all) = others(pending_results_of(db, id), turn, status) {
        all.push(result.clone());
        store_pending(db, id, Some(all));
    }
    announce_child_change(db, wait, id);
}

pub fn mark_pending_result_row_written(db: &Connection, id: &str, turn: i64, status: &str) {
    let mut all = pending_results_of(db, id);
    let mut found = false;
    for r in &mut all {
        match is_result(r, Some(turn as f64), Some(status)) {
            None => return,
            Some(true) => {
                if let Some(object) = r.as_object_mut() {
                    object.insert("rowWritten".into(), Value::Bool(true));
                }
                found = true;
            }
            Some(false) => {}
        }
    }
    if found {
        store_pending(db, id, Some(all));
    }
}

pub fn clear_pending_result(db: &Connection, wait: &dyn SubagentWaitEvents, id: &str, turn: i64, status: &str) {
    if let Some(rest) = others(pending_results_of(db, id), Some(turn as f64), Some(status)) {
        store_pending(db, id, Some(rest).filter(|r| !r.is_empty()));
    }
    announce_child_change(db, wait, id);
}

pub fn pending_results_of(db: &Connection, id: &str) -> Vec<Value> {
    let text: Option<String> =
        one(db, "SELECT pending_results FROM subagents WHERE id = ?", [id], |r| r.get::<_, Option<String>>(0)).flatten();
    match text.filter(|t| !t.is_empty()).map(|t| serde_json::from_str::<Value>(&t)) {
        Some(Ok(Value::Array(items))) => items,
        _ => Vec::new(),
    }
}

/// A result of one of this parent's children is still on its way to the chat.
pub fn parent_has_pending_results(db: &Connection, parent_session_key: &str) -> bool {
    one(
        db,
        "SELECT 1 FROM subagents WHERE parent_session_key = ? AND pending_results IS NOT NULL AND state NOT IN ('stopped', 'lost') LIMIT 1",
        [parent_session_key],
        |_| Ok(()),
    )
    .is_some()
}

#[derive(Clone, Debug, Serialize, PartialEq)]
pub struct PendingOfChild {
    pub row: SubagentRow,
    pub results: Vec<Value>,
}

pub fn all_pending_results(db: &Connection) -> Vec<PendingOfChild> {
    rows(db, "WHERE pending_results IS NOT NULL", [])
        .into_iter()
        .map(|row| {
            let results = pending_results_of(db, &row.id);
            PendingOfChild { row, results }
        })
        .filter(|x| !x.results.is_empty())
        .collect()
}

// ── Chats moved under a parent by hand ───────────────────────────────────

pub fn is_adopted_subagent(db: &Connection, id: &str) -> bool {
    has_mark(db, "SELECT adopted_at AS v FROM subagents WHERE id = ?", id)
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AdoptedChat {
    pub id: String,
    pub session_key: String,
    pub parent_session_key: String,
    pub name: String,
    pub cwd: String,
    pub adopted_by: String,
}

/// Put a chat that has no row under `parent_session_key`.
pub fn adopt_chat(db: &Connection, wait: &dyn SubagentWaitEvents, chat: &AdoptedChat, at: &str) -> bool {
    let insert = || -> rusqlite::Result<usize> {
        let prior: i64 = db.query_row("SELECT COUNT(*) AS n FROM subagent_reported_turns WHERE subagent_id = ?", [&chat.id], |r| r.get(0))?;
        db.execute(
            "INSERT INTO subagents (id, parent_session_key, name, cwd, state, turns_reported, created_at, ended_at, runtime, session_key, engaged_at, adopted_at, adopted_by)
       VALUES (?, ?, ?, ?, 'retired', ?, ?, ?, 'topics', ?, ?, ?, ?)",
            params![chat.id, chat.parent_session_key, chat.name, chat.cwd, prior, at, at, chat.session_key, at, at, chat.adopted_by],
        )
    };
    let done = insert().is_ok();
    if done {
        wait.note_subagent_wait_changed(Some(&chat.parent_session_key));
    }
    done
}

/// Move a child row under another parent: its pending results follow it.
pub fn reparent_subagent(db: &Connection, wait: &dyn SubagentWaitEvents, id: &str, parent_session_key: &str) {
    let before = get_subagent(db, id).map(|r| r.parent_session_key);
    run(db, "UPDATE subagents SET parent_session_key = ? WHERE id = ?", [parent_session_key, id]);
    wait.note_subagent_wait_changed(before.as_deref());
    wait.note_subagent_wait_changed(Some(parent_session_key));
}

/// The chat stands alone again: its row goes.
pub fn release_subagent_row(db: &Connection, wait: &dyn SubagentWaitEvents, id: &str) {
    let before = get_subagent(db, id).map(|r| r.parent_session_key);
    run(db, "DELETE FROM subagents WHERE id = ?", [id]);
    wait.note_subagent_wait_changed(before.as_deref());
}
