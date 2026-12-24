//! [`PermissionPorts`] on the bridges of the chat and shared crates. Port
//! methods are synchronous: each one that reaches the database blocks in place.

use std::path::Path;
use std::sync::Arc;
use std::time::Duration;

use serde_json::{json, Map, Value};
use tokio::task::block_in_place;
use topics_server_chat::api::{PermissionBridge, TurnBodyFlushers};
use topics_server_chat::resume::permission_bridge::{WaitFailure, DEFAULT_BUFFER_TTL_MS, PERMISSION_TTL_MS};
use topics_server_chat::resume::permission_paint::{self, PaintRow};
use topics_server_chat::resume::question_outlives_asker::{self as outlives, AskRow as StoredRow};
use topics_server_chat::resume::shared_permission_decision as decisions;
use topics_server_chat::checks::session_free_mode;
use topics_server_chat::ports::{ActingPerson, FreeModeHost};
use topics_server_chat::turn::message_author;
use topics_server_chat_api::ports::{CardComment, ChatRows, Judged, PermissionPaint, PermissionPorts, PermissionSession, RequestInfo, Reviewed, RoutedAsk, WaitError};
use topics_server_chat_around::ask_answer_routing::{self, AskRow};
use topics_server_chat_around::ports::{ColumnCodec, RowCodec};
use topics_server_chat_around::tool_grants;
use topics_server_core::js::{iso_time, now_ms};
use topics_server_core::rusqlite::{types::Value as Sql, Connection, OptionalExtension};
use topics_server_core::Ctx;
use topics_server_fleet::api::commands::confine_command_cwd;
use topics_server_db::activity_log::{log_activity, Entry, Level};
use topics_server_db::SystemEnv;
use topics_server_native_agent::host::facts;
use topics_server_native_agent::permission::{policy, reviewer, session};
use topics_server_providers::api::{ChatMessage, ChatRole, CompletionOptions};
use topics_server_providers::registry::Registry as Providers;
use topics_server_prompt::service::PromptService;
use topics_server_shared::server::ask_user_bridge::{AskIdentity, AskUserBridge, AskUserBridgeOptions, ASK_LEG_MS};
use topics_server_shared::server::{autonomy_mode, outbound_gate, subagent_tool_policy};
use topics_server_system_around::integrations::backlog_triage::cheap_model;
use topics_server_tasks::AddCommentArgs;

use super::super::topics::host::{Codec, Host};
use crate::wire::chat_around::person::Person;
use crate::wire::tasks::Board;
use crate::App;

/// How many rows of the active thread an answer looks at.
const RECENT_ROWS: u32 = 20;

pub(super) struct Ports {
    pub host: Host,
    app: Arc<App>,
    /// Kept: a late answer reaches the ports from a timer's thread too.
    pub runtime: tokio::runtime::Handle,
}

/// One reviewer call may take this long.
const REVIEW_TIMEOUT_MS: u64 = 20_000;

fn review_request(app: &App, judged: &Judged) -> reviewer::ReviewRequest {
    reviewer::ReviewRequest {
        tool_name: judged.tool_name.clone(),
        input: judged.input.clone(),
        cwd: judged.cwd.clone(),
        production_root: production_root(app),
        new_shell_in: judged.new_shell_in_agent_folder.map(|own| if own { reviewer::NewShell::AgentFolder } else { reviewer::NewShell::Elsewhere }),
        ..Default::default()
    }
}

/// `PRODUCTION_CHECKOUT_ROOT`, asked of git once.
fn production_root(app: &App) -> Option<String> {
    static ROOT: std::sync::OnceLock<Option<String>> = std::sync::OnceLock::new();
    ROOT.get_or_init(|| facts::production_root(&app.root)).clone()
}

