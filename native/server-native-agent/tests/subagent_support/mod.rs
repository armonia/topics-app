//! Fakes for the sub-agent ports, shared by the tests and the parity driver: the
//! store over a SQLite file (the statements of `subagent-store.ts`, writing
//! here only because a test has no Bun to own the tables) and a scripted host.

#![allow(dead_code)]

use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex, MutexGuard, OnceLock};

use serde_json::{json, Value};
use tokio::sync::oneshot;
use topics_server_agents_around::agents::subagent_births::ChildRoom;
use topics_server_core::rusqlite::{self, params_from_iter, Connection, OptionalExtension, Row};
use topics_server_core::{js, Db};
use topics_server_native_agent::api::{StopCause, TurnEnd, TurnEndInfo};
use topics_server_native_agent::ports::*;
use topics_server_native_agent::subagent::types::*;
use topics_server_native_agent::subagent::*;

pub fn lock<T>(m: &Mutex<T>) -> MutexGuard<'_, T> {
    m.lock().unwrap_or_else(|p| p.into_inner())
}

/// The tables the fakes and the spend queries read, for a test without Bun.
pub const SCHEMA: &str = "
CREATE TABLE subagents (id TEXT PRIMARY KEY, parent_session_key TEXT NOT NULL, name TEXT NOT NULL, model TEXT, agent_type TEXT, effort TEXT,
  prompt_snippet TEXT, cwd TEXT NOT NULL, branch TEXT, claude_session_id TEXT, state TEXT NOT NULL DEFAULT 'running', turns_reported INTEGER NOT NULL DEFAULT 0,
  reported_at TEXT, created_at TEXT NOT NULL, ended_at TEXT, runtime TEXT, session_key TEXT, tools TEXT, remote_machine_id TEXT, remote_run_id TEXT,
  runtime_reason TEXT, pending_results TEXT, engaged_at TEXT, adopted_at TEXT, adopted_by TEXT, queued_prompt TEXT);
CREATE TABLE subagent_reported_turns (subagent_id TEXT, turn_id TEXT, status TEXT, reported_at TEXT, PRIMARY KEY (subagent_id, turn_id));
CREATE TABLE subagent_started_turns (subagent_id TEXT, turn_id TEXT, started_at TEXT, PRIMARY KEY (subagent_id, turn_id));
CREATE TABLE subagent_cap_raise (parent_session_key TEXT PRIMARY KEY, steps INTEGER NOT NULL, raised_at INTEGER NOT NULL);
CREATE TABLE subagent_remote_spend (subagent_id TEXT NOT NULL, at INTEGER NOT NULL, cents INTEGER NOT NULL DEFAULT 0, tokens INTEGER NOT NULL DEFAULT 0, cache_read_tokens INTEGER NOT NULL DEFAULT 0, run_id TEXT);
CREATE TABLE messages (id TEXT PRIMARY KEY, session_key TEXT, role TEXT, content TEXT, blocks TEXT, timestamp TEXT, cost_cents REAL,
  usage_prompt_tokens INTEGER, usage_completion_tokens INTEGER, cache_read_tokens INTEGER, cache_creation_tokens INTEGER);
CREATE TABLE topics (id TEXT PRIMARY KEY, session_key TEXT);
CREATE TABLE ui_state (key TEXT PRIMARY KEY, value TEXT);
CREATE TABLE app_settings (id INTEGER PRIMARY KEY, subagent_cap_unit TEXT, subagent_child_cap REAL, subagent_chain_cap REAL, subagent_parent_cap REAL);
INSERT INTO app_settings (id) VALUES (1);
CREATE TABLE usage_records (timestamp INTEGER, session_key TEXT, topic_id TEXT, model TEXT, input_tokens INTEGER, output_tokens INTEGER, total_tokens INTEGER,
  cost_usd REAL, purpose TEXT, provider TEXT, cache_read_tokens INTEGER, cache_creation_tokens INTEGER, cache_creation_1h_tokens INTEGER, measured INTEGER, project_path TEXT);
";

const COLUMNS: &str = "id, parent_session_key, name, model, agent_type, effort, prompt_snippet, cwd, branch, claude_session_id, state, turns_reported, reported_at, created_at, ended_at, runtime, session_key, tools, remote_machine_id, remote_run_id";

