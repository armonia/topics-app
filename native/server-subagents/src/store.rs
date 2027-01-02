//! The `subagents` table for the runtime: `server-shared`'s store behind the
//! one writer of the server.

use std::collections::HashSet;
use std::sync::Arc;

use serde_json::Value;
use tokio::runtime::Handle;
use topics_server_core::{js, rusqlite, Db};
use topics_server_native_agent::ports::SubagentStore;
use topics_server_native_agent::subagent::types::{NewSubagent, SubAgentResult, SubagentRow};
use topics_server_shared::ports::SubagentWaitEvents;
use topics_server_shared::server::subagent_store as rows;

use crate::{write, Server};

pub(crate) struct Store {
    pub(crate) db: Db,
    pub(crate) handle: Handle,
    pub(crate) server: Arc<dyn Server>,
}

/// The change notice of the store, collected inside a write and sent after it.
#[derive(Default)]
struct Noted(std::sync::Mutex<Vec<String>>);

impl SubagentWaitEvents for Noted {
    fn note_subagent_wait_changed(&self, parent_session_key: Option<&str>) {
        if let Some(parent) = parent_session_key.filter(|p| !p.is_empty()) {
            crate::lock(&self.0).push(parent.to_string());
        }
    }
}

fn now_iso() -> String {
    js::iso_time(js::now_ms())
}

/// The two row types spell the same fields.
pub fn native_row(r: rows::SubagentRow) -> SubagentRow {
    SubagentRow {
        id: r.id,
        parent_session_key: r.parent_session_key,
        name: r.name,
        model: r.model,
        agent_type: r.agent_type,
        effort: r.effort,
        prompt_snippet: r.prompt_snippet,
        cwd: r.cwd,
        branch: r.branch,
        claude_session_id: r.claude_session_id,
        state: r.state,
        turns_reported: r.turns_reported,
        reported_at: r.reported_at,
        created_at: r.created_at,
        ended_at: r.ended_at,
        runtime: r.runtime,
        session_key: r.session_key,
        tools: r.tools,
        remote_machine_id: r.remote_machine_id,
        remote_run_id: r.remote_run_id,
    }
}

impl Store {
    fn read<T>(&self, query: impl FnOnce(&rusqlite::Connection) -> T, or: T) -> T {
        self.db.read_blocking(|c| Ok(query(c))).unwrap_or(or)
    }

    fn change<T: Send + 'static>(&self, change: impl FnOnce(&rusqlite::Connection, &Noted) -> T + Send + 'static) -> Option<T> {
        let (answer, parents) = write(&self.db, &self.handle, move |c| {
            let noted = Noted::default();
            let answer = change(c, &noted);
            Ok((answer, noted.0.into_inner().unwrap_or_else(|p| p.into_inner())))
        })?;
        for parent in parents {
            self.server.wait_changed(&parent);
        }
        Some(answer)
    }
}

impl SubagentStore for Store {
    fn get(&self, id: &str) -> Option<SubagentRow> {
        self.read(|c| rows::get_subagent(c, id), None).map(native_row)
    }

    fn by_session_key(&self, session_key: &str) -> Option<SubagentRow> {
        self.read(|c| rows::get_subagent_by_session_key(c, session_key), None).map(native_row)
    }

    fn running(&self, parent_session_key: Option<&str>) -> Vec<SubagentRow> {
        self.read(|c| rows::running_subagents(c, parent_session_key), Vec::new()).into_iter().map(native_row).collect()
    }

    fn ended_native(&self) -> Vec<SubagentRow> {
        self.read(rows::ended_native_children, Vec::new()).into_iter().map(native_row).collect()
    }

    fn open_chat_tabs(&self) -> Option<HashSet<String>> {
        self.read(rows::open_chat_tab_topic_ids, None)
    }

    fn insert(&self, row: &NewSubagent) {
        let at = now_iso();
        let row = rows::NewSubagent {
            id: row.id.clone(),
            parent_session_key: row.parent_session_key.clone(),
            name: row.name.clone(),
            model: row.model.clone(),
            agent_type: row.agent_type.clone(),
            effort: row.effort.clone(),
            prompt_snippet: row.prompt_snippet.clone(),
            cwd: row.cwd.clone(),
            branch: row.branch.clone(),
            claude_session_id: row.claude_session_id.clone(),
            created_at: row.created_at.clone(),
            runtime: Some(row.runtime.clone()).filter(|r| !r.is_empty()),
            session_key: row.session_key.clone(),
            tools: row.tools.clone(),
            runtime_reason: Some(row.runtime_reason.clone()).filter(|r| !r.is_empty()),
        };
        self.change(move |c, wait| {
            rows::insert_subagent(c, wait, &row, &at);
            crate::estimate::write_estimate(c, &row.id, row.runtime.as_deref());
        });
    }