/// One call on the cheap tier, the default model behind it. `Err`: no model answered.
async fn ask_model(app: &App, prompt: String) -> Result<String, String> {
    let provider = app.services.find::<Providers>().and_then(|r| r.try_get(None)).filter(|p| p.connected()).ok_or("no model connected")?;
    reviewer::ask_with_fallback(cheap_model(provider.name()), |model| {
        let provider = provider.clone();
        let options = CompletionOptions {
            model,
            timeout_ms: Some(REVIEW_TIMEOUT_MS),
            isolated: Some(true),
            purpose: Some("permission-reviewer".into()),
            ..Default::default()
        };
        let messages = vec![ChatMessage { role: ChatRole::User, content: prompt.clone() }];
        async move {
            let answer = provider.complete(messages, options).await.map_err(|e| e.to_string())?;
            reviewer::answer_or_error(answer.content, answer.error)
        }
    })
    .await
}

fn project_path_of(db: &Connection, session_key: &str) -> Option<String> {
    db.query_row("SELECT project_path FROM topics WHERE session_key = ? LIMIT 1", [session_key], |r| r.get::<_, Option<String>>(0)).optional().ok().flatten().flatten()
}

struct Columns;

impl RowCodec for Columns {
    fn decompress(&self, blob: &[u8]) -> Result<String, String> {
        ColumnCodec::decode(&Codec, &Sql::Blob(blob.to_vec())).map(Option::unwrap_or_default)
    }

    fn machine_row_kinds(&self) -> Vec<String> {
        Vec::new()
    }
}

fn column(row: &Value, name: &str) -> Option<String> {
    row[name].as_str().map(str::to_string)
}

fn paint_row(row: &Value) -> PaintRow {
    PaintRow { tool_calls: column(row, "tool_calls"), blocks: column(row, "blocks") }
}

fn stored_rows(rows: &[Value]) -> Vec<StoredRow> {
    rows.iter().map(|r| StoredRow { id: column(r, "id").unwrap_or_default(), tool_calls: column(r, "tool_calls"), blocks: column(r, "blocks") }).collect()
}

struct Unnamed;

impl ActingPerson for Unnamed {
    fn acting_person_id(&self, db: &Connection, device_id: Option<&str>) -> Option<String> {
        db.query_row("SELECT person_id FROM devices WHERE id = ?", [device_id?], |r| r.get::<_, Option<String>>(0)).optional().ok()??
    }
}

struct FreeMode<'a>(&'a Ports);

impl FreeModeHost for FreeMode<'_> {
    fn permission_mode_asks(&self, level: &str) -> bool {
        autonomy_mode::permission_mode_asks(Some(autonomy_mode::permission_mode_for_autonomy(Some(level))))
    }
    fn topic_by_session_key(&self, session_key: &str) -> Option<Value> {
        self.0.topic_by_session_key(session_key)
    }
    fn save_topic(&self, topic: &Value) -> Result<(), String> {
        block_in_place(|| self.0.host.save_topic(topic));
        self.0.host.failure().map_or(Ok(()), |(_, why)| Err(why))
    }
    fn broadcast(&self, frame: Value) {
        self.0.host.broadcast(frame);
    }
}

impl Ports {
    pub fn new(app: &Arc<App>, ctx: Ctx) -> Self {
        Self { host: Host::new(app, ctx), app: app.clone(), runtime: tokio::runtime::Handle::current() }
    }

    pub fn app(&self) -> &Arc<App> {
        &self.app
    }

    pub fn person(&self) -> Person {
        Person::new(&self.app, &self.host.ctx)
    }

    pub fn board(&self) -> Option<Arc<Board>> {
        let found = self.app.services.find::<Board>();
        if found.is_none() {
            self.host.not_wired("server-tasks::TaskService");
        }
        found
    }

    pub fn bridge(&self) -> Option<Arc<AskUserBridge>> {
        let found = self.app.services.find::<AskUserBridge>();
        if found.is_none() {
            self.host.not_wired("server-shared::AskUserBridge");
        }
        found
    }

    fn permissions(&self) -> Option<Arc<PermissionBridge>> {
        let found = self.app.services.find::<PermissionBridge>();
        if found.is_none() {
            self.host.not_wired("server-chat::PermissionBridge");
        }
        found
    }

    fn read<T: Default>(&self, query: impl FnOnce(&Connection) -> T) -> T {
        block_in_place(|| self.host.read(|db| Ok(query(db))).unwrap_or_default())
    }