fn row_of(r: &Row<'_>) -> rusqlite::Result<SubagentRow> {
    let tools: Option<String> = r.get(17)?;
    let runtime: Option<String> = r.get(15)?;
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
        runtime: if runtime.as_deref() == Some("topics") { "topics".into() } else { "claude-code".into() },
        session_key: r.get(16)?,
        tools: tools.and_then(|t| serde_json::from_str(&t).ok()),
        remote_machine_id: r.get(18)?,
        remote_run_id: r.get(19)?,
    })
}

pub struct SqlStore {
    pub db: Mutex<Connection>,
}

impl SqlStore {
    pub fn open(path: &Path) -> Self {
        let db = Connection::open(path).expect("test database");
        db.busy_timeout(std::time::Duration::from_secs(5)).expect("busy timeout");
        Self { db: Mutex::new(db) }
    }

    pub fn exec(&self, sql: &str, params: &[&dyn rusqlite::ToSql]) -> usize {
        lock(&self.db).execute(sql, params).unwrap_or(0)
    }

    fn rows(&self, filter: &str, params: &[String]) -> Vec<SubagentRow> {
        let db = lock(&self.db);
        let Ok(mut statement) = db.prepare(&format!("SELECT {COLUMNS} FROM subagents {filter}")) else { return Vec::new() };
        statement.query_map(params_from_iter(params.iter()), row_of).and_then(Iterator::collect).unwrap_or_default()
    }

    fn text(&self, sql: &str, params: &[&str]) -> Option<String> {
        lock(&self.db).query_row(sql, params_from_iter(params.iter()), |r| r.get::<_, Option<String>>(0)).optional().ok().flatten().flatten()
    }

    fn pending(&self, id: &str) -> Vec<SubAgentResult> {
        self.text("SELECT pending_results FROM subagents WHERE id = ?", &[id]).and_then(|t| serde_json::from_str(&t).ok()).unwrap_or_default()
    }

    fn put_pending(&self, id: &str, all: &[SubAgentResult]) {
        let text = (!all.is_empty()).then(|| js::stringify(&serde_json::to_value(all).unwrap_or_default()));
        self.exec("UPDATE subagents SET pending_results = ? WHERE id = ?", &[&text, &id]);
    }

    pub fn now_iso() -> String {
        js::iso_time(js::now_ms())
    }
}