    fn move_to_engine(&self, id: &str, session_key: &str, tools: Option<&[String]>, model: Option<&str>) {
        let (id, key) = (id.to_string(), session_key.to_string());
        let (tools, model) = (tools.map(<[String]>::to_vec), model.map(str::to_string));
        self.change(move |c, _| rows::move_subagent_to_engine(c, &id, &key, tools.as_deref(), model.as_deref()));
    }

    fn runtime_reason(&self, id: &str) -> Option<String> {
        self.read(|c| rows::subagent_runtime_reason(c, id), None)
    }

    fn is_engaged(&self, id: &str) -> bool {
        self.read(|c| rows::is_subagent_engaged(c, id), false)
    }

    fn is_adopted(&self, id: &str) -> bool {
        self.read(|c| rows::is_adopted_subagent(c, id), false)
    }

    fn depth(&self, session_key: &str) -> u32 {
        self.read(|c| rows::subagent_depth(c, session_key), 0)
    }

    fn set_state(&self, id: &str, state: &str) {
        let (id, state, at) = (id.to_string(), state.to_string(), now_iso());
        self.change(move |c, wait| rows::set_subagent_state(c, wait, &id, &state, &at));
    }

    fn mark_turn_reported(&self, id: &str, turn: i64) {
        let (id, at) = (id.to_string(), now_iso());
        self.change(move |c, _| rows::mark_turn_reported(c, &id, turn, &at));
    }

    fn claim_turn_report(&self, id: &str, turn_id: &str, status: &str) -> bool {
        let (id, turn, status, at) = (id.to_string(), turn_id.to_string(), status.to_string(), now_iso());
        self.change(move |c, _| rows::claim_turn_report(c, &id, &turn, &status, &at)).unwrap_or(false)
    }

    fn set_queued_prompt(&self, id: &str, prompt: Option<&str>) {
        let (id, prompt) = (id.to_string(), prompt.map(str::to_string));
        self.change(move |c, _| rows::set_queued_prompt(c, &id, prompt.as_deref()));
    }

    fn queued_prompt(&self, id: &str) -> Option<String> {
        let id = id.to_string();
        self.read(|c| rows::queued_prompt_of(c, &id), None)
    }

    fn record_turn_started(&self, id: &str, turn_id: &str) {
        let (id, turn, at) = (id.to_string(), turn_id.to_string(), now_iso());
        self.change(move |c, _| rows::record_turn_started(c, &id, &turn, &at));
    }

    fn last_unreported_turn(&self, id: &str) -> Option<String> {
        self.read(|c| rows::last_unreported_turn(c, id), None)
    }

    fn turn_was_reported(&self, id: &str, turn_id: &str) -> bool {
        self.read(|c| rows::turn_was_reported(c, id, turn_id), false)
    }

    fn last_reported_status(&self, id: &str) -> Option<String> {
        self.read(|c| rows::last_reported_turn_status(c, id), None)
    }

    fn turn_started_at(&self, id: &str, turn_id: &str) -> Option<Option<String>> {
        use rusqlite::OptionalExtension as _;
        self.db
            .read_blocking(|c| {
                c.query_row("SELECT started_at FROM subagent_started_turns WHERE subagent_id = ? AND turn_id = ?", [id, turn_id], |r| r.get::<_, Option<String>>(0)).optional()
            })
            .ok()
            .map(Option::flatten)
    }

    fn add_pending_result(&self, id: &str, result: &SubAgentResult) {
        let Ok(value) = serde_json::to_value(result) else { return };
        let id = id.to_string();
        self.change(move |c, wait| rows::add_pending_result(c, wait, &id, &value));
    }

    fn mark_pending_row_written(&self, id: &str, turn: i64, status: &str) {
        let (id, status) = (id.to_string(), status.to_string());
        self.change(move |c, _| rows::mark_pending_result_row_written(c, &id, turn, &status));
    }

    fn clear_pending_result(&self, id: &str, turn: i64, status: &str) {
        let (id, status) = (id.to_string(), status.to_string());
        self.change(move |c, wait| rows::clear_pending_result(c, wait, &id, turn, &status));
    }

    fn parent_has_pending_results(&self, parent_session_key: &str) -> bool {
        self.read(|c| rows::parent_has_pending_results(c, parent_session_key), false)
    }

    fn all_pending_results(&self) -> Vec<(SubagentRow, Vec<SubAgentResult>)> {
        self.read(rows::all_pending_results, Vec::new())
            .into_iter()
            .map(|p| {
                let results = p.results.into_iter().filter_map(|r: Value| serde_json::from_value(r).ok()).collect();
                (native_row(p.row), results)
            })
            .collect()
    }
}