    fn write<T: Default + Send + 'static>(&self, change: impl FnOnce(&Connection) -> T + Send + 'static) -> T {
        block_in_place(|| self.host.write(move |db| Ok(change(db))).unwrap_or_default())
    }
}

impl ChatRows for Ports {
    fn is_global_orchestrator_session(&self, session_key: &str) -> bool {
        block_in_place(|| self.host.is_global_orchestrator_session(session_key))
    }

    fn topic_by_session_key(&self, session_key: &str) -> Option<Value> {
        block_in_place(|| self.host.topic_by_session_key(session_key))
    }

    fn recent_active_rows(&self, session_key: &str, limit: Option<u32>) -> Result<Vec<Value>, String> {
        let skeleton = block_in_place(|| self.host.thread(|t| t.load_thread_skeleton(session_key, false))).ok_or("the thread cannot be read")?;
        let ids: Vec<String> = skeleton.iter().filter_map(|m| m.get("id").and_then(Value::as_str).map(str::to_string)).collect();
        let limit = limit.unwrap_or(RECENT_ROWS) as usize;
        let rows = block_in_place(|| self.host.read(|db| ask_answer_routing::recent_active_rows(db, &Columns, &ids, limit))).ok_or("the rows cannot be read")?;
        Ok(rows.into_iter().map(|r| json!({ "id": r.id, "tool_calls": r.tool_calls, "blocks": r.blocks })).collect())
    }

    fn row_carrying_tool(&self, rows: &[Value], tool_call_id: &str) -> Option<String> {
        let rows: Vec<AskRow> = rows.iter().map(|r| AskRow { id: column(r, "id"), tool_calls: column(r, "tool_calls"), blocks: column(r, "blocks") }).collect();
        ask_answer_routing::row_carrying_tool(&rows, tool_call_id).map(str::to_string)
    }

    fn update_tool_call_fields(&self, session_key: &str, tool_call_id: &str, patch: Value, row_id: &str) {
        let Value::Object(patch) = patch else { return };
        let (session, tool, row) = (session_key.to_string(), tool_call_id.to_string(), row_id.to_string());
        block_in_place(|| {
            self.host.thread_write(move |t| t.update_tool_call_fields(&session, &tool, &patch, Some(&row).filter(|r| !r.is_empty()).map(String::as_str)).map(|_| ()))
        });
    }

    fn broadcast(&self, frame: Value) {
        self.host.broadcast(frame);
    }
}

impl PermissionPorts for Ports {
    fn spawned_child_of(&self, session_key: &str) -> bool {
        self.read(|db| subagent_tool_policy::spawned_child_of(db, session_key).is_some())
    }

    /// No route of this server starts an unattended turn yet (woken turns).
    fn stream_unattended(&self, _session_key: &str) -> bool {
        false
    }

    fn streaming_message_id(&self, session_key: &str) -> Option<String> {
        let prompt = self.app.services.find::<PromptService>()?;
        let id = prompt.streams().is_streaming(session_key).map(|s| s.message_id.clone());
        id
    }

    fn session_is_free(&self, autonomy_level: Option<&str>) -> bool {
        session_free_mode::session_is_free(autonomy_level, &FreeMode(self))
    }

    async fn is_verified_person(&self, request: &RequestInfo) -> bool {
        let headers = header_map(request);
        block_in_place(|| self.person().verified(&request.method, &request.target, &headers, &request.body))
    }

    fn person_only_body(&self, what: &str) -> Value {
        Person::only_body(what)
    }

    fn author_label(&self, _request: &RequestInfo) -> Value {
        let device = self.host.ctx.caller.device.clone();
        Value::String(self.read(|db| message_author::author_label(db, &Unnamed, device.as_deref())))
    }

    fn now_ms(&self) -> i64 {
        now_ms()
    }

    fn ask_leg_ms(&self) -> u64 {
        ASK_LEG_MS as u64
    }

    fn begin_ask(&self, session_key: &str, now: i64, first_question: Option<&str>) {
        if let Some(bridge) = self.bridge() {
            bridge.begin_ask(session_key, Some(now), first_question);
        }
    }

    fn end_ask(&self, session_key: &str) {
        if let Some(bridge) = self.bridge() {
            bridge.end_ask(session_key);
        }
    }