impl SubagentStore for SqlStore {
    fn get(&self, id: &str) -> Option<SubagentRow> {
        self.rows("WHERE id = ?", &[id.into()]).pop()
    }
    fn by_session_key(&self, session_key: &str) -> Option<SubagentRow> {
        self.rows("WHERE session_key = ?", &[session_key.into()]).into_iter().next()
    }
    fn running(&self, parent: Option<&str>) -> Vec<SubagentRow> {
        match parent.filter(|p| !p.is_empty()) {
            Some(p) => self.rows("WHERE state = 'running' AND parent_session_key = ? ORDER BY created_at", &[p.into()]),
            None => self.rows("WHERE state = 'running' ORDER BY created_at", &[]),
        }
    }
    fn ended_native(&self) -> Vec<SubagentRow> {
        self.rows("WHERE runtime = 'topics' AND state != 'running' AND session_key IS NOT NULL", &[])
    }
    fn open_chat_tabs(&self) -> Option<HashSet<String>> {
        topics_server_shared::server::subagent_store::open_chat_tab_topic_ids(&lock(&self.db))
    }
    fn insert(&self, r: &NewSubagent) {
        let tools = r.tools.as_ref().map(|t| serde_json::to_string(t).unwrap_or_default());
        self.exec(
            "INSERT OR REPLACE INTO subagents (id, parent_session_key, name, model, agent_type, effort, prompt_snippet, cwd, branch, claude_session_id, state, turns_reported, created_at, runtime, session_key, tools, runtime_reason)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'running', 0, ?, ?, ?, ?, ?)",
            &[&r.id, &r.parent_session_key, &r.name, &r.model, &r.agent_type, &r.effort, &r.prompt_snippet, &r.cwd, &r.branch, &r.claude_session_id, &r.created_at, &r.runtime, &r.session_key, &tools, &r.runtime_reason],
        );
    }
    fn move_to_engine(&self, id: &str, session_key: &str, tools: Option<&[String]>, model: Option<&str>) {
        let tools = tools.map(|t| serde_json::to_string(t).unwrap_or_default());
        self.exec("UPDATE subagents SET runtime = 'topics', session_key = ?, tools = ?, model = COALESCE(?, model), state = 'running', ended_at = NULL WHERE id = ?", &[&session_key, &tools, &model, &id]);
    }
    fn runtime_reason(&self, id: &str) -> Option<String> {
        self.text("SELECT runtime_reason FROM subagents WHERE id = ?", &[id])
    }
    fn is_engaged(&self, id: &str) -> bool {
        self.text("SELECT engaged_at FROM subagents WHERE id = ?", &[id]).is_some_and(|v| !v.is_empty())
    }
    fn is_adopted(&self, id: &str) -> bool {
        self.text("SELECT adopted_at FROM subagents WHERE id = ?", &[id]).is_some_and(|v| !v.is_empty())
    }
    fn depth(&self, session_key: &str) -> u32 {
        let (mut depth, mut seen, mut key) = (0, HashSet::new(), session_key.to_string());
        while !key.is_empty() && seen.insert(key.clone()) {
            let Some(row) = self.get(&key).or_else(|| self.by_session_key(&key)) else { break };
            if self.is_adopted(&row.id) {
                break;
            }
            depth += 1;
            key = row.parent_session_key;
        }
        depth
    }
    fn set_state(&self, id: &str, state: &str) {
        self.exec("UPDATE subagents SET state = ?1, ended_at = CASE WHEN ?1 = 'running' THEN NULL ELSE ?2 END WHERE id = ?3", &[&state, &Self::now_iso(), &id]);
    }
    fn mark_turn_reported(&self, id: &str, turn: i64) {
        self.exec("UPDATE subagents SET turns_reported = MAX(turns_reported, ?), reported_at = ? WHERE id = ?", &[&turn, &Self::now_iso(), &id]);
    }
    fn claim_turn_report(&self, id: &str, turn_id: &str, status: &str) -> bool {
        self.exec("INSERT OR IGNORE INTO subagent_reported_turns (subagent_id, turn_id, status, reported_at) VALUES (?, ?, ?, ?)", &[&id, &turn_id, &status, &Self::now_iso()]) > 0
    }
    fn set_queued_prompt(&self, id: &str, prompt: Option<&str>) {
        self.exec("UPDATE subagents SET queued_prompt = ? WHERE id = ?", &[&prompt, &id]);
    }
    fn queued_prompt(&self, id: &str) -> Option<String> {
        self.text("SELECT queued_prompt FROM subagents WHERE id = ?", &[&id])
    }
    fn record_turn_started(&self, id: &str, turn_id: &str) {
        self.exec("INSERT OR IGNORE INTO subagent_started_turns (subagent_id, turn_id, started_at) VALUES (?, ?, ?)", &[&id, &turn_id, &Self::now_iso()]);
    }
    fn last_unreported_turn(&self, id: &str) -> Option<String> {
        let last = self.text("SELECT turn_id FROM subagent_started_turns WHERE subagent_id = ? ORDER BY started_at DESC, rowid DESC LIMIT 1", &[id])?;
        (!self.turn_was_reported(id, &last)).then_some(last)
    }
    fn turn_was_reported(&self, id: &str, turn_id: &str) -> bool {
        self.text("SELECT 'y' FROM subagent_reported_turns WHERE subagent_id = ? AND turn_id = ?", &[id, turn_id]).is_some()
    }
    fn last_reported_status(&self, id: &str) -> Option<String> {
        self.text("SELECT status FROM subagent_reported_turns WHERE subagent_id = ? ORDER BY reported_at DESC, rowid DESC LIMIT 1", &[id])
    }
    fn turn_started_at(&self, id: &str, turn_id: &str) -> Option<Option<String>> {
        lock(&self.db)
            .query_row("SELECT started_at FROM subagent_started_turns WHERE subagent_id = ? AND turn_id = ?", [id, turn_id], |r| r.get(0))
            .optional()
            .ok()
    }
    fn add_pending_result(&self, id: &str, result: &SubAgentResult) {
        let mut all = self.pending(id);
        all.retain(|r| !(r.turn == result.turn && r.outcome.status == result.outcome.status));
        all.push(result.clone());
        self.put_pending(id, &all);
    }
    fn mark_pending_row_written(&self, id: &str, turn: i64, status: &str) {
        let mut all = self.pending(id);
        let mut found = false;
        for r in all.iter_mut().filter(|r| r.turn == turn && r.outcome.status == status) {
            r.row_written = true;
            found = true;
        }
        if found {
            self.put_pending(id, &all);
        }
    }
    fn clear_pending_result(&self, id: &str, turn: i64, status: &str) {
        let mut all = self.pending(id);
        all.retain(|r| !(r.turn == turn && r.outcome.status == status));
        self.put_pending(id, &all);
    }
    fn parent_has_pending_results(&self, parent: &str) -> bool {
        self.text("SELECT 'y' FROM subagents WHERE parent_session_key = ? AND pending_results IS NOT NULL AND state NOT IN ('stopped', 'lost') LIMIT 1", &[parent]).is_some()
    }
    fn all_pending_results(&self) -> Vec<(SubagentRow, Vec<SubAgentResult>)> {
        self.rows("WHERE pending_results IS NOT NULL", &[]).into_iter().map(|row| (self.pending(&row.id), row)).filter(|(r, _)| !r.is_empty()).map(|(r, row)| (row, r)).collect()
    }
}

