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
use topics_server_chat_api::ports::{CardComment, ChatRows, CommandPermit, PermissionPaint, PermissionPorts, RequestInfo, Reviewed, RoutedAsk, SessionPolicy, WaitError};
use topics_server_fleet::api::commands::confine_command_cwd;
use super::ssh_landing::{spend, Spent};
use topics_server_native_agent::guard::{review, Lift};
use topics_server_native_agent::host::facts;
use topics_server_providers::registry::Registry;
use topics_server_providers::{ChatMessage, ChatRole, CompletionOptions};
use topics_server_chat::checks::permission_policy;
use topics_server_chat::checks::session_policy as chat_policy;
use topics_server_system_around::integrations::backlog_triage;
use topics_server_chat_around::ask_answer_routing::{self, AskRow};
use topics_server_chat_around::ports::{ColumnCodec, RowCodec};
use topics_server_chat_around::tool_grants;
use topics_server_core::js::{iso_time, now_ms};
use topics_server_core::rusqlite::{types::Value as Sql, Connection, OptionalExtension};
use topics_server_core::Ctx;
use topics_server_db::activity_log::{log_activity, Entry, Level};
use topics_server_db::SystemEnv;
use topics_server_prompt::service::PromptService;
use crate::wire::fleet::processes::refusal::REVIEWED_COMMANDS;
use topics_server_shared::server::ask_user_bridge::{AskIdentity, AskUserBridge, AskUserBridgeOptions, ASK_LEG_MS};
use topics_server_shared::server::command_permit::COMMAND_PERMITS;
use topics_server_shared::server::{autonomy_mode, outbound_gate, subagent_tool_policy};
use topics_server_tasks::side::runs::ask_routing::{RoutedAsks, ENDED_LINE};
use topics_server_tasks::AddCommentArgs;

use super::super::topics::host::{Codec, Host};
use crate::wire::chat_around::outbound::{off_runtime, route_on_card};
use crate::wire::chat_around::person::Person;
use crate::wire::tasks::Board;
use crate::App;

/// How many rows of the active thread an answer looks at.
const RECENT_ROWS: u32 = 20;
/// Tenths of a second a permission waits for the row of its call.
const ANNOUNCED_TRIES: u32 = 20;
/// What the model reads when the host of an approved `ssh` is not the one the person read.
const ELSEWHERE: &str = " Il sì c'era, ma dopo il clic la configurazione di ssh è cambiata o non si legge: serve una domanda nuova."; // allow-italian: the refusal the model reads