    fn forget_buffered_answer(&self, session_key: &str, question_texts: Value) {
        if let Some(bridge) = self.bridge() {
            bridge.forget_buffered_answer(session_key, &AskIdentity { tool_call_id: None, questions: strings(&question_texts) });
        }
    }

    fn question_texts(&self, call: &Value) -> Value {
        json!(outlives::question_texts(Some(call)))
    }

    fn answer_recorded_on_row(&self, rows: &[Value], questions: &Value) -> Option<Value> {
        outlives::answer_recorded_on_row(&stored_rows(rows), questions).map(Value::Object)
    }

    async fn wait_for_answer(&self, session_key: &str, timeout_ms: Option<f64>, question_texts: Value) -> Result<Value, WaitError> {
        let Some(bridge) = self.bridge() else { return Err(WaitError { timeout: false, message: "not wired: server-shared::AskUserBridge".into() }) };
        let (tx, mut rx) = tokio::sync::oneshot::channel();
        let leg = timeout_ms.map(|t| t as i64).unwrap_or(ASK_LEG_MS);
        let options = AskUserBridgeOptions { timeout_ms: Some(leg), questions: strings(&question_texts), ..Default::default() };
        bridge.wait_for_answer(session_key, options, move |answered| {
            let _ = tx.send(answered);
        });
        // The bridge owns no timer: whoever waits runs what is due.
        let settled = tokio::select! {
            settled = &mut rx => settled,
            () = tokio::time::sleep(Duration::from_millis(leg.max(0) as u64 + 5)) => {
                bridge.run_due();
                rx.await
            }
        };
        match settled {
            Ok(Ok(answers)) => Ok(answers),
            Ok(Err(error)) => Err(WaitError { timeout: error.code == "timeout", message: error.message }),
            Err(_) => Err(WaitError { timeout: false, message: "ask_user_question: cancelled".into() }),
        }
    }

    fn outbound_hold_of_session(&self, session_key: &str) -> bool {
        outbound_gate::outbound_hold_of_session(session_key, now_ms() as f64)
    }

    /// A question of a card's session is routed to its thread by the board, which no crate has:
    /// the panel in the chat stays, as in Bun when the thread refuses it.
    fn route_ask_to_task_thread(&self, session_key: &str, _questions: &Value, _comment: &CardComment<'_>) -> Result<Option<RoutedAsk>, String> {
        let card = self.read(|db| db.query_row("SELECT 1 FROM tasks t JOIN topics p ON p.id = t.topic_id WHERE p.session_key = ?", [session_key], |_| Ok(())).is_ok());
        if card {
            self.host.skipped("server-shared::routeAskToTaskThread");
        }
        Ok(None)
    }

    /// Never reached: no question is routed to a card here.
    fn clear_routed_ask(&self, _ask_id: &str) {}