/// How the fake chat route answers the next turns.
#[derive(Debug, Clone, Default)]
pub struct Route {
    /// `turn`, `noturn`, `refuse`, `throw`, `null`, `line`.
    pub mode: String,
    pub status: u16,
    pub error: Option<String>,
    pub cents: f64,
}

/// The turn a session's stream is waiting on.
pub type Stream = (String, Option<oneshot::Sender<Result<(), String>>>);

#[derive(Default)]
pub struct World {
    pub route: Route,
    /// The next send waits its place on the machine: the route's answer comes from here.
    pub line: Option<oneshot::Receiver<Result<Option<RouteResponse>, String>>>,
    pub engine_down: bool,
    pub topics: HashMap<String, Topic>,
    pub messages: HashMap<String, Vec<StoredMessage>>,
    pub busy: HashSet<String>,
    pub background: HashSet<String>,
    pub waits: HashSet<String>,
    pub resumable: bool,
    pub streams: HashMap<String, Stream>,
    pub notices: Vec<Value>,
    pub archived: Vec<String>,
    /// Errors the next calls of `archive` / `topic_by_session_key` give.
    pub archive_busy: u32,
    pub topic_busy: u32,
    pub logs: Vec<String>,
    pub chat_calls: u32,
    /// Who each posted message was declared to be from.
    pub senders: Vec<Option<Value>>,
    pub aborts: Vec<String>,
    pub cli_stopped: Vec<String>,
    pub orphans_stopped: Vec<String>,
    pub usage: Vec<UsageRow>,
    pub quota: Option<Vec<(Option<f64>, f64)>>,
    pub points_per_usd: Option<f64>,
    pub live: Vec<ChildRef>,
    pub park_ok: bool,
    pub refuse_memory: Option<String>,
    pub transcripts: PathBuf,
    pub dormant: Vec<(String, Option<String>)>,
    pub deleted_rows: Vec<String>,
    pub handler: bool,
    /// An archived chat whose checkout is gone: whoever brings it back waits on this.
    pub restore_waits: Option<std::sync::mpsc::Receiver<()>>,
    pub restoring: bool,
}

pub struct Fake {
    pub world: Mutex<World>,
    pub store: Arc<SqlStore>,
    pub subagents: OnceLock<NativeSubagents>,
}

impl Fake {
    fn subagents(&self) -> Option<&NativeSubagents> {
        self.subagents.get()
    }

    /// The engine's end of the session's turn: recorded, then the stream closes.
    pub fn finish(&self, session_key: &str, end: TurnEnd, cause: Option<StopCause>, detail: Option<String>) {
        let Some((turn_id, stream)) = lock(&self.world).streams.get_mut(session_key).map(|(id, s)| (id.clone(), s.take())) else { return };
        if let Some(subagents) = self.subagents() {
            subagents.on_turn_end(session_key, &TurnEndInfo { end, cause, detail, turn_id: Some(turn_id) });
        }
        if let Some(stream) = stream {
            let _ = stream.send(Ok(()));
        }
    }