pub(super) struct Ports {
    pub host: Host,
    app: Arc<App>,
    /// Kept: a late answer reaches the ports from a timer's thread too.
    pub runtime: tokio::runtime::Handle,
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
    fn has_permission_policies(&self) -> bool {
        self.0.read(topics_server_chat::checks::permission_policy::has_policy_columns)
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

    pub(super) fn routed_asks(&self) -> Option<Arc<RoutedAsks>> {
        let found = self.app.services.find::<RoutedAsks>();
        if found.is_none() {
            self.host.not_wired("server-tasks::RoutedAsks");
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

/// The project of the folder a chat is bound to.
fn project_of_session(db: &Connection, session_key: &str) -> Option<String> {
    let path: Option<String> = db.query_row("SELECT project_path FROM topics WHERE session_key = ? LIMIT 1", [session_key], |r| r.get(0)).optional().ok()??;
    permission_policy::project_id_for_path(db, path.as_deref())
}

impl Ports {
    /// The request as the reviewer judges it: where the CLI actually runs (a
    /// card's worktree sits outside the project folder), and the server's checkout.
    fn review_request(&self, session_key: &str, tool_name: &str, input: &Value) -> review::ReviewRequest {
        // `resolveTopicCwd(topic) ?? topic.project_path`.
        let workspace = block_in_place(|| facts::topic_workspace(&self.app.ctx.db, session_key));
        let (cwd, rules, on_card) = self.read(|db| {
            let project = permission_policy::session_row(db, session_key).and_then(|(_, _, project)| project);
            let rules = permission_policy::rules_for_path(db, project.as_deref());
            (workspace.clone().or(project).filter(|p| !p.is_empty()), rules, permission_policy::is_card_session(db, session_key))
        });
        // `run_command` names its own folder, and starts there: the rules read that one.
        let runs = cwd.as_deref().filter(|_| tool_name == review::RUN_COMMAND_TOOL).map(|agent| {
            let folder = confine_command_cwd(Path::new(agent), None);
            (confine_command_cwd(Path::new(agent), input.get("cwd")), folder)
        });
        let (cwd, new_shell_in) = match runs {
            Some((run, folder)) => {
                let shell = if run.is_some() && run == folder { review::NewShellIn::AgentFolder } else { review::NewShellIn::Elsewhere };
                (run.map(|p| p.to_string_lossy().into_owned()).or(cwd), Some(shell))
            }
            None => (cwd, None),
        };
        let production_root = block_in_place(|| facts::production_root(&self.app.root));
        review::ReviewRequest { tool_name: tool_name.to_string(), input: input.clone(), cwd, project_rules: Some(rules), production_root, on_card, new_shell_in }
    }

    /// Whether the chat's own turn is making this very call: its CLI said so on its
    /// stream, which is what the row is written from. A key in a path is no proof,
    /// and a sub-agent of the CLI has its calls on no row of the chat.
    fn announced(&self, session_key: &str, tool_use_id: &str, command: &str) -> bool {
        self.flush_turn_body(session_key);
        let rows = self.recent_active_rows(session_key, None).unwrap_or_default();
        outlives::stored_tool_call(&stored_rows(&rows), tool_use_id)
            .is_some_and(|call| call["name"] == "Bash" && call["args"]["command"] == command && (call["status"] == "running" || call["status"] == "pending"))
    }

    async fn ask_reviewer(&self, prompt: String) -> Result<String, String> {
        ask_reviewer(&self.app, prompt).await
    }
}

/// `makeReviewerAsk`: the cheap model first, then the provider's default.
pub(crate) async fn ask_reviewer(app: &crate::App, prompt: String) -> Result<String, String> {
    let registry = app.services.find::<Registry>().ok_or("no model connected")?;
    let provider = registry.get(None).map_err(|e| e.to_string())?;
    if !provider.connected() {
        return Err("no model connected".into());
    }
    let cheap = backlog_triage::cheap_model(provider.name()).map(str::to_string);
    let mut models = vec![None];
    if cheap.is_some() {
        models.insert(0, cheap);
    }
    let mut failed = String::from("model failed");
    for model in models {
        let message = ChatMessage { role: ChatRole::User, content: prompt.clone() };
        let options = CompletionOptions { model, timeout_ms: Some(20_000), isolated: Some(true), purpose: Some("permission-reviewer".into()), ..Default::default() };
        match provider.complete(vec![message], options).await {
            Ok(answer) if answer.error.is_none() && !answer.content.trim_start().starts_with("Error:") => return Ok(answer.content),
            Ok(answer) => failed = answer.error.unwrap_or(failed),
            Err(error) => failed = error.to_string(),
        }
    }
    Err(failed)
}

impl PermissionPorts for Ports {
    fn spawned_child_of(&self, session_key: &str) -> bool {
        self.read(|db| subagent_tool_policy::spawned_child_of(db, session_key).is_some())
    }

    fn stream_unattended(&self, session_key: &str) -> bool {
        self.app.services.find::<PromptService>().is_some_and(|p| p.streams().is_streaming(session_key).is_some_and(|s| s.unattended))
    }

    fn streaming_message_id(&self, session_key: &str) -> Option<String> {
        let prompt = self.app.services.find::<PromptService>()?;
        let id = prompt.streams().is_streaming(session_key).map(|s| s.message_id.clone());
        id
    }

    fn session_is_free(&self, autonomy_level: Option<&str>) -> bool {
        session_free_mode::session_is_free(autonomy_level, &FreeMode(self))
    }

    fn permission_policy(&self, session_key: &str) -> Option<SessionPolicy> {
        let topic = self.topic_by_session_key(session_key);
        let pinned = topic.as_ref().and_then(|t| column(t, "permissionPolicy"));
        // A database without the policy columns: the stored level decides.
        self.read(|db| {
            (permission_policy::has_policy_columns(db) && permission_policy::session_row(db, session_key).is_some()).then(|| {
                let policy = chat_policy::session_policy(db, session_key, pinned.as_deref(), || false);
                SessionPolicy { reviewing: policy.reviewing, free: policy.free }
            })
        })
    }

    fn fixed_refusal(&self, session_key: &str, tool_name: &str, input: &Value, free: bool, reviewed: bool) -> Option<String> {
        if !review::is_shell_tool(tool_name) {
            return None;
        }
        let request = self.review_request(session_key, tool_name, input);
        block_in_place(|| review::fixed_refusal(&request, review::Chat { free, reviewed }))
    }

    async fn command_permit(&self, session_key: &str, tool_use_id: &str, tool_name: &str, input: &Value) -> CommandPermit {
        let command = input["command"].as_str().filter(|_| tool_name == "Bash" && !self.spawned_child_of(session_key));
        let Some(command) = command else { return CommandPermit::Refused("") };
        let request = self.review_request(session_key, tool_name, input);
        let lift = block_in_place(|| review::lift(&request));
        // The line of the call can come a moment after the request about it.
        for _ in 0..ANNOUNCED_TRIES {
            if lift != Lift::ByPerson || !COMMAND_PERMITS.holds(session_key, command, None, now_ms()) {
                break;
            }
            if self.announced(session_key, tool_use_id, command) {
                match spend(&self.app, session_key, command, None).await {
                    Spent::Yes => return CommandPermit::Taken,
                    Spent::Elsewhere => return CommandPermit::Refused(ELSEWHERE),
                    Spent::No => break,
                }
            }
            tokio::time::sleep(Duration::from_millis(100)).await;
        }
        CommandPermit::Refused(lift.hint())
    }

    async fn review_permission(&self, session_key: &str, tool_name: &str, input: &Value) -> Reviewed {
        let request = self.review_request(session_key, tool_name, input);
        let verdict = review::review_permission(&request, |prompt| self.ask_reviewer(prompt)).await;
        // The start of the command asks no model again: it only needs to know that one judged it.
        if tool_name == review::RUN_COMMAND_TOOL && request.new_shell_in.is_some() && verdict.verdict != review::Verdict::Deny {
            if let (Some(command), Some(cwd)) = (input.get("command").and_then(Value::as_str), request.cwd.as_deref()) {
                REVIEWED_COMMANDS.remember(session_key, command, cwd);
            }
        }
        match verdict.verdict {
            review::Verdict::Allow => Reviewed::Allow,
            review::Verdict::Deny => Reviewed::Deny(verdict.reason),
            review::Verdict::Flag => Reviewed::Flag(verdict.reason),
        }
    }

    fn is_card_session(&self, session_key: &str) -> bool {
        self.read(|db| permission_policy::is_card_session(db, session_key))
    }

    fn add_project_tool_grant(&self, session_key: &str, pattern: &str) -> bool {
        let (session, pattern) = (session_key.to_string(), pattern.to_string());
        self.write(move |db| {
            project_of_session(db, &session).is_some_and(|project| tool_grants::add_project_tool_grant(db, &project, &pattern, Some(&session), now_ms()))
        })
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

    /// The question also goes out in the thread of the session's card. The board
    /// writes it itself, so `comment` is not used.
    fn route_ask_to_task_thread(&self, session_key: &str, questions: &Value, _comment: &CardComment<'_>) -> Result<Option<RoutedAsk>, String> {
        let (Some(board), Some(asks)) = (self.board(), self.routed_asks()) else { return Ok(None) };
        let questions = questions.as_array().cloned().unwrap_or_default();
        let routed = route_on_card(&self.host.ctx, &board, &asks, session_key, questions)?;
        Ok(routed.map(|r| RoutedAsk { created: r.created == Some(true), ask_id: r.ask_id, busy_session: r.busy.map(|b| b.session_key) }))
    }

    fn clear_routed_ask(&self, ask_id: &str) {
        let Some(asks) = self.routed_asks() else { return };
        match self.board() {
            Some(board) => off_runtime(|| asks.answered(&*board, ask_id)),
            None => asks.clear(ask_id),
        }
    }

    fn close_routed_ask(&self, ask_id: &str, _comment: &CardComment<'_>) {
        let (Some(board), Some(asks)) = (self.board(), self.routed_asks()) else { return };
        off_runtime(move || asks.close(&*board, Some(ask_id), ENDED_LINE));
    }

    fn is_path_allowed(&self, path: &str) -> bool {
        self.board().is_some_and(|board| board.allows_media(path))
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

    fn grant_allows(&self, session_key: &str, tool_name: &str) -> bool {
        self.read(|db| {
            let project = project_of_session(db, session_key);
            tool_grants::decide_grant_for_tool_in_project(db, tool_name, project.as_deref()) == "allow"
        })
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
        assert!(ports.permission_policy("topic:t").is_some_and(|p| p.reviewing));
        assert!(ports.is_card_session("topic:t"));
        let read = permission(&ports, "topic:t", &ask("Read", "r", "")).await;
        assert_eq!(read.body["decision"], "allow");
        let kill = permission(&ports, "topic:t", &ask("Bash", "k", "pkill node -f")).await;
        assert!(kill.body["reason"].as_str().unwrap().contains("refused by a fixed rule"));
        let flagged = permission(&ports, "topic:t", &ask("WebFetch", "w", "")).await;
        assert!(flagged.body["reason"].as_str().unwrap().contains("nobody can approve it here: the reviewer could not decide"));
        ports.add_project_tool_grant("topic:t", "WebFetch");
        assert_eq!(permission(&ports, "topic:t", &ask("WebFetch", "w2", "")).await.body["decision"], "allow");
        assert!(!ports.grant_allows("topic:elsewhere", "WebFetch"));
    }
}