    fn close_routed_ask(&self, _ask_id: &str, _comment: &CardComment<'_>) {}

    fn is_path_allowed(&self, _path: &str) -> bool {
        false
    }

    fn add_task_comment(&self, comment: Value) -> Result<Option<Value>, String> {
        let board = self.board().ok_or("not wired: server-tasks::TaskService")?;
        let args: AddCommentArgs = serde_json::from_value(comment).map_err(|e| e.to_string())?;
        let written = block_in_place(|| board.write(move |svc| svc.add_comment(&args))).map_err(|e| e.message)?;
        serde_json::to_value(written).map(Some).map_err(|e| e.to_string())
    }

    fn get_task(&self, task_id: &str, project_id: &str) -> Result<Option<Value>, String> {
        let board = self.board().ok_or("not wired: server-tasks::TaskService")?;
        let found = block_in_place(|| board.read(|svc| svc.get(task_id, Some(project_id).filter(|p| !p.is_empty())))).map_err(|e| e.message)?;
        found.map(|d| serde_json::to_value(d.task).map_err(|e| e.to_string())).transpose()
    }

    fn take_buffered_decision(&self, session_key: &str, tool_use_id: &str) -> Option<String> {
        self.permissions()?.take_buffered(session_key, tool_use_id, now_ms())
    }

    fn permission_session(&self, session_key: &str) -> PermissionSession {
        let found = self.read(|db| session::session_policy(db, session_key));
        let workspace = block_in_place(|| facts::topic_workspace(&self.app.ctx.db, session_key));
        PermissionSession {
            reviewing: found.reviewing(),
            policy_free: found.policy.map(|p| p == policy::PermissionPolicy::Yolo),
            agent_cwd: workspace.or_else(|| found.project_path.clone()),
            project_path: found.project_path,
        }
    }

    fn confine_command_cwd(&self, root: &str, asked: Option<&Value>) -> Option<String> {
        block_in_place(|| confine_command_cwd(Path::new(root), asked)).map(|p| p.to_string_lossy().into_owned())
    }

    fn fixed_refusal(&self, judged: &Judged, free: bool, reviewed: bool) -> Option<String> {
        block_in_place(|| reviewer::fixed_refusal(&review_request(&self.app, judged), free, reviewed))
    }

    fn grant_allows_in_project(&self, tool_name: &str, project_path: Option<&str>) -> bool {
        self.read(|db| {
            let project = policy::project_for_path(db, project_path).map(|p| p.id);
            tool_grants::decide_grant_for_tool_in_project(db, tool_name, project.as_deref()) == "allow"
        })
    }

    fn add_project_tool_grant(&self, session_key: &str, pattern: &str) {
        let (session, pattern) = (session_key.to_string(), pattern.to_string());
        self.write(move |db| {
            let project = policy::project_for_path(db, project_path_of(db, &session).as_deref());
            project.is_some_and(|p| tool_grants::add_project_tool_grant(db, &p.id, &pattern, Some(&session), now_ms()))
        });
    }

    fn dispatched(&self, session_key: &str) -> bool {
        self.read(|db| {
            db.query_row(
                "SELECT 1 FROM topics p WHERE p.session_key = ?1 AND (EXISTS (SELECT 1 FROM tasks k WHERE k.assigned_topic_id = p.id) \
                 OR EXISTS (SELECT 1 FROM task_attempts a JOIN tasks k ON k.id = a.task_id WHERE a.topic_id = p.id)) LIMIT 1",
                [session_key],
                |_| Ok(()),
            )
            .is_ok()
        })
    }

    async fn review(&self, judged: &Judged, on_card: bool, project_path: Option<&str>) -> Reviewed {
        let mut request = review_request(&self.app, judged);
        request.on_card = on_card;
        request.project_rules = Some(self.read(|db| policy::permission_rules_for_path(db, project_path)));
        let answered = reviewer::review_permission(&request, |prompt| ask_model(&self.app, prompt)).await;
        match answered.verdict {
            reviewer::Verdict::Allow => Reviewed::Allow,
            reviewer::Verdict::Deny => Reviewed::Deny(answered.reason),
            reviewer::Verdict::Flag => Reviewed::Flag(answered.reason),
        }
    }

    fn remember_reviewed_command(&self, session_key: &str, command: &str, cwd: &str) {
        session::remember_reviewed_command(session_key, command, cwd);
    }

    fn begin_permission(&self, session_key: &str, tool_use_id: &str, label: &str) -> bool {
        self.permissions().is_some_and(|b| b.begin(session_key, tool_use_id, PERMISSION_TTL_MS, now_ms(), Some(label)))
    }

    fn cancel_permission(&self, session_key: &str, tool_use_id: &str, reason: &str) {
        if let Some(bridge) = self.permissions() {
            bridge.cancel(session_key, tool_use_id, reason);
        }
    }

    fn permission_age_ms(&self, session_key: &str, tool_use_id: &str) -> Option<i64> {
        self.permissions()?.age_ms(session_key, tool_use_id, now_ms())
    }

    fn alias_permission(&self, session_key: &str, tool_use_id: &str, alias: &str) {
        if let Some(bridge) = self.permissions() {
            bridge.alias(session_key, tool_use_id, alias);
        }
    }

    fn resolve_pending_permission(&self, session_key: &str, tool_call_id: &str) -> Option<String> {
        self.permissions()?.resolve(session_key, tool_call_id)
    }

    fn deliver_decision(&self, session_key: &str, open_id: &str, cli_decision: &str) {
        if let Some(bridge) = self.permissions() {
            bridge.deliver(session_key, open_id, cli_decision, now_ms(), DEFAULT_BUFFER_TTL_MS);
        }
    }

    fn allow_pending_permissions(&self, session_key: &str) -> Vec<Value> {
        let Some(bridge) = self.permissions() else { return Vec::new() };
        bridge.allow_pending(session_key, now_ms()).into_iter().map(|(tool, rows)| json!({ "toolUseId": tool, "rowIds": rows })).collect()
    }

    async fn wait_for_decision(&self, session_key: &str, tool_use_id: &str, timeout_ms: Option<f64>) -> Result<String, WaitError> {
        let gone = || WaitError { timeout: false, message: "not wired: server-chat::PermissionBridge".into() };
        let leg = self.permissions().ok_or_else(gone)?.begin_wait(session_key, tool_use_id, now_ms());
        let wait = timeout_ms.map(|t| Duration::from_millis(t.max(0.0) as u64)).unwrap_or(topics_server_chat::resume::permission_bridge::DEFAULT_LEG);
        match tokio::task::spawn_blocking(move || leg.wait(wait)).await {
            Ok(Ok(decision)) => Ok(decision),
            Ok(Err(error)) => Err(WaitError { timeout: error.code == WaitFailure::Timeout, message: error.message }),
            Err(error) => Err(WaitError { timeout: false, message: error.to_string() }),
        }
    }

    fn flush_turn_body(&self, session_key: &str) {
        if let Some(flushers) = self.app.services.find::<TurnBodyFlushers>() {
            block_in_place(|| flushers.flush(session_key));
        }
    }

    /// The rows of [`ChatRows::recent_active_rows`] are already text.
    fn decode_col(&self, value: &Value) -> Value {
        value.clone()
    }

    fn decide_permission_paint(&self, row: Option<&Value>, tool_use_id: &str, tool_name: &str) -> PermissionPaint {
        let decided = permission_paint::decide_permission_paint(row.map(paint_row).as_ref(), tool_use_id, tool_name);
        PermissionPaint { target_id: decided.target_id, alias_to: decided.alias_to, already_painted: decided.already_painted }
    }

    fn tool_name_on_row(&self, row: &Value, tool_call_id: &str) -> Option<String> {
        permission_paint::tool_name_on_row(Some(&paint_row(row)), tool_call_id)
    }

    fn is_permission_decision(&self, value: &Value) -> bool {
        decisions::is_permission_decision(value)
    }

    fn cli_decision_for(&self, decision: &str) -> String {
        decisions::cli_decision_for(decision).to_string()
    }

    fn decision_frees_session(&self, decision: &str) -> bool {
        decisions::decision_frees_session(decision)
    }

    fn switch_session_to_free(&self, session_key: &str) -> Option<Value> {
        match session_free_mode::switch_session_to_free(&FreeMode(self), session_key, &iso_time(now_ms())) {
            Ok(change) => change.map(|c| {
                let mut out = Map::new();
                if let Some(previous) = c.previous {
                    out.insert("previous".into(), previous.into());
                }
                out.insert("topic".into(), c.topic);
                Value::Object(out)
            }),
            Err(error) => {
                self.host.fail(error);
                None
            }
        }
    }

    fn log_activity(&self, entry: Value) {
        let text = |name: &str| entry[name].as_str().map(str::to_string);
        let row = Entry {
            category: text("category").unwrap_or_default(),
            level: entry["level"].as_str().and_then(|l| [Level::Debug, Level::Info, Level::Warn, Level::Error].into_iter().find(|x| x.as_str() == l)),
            title: text("title").unwrap_or_default(),
            detail: text("detail"),
            entity_type: text("entityType"),
            entity_id: text("entityId"),
            actor: text("actor"),
            session_key: text("sessionKey"),
            metadata: None,
        };
        self.write(move |db| log_activity(db, &SystemEnv, &row));
    }

    fn add_tool_grant(&self, pattern: &str, session_key: Option<&str>) -> bool {
        let (pattern, session) = (pattern.to_string(), session_key.map(str::to_string));
        self.write(move |db| tool_grants::add_tool_grant(db, &pattern, session.as_deref(), now_ms()))
    }

    fn list_tool_grants(&self) -> Value {
        Value::Array(self.read(tool_grants::list_tool_grants))
    }

    fn remove_tool_grant(&self, pattern: &str) -> Value {
        let pattern = pattern.to_string();
        Value::Bool(self.write(move |db| tool_grants::remove_tool_grant(db, &pattern)))
    }
}

pub(super) fn header_map(request: &RequestInfo) -> axum::http::HeaderMap {
    let pairs = request.headers.iter().filter_map(|(n, v)| Some((axum::http::HeaderName::try_from(n.as_str()).ok()?, axum::http::HeaderValue::from_str(v).ok()?)));
    pairs.collect()
}

pub(super) fn strings(value: &Value) -> Option<Vec<String>> {
    Some(value.as_array()?.iter().filter_map(Value::as_str).map(str::to_string).collect())
}

#[cfg(test)]
mod tests {
    use topics_server_chat_api::approvals::permission::permission;