    /// What the engine leaves for a turn: the user row and one assistant row.
    pub fn engine_turn(&self, session_key: &str, turn_id: &str, text: &str, cents: f64) {
        let now = SqlStore::now_iso();
        let user = StoredMessage { id: turn_id.into(), role: "user".into(), content: text.into(), timestamp: now.clone(), ..Default::default() };
        let row = StoredMessage {
            id: format!("{turn_id}-a"),
            role: "assistant".into(),
            content: "done".into(),
            timestamp: now.clone(),
            usage_prompt_tokens: Some(1000.0),
            usage_completion_tokens: Some(100.0),
            cache_read_tokens: Some(800.0),
            cost_cents: Some(cents),
            ..Default::default()
        };
        self.store.exec(
            "INSERT INTO messages (id, session_key, role, content, timestamp, cost_cents, usage_prompt_tokens, usage_completion_tokens) VALUES (?, ?, 'assistant', 'done', ?, ?, 1000, 100)",
            &[&row.id, &session_key, &now, &cents],
        );
        lock(&self.world).messages.entry(session_key.into()).or_default().extend([user, row]);
    }
}

impl Fake {
    fn bring_back(&self) {
        let waits = {
            let mut world = lock(&self.world);
            world.restoring |= world.restore_waits.is_some();
            world.restore_waits.take()
        };
        if let Some(waits) = waits {
            let _ = waits.recv();
        }
    }
}

impl NativeHost for Fake {
    fn send_turn(&self, session_key: &str, text: &str, key: &str, sender: Option<&Value>) -> PortFuture<Result<Option<RouteResponse>, String>> {
        let route = {
            let mut world = lock(&self.world);
            world.chat_calls += 1;
            world.senders.push(sender.cloned());
            world.route.clone()
        };
        let line = lock(&self.world).line.take();
        if let Some(line) = line {
            // As the server's host does it: said before the wait, answered after.
            lock(&self.world).streams.insert(session_key.into(), (key.into(), None));
            if let Some(subagents) = self.subagents() {
                subagents.note_task_in_line(session_key);
            }
            return Box::pin(async move { line.await.unwrap_or(Ok(None)) });
        }
        let answer = |status, error: Option<String>, stream| Ok(Some(RouteResponse { status, error, stream }));
        let result = match route.mode.as_str() {
            "null" => Ok(None),
            "throw" => Err(route.error.unwrap_or_else(|| "boom".into())),
            "refuse" => answer(route.status, route.error, None),
            "noturn" => answer(200, None, None),
            // No free seat: the task is noted in line and the route does not answer yet.
            "line" => {
                if let Some(subagents) = self.subagents() {
                    subagents.note_task_in_line(session_key);
                }
                return Box::pin(std::future::pending());
            }
            _ => {
                let (send, recv) = oneshot::channel();
                lock(&self.world).streams.insert(session_key.into(), (key.into(), Some(send)));
                // The route opens the turn before it answers: the callback comes back in.
                if let Some(subagents) = self.subagents() {
                    let _ = subagents.on_turn_start(session_key, key, false, Some(key));
                }
                self.engine_turn(session_key, key, text, route.cents);
                let stream: PortFuture<Result<(), String>> = Box::pin(async move { recv.await.unwrap_or(Ok(())) });
                answer(200, None, Some(stream))
            }
        };
        Box::pin(std::future::ready(result))
    }
    fn abort_turn(&self, session_key: &str) -> PortFuture<Result<(), String>> {
        lock(&self.world).aborts.push(session_key.into());
        self.finish(session_key, TurnEnd::Cancelled, Some(StopCause::User), None);
        Box::pin(std::future::ready(Ok(())))
    }
    fn is_busy(&self, session_key: &str) -> bool {
        lock(&self.world).busy.contains(session_key)
    }
    fn topic_by_session_key(&self, session_key: &str) -> Result<Option<Topic>, HostError> {
        let mut world = lock(&self.world);
        if world.topic_busy > 0 {
            world.topic_busy -= 1;
            return Err(HostError { busy: true, message: "database is locked".into() });
        }
        Ok(world.topics.get(session_key).cloned())
    }
    /// As the server's host answers it, over the test's database.
    fn child_policy(&self, parent: &Topic, child_project: Option<&str>) -> Option<(Option<&'static str>, &'static str)> {
        use topics_server_chat::checks::permission_policy;
        let text = |key: &str| parent.get(key).and_then(Value::as_str);
        let db = lock(&self.store.db);
        permission_policy::has_policy_columns(&db).then(|| {
            let pin = permission_policy::child_policy_pin(&db, text("permissionPolicy"), text("projectPath"), child_project);
            let policy = pin.unwrap_or_else(|| permission_policy::effective_policy_for_topic(&db, None, child_project));
            (pin, permission_policy::legacy_autonomy_for_policy(policy))
        })
    }

    fn save_topic(&self, topic: &Topic, _created: bool) -> Result<(), HostError> {
        let key = topic.get("sessionKey").and_then(Value::as_str).unwrap_or_default().to_string();
        lock(&self.world).topics.insert(key, topic.clone());
        Ok(())
    }
    fn load_messages(&self, session_key: &str) -> Vec<StoredMessage> {
        lock(&self.world).messages.get(session_key).cloned().unwrap_or_default()
    }
    fn engine_ready(&self) -> bool {
        !lock(&self.world).engine_down
    }
    fn archive(&self, topic: &Topic) -> Option<Result<(), HostError>> {
        let mut world = lock(&self.world);
        if world.archive_busy > 0 {
            world.archive_busy -= 1;
            return Some(Err(HostError { busy: true, message: "database is locked".into() }));
        }
        let key = topic.get("sessionKey").and_then(Value::as_str).unwrap_or_default().to_string();
        world.archived.push(key.clone());
        let mut saved = topic.clone();
        saved.insert("archived".into(), json!(true));
        world.topics.insert(key, saved);
        Some(Ok(()))
    }
    fn background_work(&self, session_key: &str) -> bool {
        lock(&self.world).background.contains(session_key)
    }
    fn open_waits(&self, session_key: &str) -> bool {
        lock(&self.world).waits.contains(session_key)
    }
    /// As the server's reopen: a folder nobody brought back yet is waited for here.
    fn reopen(&self, _topic: &Topic) -> Option<Result<(), HostError>> {
        self.bring_back();
        None
    }
    fn restore_folder(&self, _topic: &Topic) -> Result<(), HostError> {
        self.bring_back();
        Ok(())
    }
    fn stop_orphan_servers(&self, session_key: &str) {
        lock(&self.world).orphans_stopped.push(session_key.into());
    }
    fn cut_turn_resumable(&self, _session_key: &str) -> PortFuture<bool> {
        Box::pin(std::future::ready(lock(&self.world).resumable))
    }
    fn log(&self, message: &str) {
        lock(&self.world).logs.push(message.into());
    }
    fn stop_cli_child(&self, id: &str) {
        lock(&self.world).cli_stopped.push(id.into());
    }
    fn migrated_prompt(&self, row: &SubagentRow, input: &str) -> PortFuture<Result<String, String>> {
        Box::pin(std::future::ready(Ok(format!("migrated {}: {input}", row.name))))
    }
    fn profile_instructions(&self, _path: &str) -> Option<String> {
        None
    }
    fn engine_tools(&self, tools: Option<&[String]>) -> Option<Vec<String>> {
        tools.map(<[String]>::to_vec)
    }
}

impl RuntimeHost for Fake {
    fn default_model(&self, _: Option<&str>) -> Option<String> {
        None
    }
    fn live_children(&self) -> Vec<ChildRef> {
        lock(&self.world).live.clone()
    }
    fn read_lines(&self, child: &ChildRef) -> PortFuture<Option<Vec<String>>> {
        let path = child.claude_session_id.as_ref().map(|s| lock(&self.world).transcripts.join(format!("{s}.jsonl")));
        let lines = path.and_then(|p| std::fs::read_to_string(p).ok()).map(|t| t.split('\n').map(str::to_string).collect());
        Box::pin(std::future::ready(lines))
    }
    fn branch_of(&self, _cwd: &str) -> Option<String> {
        None
    }
    fn park(&self, child: &ChildRef, _idle_ms: i64, before_kill: &dyn Fn()) -> bool {
        if !lock(&self.world).park_ok {
            return false;
        }
        before_kill();
        lock(&self.world).live.retain(|c| c.id != child.id);
        true
    }
    fn broadcast(&self) {}
    fn has_result_handler(&self) -> bool {
        lock(&self.world).handler
    }
    fn deliver_result(&self, info: ExitInfo) -> Result<(), String> {
        lock(&self.world).notices.push(serde_json::to_value(&info).map_err(|e| e.to_string())?);
        Ok(())
    }
    fn machine_room(&self) -> Option<ChildRoom> {
        None
    }
    fn admit_local_child(&self, _parent: &str, live_here: usize, _room: Option<&ChildRoom>) -> Option<String> {
        lock(&self.world).refuse_memory.as_ref().map(|r| format!("{r} ({live_here})"))
    }
    fn dormant_child_rows(&self) -> Vec<(String, Option<String>)> {
        lock(&self.world).dormant.clone()
    }
    fn delete_terminal_row(&self, id: &str) {
        lock(&self.world).deleted_rows.push(id.into());
    }
}