    use super::*;

    struct Scratch(std::path::PathBuf);

    impl Drop for Scratch {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.0);
        }
    }

    fn built(at: &Scratch) -> Arc<App> {
        let data = at.0.join("data");
        let options = topics_server_db::OpenOptions { data_dir: data.clone(), migrations: topics_server_db::MigrationSource::Embedded, retired: false, fenced: false };
        drop(topics_server_db::Database::open(&options, &SystemEnv).unwrap());
        let bun = topics_server_core::Bun::new(1, "test");
        let ctx = Ctx {
            db: topics_server_core::Db::new(Some(topics_server_db::database_file_path(&data, false)), [topics_server_core::SOLE_WRITER.to_string()]),
            home: at.0.join("home"),
            data_dir: data,
            caller: topics_server_core::Caller::unknown(),
            events: topics_server_core::Events::new(bun.clone()),
            bun,
        };
        App::build(ctx, at.0.clone(), 1)
    }

    /// The route over the real ports and schema, with no model connected.
    #[tokio::test(flavor = "multi_thread")]
    async fn a_reviewing_chat_is_judged_on_the_real_tables() {
        let at = Scratch(std::env::temp_dir().join(format!("topics-permission-{}", std::process::id())));
        std::fs::create_dir_all(&at.0).unwrap();
        let app = built(&at);
        app.ctx
            .db
            .write(|db| {
                db.execute_batch(
                    "INSERT INTO projects (id, name, slug, path, created_at, updated_at) VALUES ('p', 'p', 'p', '/work/repo', 'x', 'x');
                     INSERT INTO topics (id, name, slug, session_key, project_path, created_at, updated_at) VALUES ('t', 'n', 'n', 'topic:t', '/work/repo', 'x', 'x');
                     INSERT INTO tasks (id, project_id, text, status, assigned_topic_id, created_at, updated_at) VALUES ('c', 'p', 'x', 'in_progress', 't', 'x', 'x');",
                )
            })
            .await
            .unwrap();
        let ports = Ports::new(&app, app.ctx.clone());
        let ask = |tool: &str, id: &str, command: &str| json!({ "toolName": tool, "toolUseId": id, "input": { "command": command } });
        assert!(ports.permission_session("topic:t").reviewing);
        assert!(ports.dispatched("topic:t"));
        let read = permission(&ports, "topic:t", &ask("Read", "r", "")).await;
        assert_eq!(read.body["decision"], "allow");
        let kill = permission(&ports, "topic:t", &ask("Bash", "k", "pkill node -f")).await;
        assert!(kill.body["reason"].as_str().unwrap().contains("refused by a fixed rule"));
        let flagged = permission(&ports, "topic:t", &ask("WebFetch", "w", "")).await;
        assert!(flagged.body["reason"].as_str().unwrap().contains("nobody can approve it here: the reviewer could not decide"));
        ports.add_project_tool_grant("topic:t", "WebFetch");
        assert_eq!(permission(&ports, "topic:t", &ask("WebFetch", "w2", "")).await.body["decision"], "allow");
        assert!(!ports.grant_allows_in_project("WebFetch", Some("/elsewhere")));
    }
}