impl SpendHost for Fake {
    fn file_usage_row(&self, r: &UsageRow) -> Result<(), HostError> {
        self.store.exec(
            "INSERT INTO usage_records (timestamp, session_key, topic_id, model, input_tokens, output_tokens, total_tokens, cost_usd, purpose, provider, cache_read_tokens, cache_creation_tokens, cache_creation_1h_tokens, measured, project_path)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
            &[&r.timestamp, &r.session_key, &r.topic_id, &r.model, &r.input_tokens, &r.output_tokens, &r.total_tokens, &r.cost_usd, &r.purpose, &r.provider, &r.cache_read_tokens, &r.cache_creation_tokens, &r.cache_creation_1h_tokens, &r.measured, &r.project_path],
        );
        lock(&self.world).usage.push(r.clone());
        Ok(())
    }
    fn quota_reading(&self) -> Option<Vec<(Option<f64>, f64)>> {
        lock(&self.world).quota.clone()
    }
    fn points_per_usd(&self) -> Option<f64> {
        lock(&self.world).points_per_usd
    }
}

/// A transcript reduced to what the orchestration needs: a `user` line opens a
/// turn, an `assistant` line with `stop_reason: end_turn` completes it.
pub struct FakeTranscripts {
    pub dir: Mutex<PathBuf>,
}

fn turns(lines: &[String]) -> Vec<Option<String>> {
    let mut turns: Vec<Option<String>> = Vec::new();
    for v in lines.iter().filter_map(|l| serde_json::from_str::<Value>(l).ok()) {
        match v["type"].as_str() {
            Some("user") => turns.push(None),
            Some("assistant") if v.pointer("/message/stop_reason") == Some(&json!("end_turn")) => {
                if let Some(last) = turns.last_mut() {
                    *last = v.pointer("/message/content/0/text").and_then(Value::as_str).map(str::to_string);
                }
            }
            _ => {}
        }
    }
    turns
}

fn completed(text: &str) -> Outcome {
    Outcome { status: "completed".into(), partial: false, text: text.into(), reason: None }
}

/// The first assistant record that names a model.
fn model_of(lines: &[String]) -> Option<String> {
    lines.iter().filter_map(|l| serde_json::from_str::<Value>(l).ok()).find_map(|v| v.pointer("/message/model").and_then(Value::as_str).map(str::to_string))
}

struct Tally {
    path: String,
    read: u64,
    lines: Vec<String>,
}

impl ChildTally for Tally {
    fn offset(&self) -> u64 {
        self.read
    }
    fn read_appended(&mut self) {
        let Ok(text) = std::fs::read_to_string(&self.path) else { return };
        self.read = text.len() as u64;
        self.lines = text.split('\n').map(str::to_string).collect();
    }
    fn prompts(&self) -> i64 {
        turns(&self.lines).len() as i64
    }
    fn model(&self) -> Option<String> {
        model_of(&self.lines)
    }
    fn awaits_background(&self) -> bool {
        false
    }
    fn forget_turns(&mut self, _up_to: i64) {}
    fn pending_turns(&self, reported: i64, seeded_at: Option<f64>, now: i64, undelivered: bool) -> Vec<(i64, Outcome)> {
        let all = turns(&self.lines);
        if all.is_empty() {
            if undelivered || seeded_at.is_none_or(|at| (now as f64) - at < 60_000.0) {
                return Vec::new();
            }
            return vec![(1, Outcome { status: "undelivered".into(), partial: false, text: String::new(), reason: Some(Reason::code("no-prompt")) })];
        }
        all.iter().enumerate().skip(reported.max(0) as usize).filter_map(|(i, t)| Some((i as i64 + 1, completed(t.as_deref()?)))).collect()
    }
    fn turn_duration_ms(&self, _turn: i64) -> Option<i64> {
        None
    }
}

impl ChildTranscripts for FakeTranscripts {
    fn path(&self, _cwd: &str, session: &str) -> String {
        lock(&self.dir).join(format!("{session}.jsonl")).to_string_lossy().into_owned()
    }
    fn open(&self, path: &str) -> Box<dyn ChildTally> {
        Box::new(Tally { path: path.into(), read: 0, lines: Vec::new() })
    }
    fn ending_turn(&self, lines: Option<&[String]>, e: Ending<'_>) -> Option<(i64, Outcome)> {
        let all = lines.map(turns).unwrap_or_default();
        let count = all.len() as i64;
        if (count > 0 && count <= e.turns_reported) || (count == 0 && e.ending == "reloaded") {
            return None;
        }
        let turn = count.max(1);
        // The two cuts the scenarios have, as `cutOutcome` words them.
        let cut = |status: &str, code: &str| Outcome { status: status.into(), partial: false, text: String::new(), reason: Some(Reason::code(code)) };
        let outcome = match all.last() {
            Some(Some(text)) => completed(text),
            _ if lines.is_none() => cut(if e.ending == "lost" { "lost" } else { "stopped" }, "no-transcript"),
            _ => cut("stopped", "tab-closed"),
        };
        Some((turn, outcome))
    }
    fn child_model(&self, lines: &[String]) -> Option<String> {
        model_of(lines)
    }
    fn turn_duration_ms(&self, _lines: &[String], _turn: i64) -> Option<i64> {
        None
    }
    fn parse_line(&self, line: &str) -> Option<TranscriptEvent> {
        let raw: Value = serde_json::from_str(line.trim()).ok()?;
        let tool = raw.pointer("/message/content").and_then(Value::as_array).and_then(|c| c.iter().find(|b| b["type"] == "tool_use")).cloned();
        let kind = raw["type"].as_str().unwrap_or("other").to_string();
        Some(match tool.filter(|_| kind == "assistant") {
            Some(t) => TranscriptEvent { kind: "tool_use".into(), name: t["name"].as_str().map(str::to_string), input: t.get("input").cloned(), raw },
            None => TranscriptEvent { kind, raw, name: None, input: None },
        })
    }
    fn read_end(&self, path: &str, max: u64) -> Option<String> {
        let bytes = std::fs::read(path).ok()?;
        let from = bytes.len().saturating_sub(max as usize);
        Some(String::from_utf8_lossy(&bytes[from..]).into_owned())
    }
}

pub struct Rig {
    pub fake: Arc<Fake>,
    pub subagents: NativeSubagents,
    pub runtime: Runtime,
    pub spend: Spend,
    pub env: Arc<Mutex<HashMap<String, String>>>,
    pub transcripts: Arc<FakeTranscripts>,
}

/// The newest ids, as the access part will answer them.
pub fn newest(family: &str) -> String {
    format!("newest-{family}")
}

pub fn rig(path: &Path, timings: Timings, clock: Arc<dyn Clock>) -> Rig {
    rig_with(path, timings, clock, newest)
}

pub fn rig_with(path: &Path, timings: Timings, clock: Arc<dyn Clock>, newest: fn(&str) -> String) -> Rig {
    let store = Arc::new(SqlStore::open(path));
    let world = World { handler: true, route: Route { mode: "turn".into(), ..Route::default() }, ..World::default() };
    let fake = Arc::new(Fake { world: Mutex::new(world), store: store.clone(), subagents: OnceLock::new() });
    let env: Arc<Mutex<HashMap<String, String>>> = Arc::default();
    let vars = env.clone();
    let env_fn: Env = Arc::new(move |name| lock(&vars).get(name).cloned());
    let db = Db::new(Some(path.to_path_buf()), OWNED_TABLES.iter().map(|t| t.to_string()));
    let spend = Spend::new(db, fake.clone(), env_fn, clock.clone());
    let transcripts = Arc::new(FakeTranscripts { dir: Mutex::new(path.parent().map(Path::to_path_buf).unwrap_or_default()) });
    let runtime = Runtime::new(store, fake.clone(), transcripts.clone(), clock, tokio::runtime::Handle::current());
    let subagents = NativeSubagents::with_models(fake.clone(), runtime.clone(), spend.clone(), timings, newest);
    let _ = fake.subagents.set(subagents.clone());
    Rig { fake, subagents, runtime, spend, env, transcripts }
}
