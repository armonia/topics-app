//! `configureNativeSubagents` (`server/boot/routers-first.ts`): the sub-agents
//! that run on this engine, over the public doors of the chat, the chat rows,
//! the shell commands and the usage ledger.
//!
//! Every turn of a chat tells `NativeSubagents` its start, whoever opened it
//! (`record_turn_start` in `chat_api/turn/stream.rs`), and its end comes from
//! `TurnEnded`: a child woken by its own command reports as a driven one does.

use std::sync::{Arc, Weak};
use std::time::Duration;

use axum::body::Body;
use axum::handler::Handler;
use axum::http::{header, Method, Request, StatusCode};
use axum::routing::any_service;
use serde_json::{json, Value};
use tokio::runtime::Handle;
use topics_server_chat::api::{TurnEnded, TurnLedger, TurnSource};
use topics_server_chat::checks::global_orchestrator_session::list_global_orchestrator_topic_ids;
use topics_server_chat::checks::permission_policy;
use topics_server_chat::external::chat_tools;
use topics_server_chat_around::ports::TopicPorts;
use topics_server_chat_around::utils::topics::{save_single_topic, topic_by_session_key};
use topics_server_core::rusqlite::{self, params};
use topics_server_core::Caller;
use topics_server_fleet::api::commands::{CommandWakeState, Commands};
use topics_server_metering::money::project_quota::SharedProjectQuota;
use topics_server_native_agent::api::TurnEndInfo;
use topics_server_native_agent::ports::{HostError, NativeHost, PortFuture, RouteResponse, SpendHost};
use topics_server_native_agent::subagent::types::{StoredMessage, SubagentRow, Topic, UsageRow};
use topics_server_native_agent::subagent::{process_env, NativeSubagents, Spend, Timings, TokioClock};
use topics_server_prompt::service::PromptService;
use topics_server_prompt::thread::LoadOpts;
use topics_server_providers::registry::Registry;
use topics_server_shared::server::agent_profiles::profile_instructions;
use topics_server_shared::server::subagent_store::get_subagent_by_session_key;
use topics_server_shared::server::subagent_tool_policy::engine_tools_of_profile;
use topics_server_subagents::Subagents;
use topics_server_worktrees::api::WorktreeManager;

use crate::wire::chat::resume::Resume;
use crate::wire::chat::route::{drain, next_chunk};
use crate::wire::chat::TurnEnds;
use crate::wire::chat_api::archive_for_system;
use crate::wire::chat_api::turn::{OwnWords, ServerBuilt};
use crate::wire::chat_around::wakes::server_waits;
use crate::App;

/// `ENDED_CHILD_SWEEP_MS`.
const SWEEP: Duration = Duration::from_secs(60 * 60);

struct Topics;

impl TopicPorts for Topics {
    fn global_orchestrator_topic_ids(&self, db: &rusqlite::Connection) -> rusqlite::Result<Vec<String>> {
        Ok(list_global_orchestrator_topic_ids(db))
    }
    fn limited_chat_keys(&self, db: &rusqlite::Connection) -> rusqlite::Result<Vec<String>> {
        Ok(chat_tools::limited_chat_keys(Some(db))?.into_iter().collect())
    }
    fn chat_tools(&self, db: &rusqlite::Connection, session_key: &str) -> rusqlite::Result<Option<Vec<String>>> {
        chat_tools::read_chat_tools(Some(db), session_key)
    }
}

#[derive(Clone)]
struct Host {
    app: Weak<App>,
    handle: Handle,
}

impl Host {
    fn app(&self) -> Option<Arc<App>> {
        self.app.upgrade()
    }

    /// Waits for a future from the sync side of the module, on a worker or off it.
    fn wait<T>(&self, work: impl std::future::Future<Output = T>) -> T {
        topics_server_core::off_the_loop(|| self.handle.block_on(work))
    }

    fn read<T>(&self, query: impl FnOnce(&rusqlite::Connection) -> rusqlite::Result<T>) -> Result<T, HostError> {
        let app = self.app().ok_or_else(closing)?;
        app.ctx.db.read_blocking(query).map_err(|e| host_error(e.to_string()))
    }

    fn write(&self, change: impl FnOnce(&rusqlite::Connection) -> rusqlite::Result<()> + Send + 'static) -> Result<(), HostError> {
        let app = self.app().ok_or_else(closing)?;
        let db = app.ctx.db.clone();
        self.wait(db.write(move |c| change(c))).map_err(|e| host_error(e.to_string()))
    }

    fn topic_id(topic: &Topic) -> Result<&str, HostError> {
        let id = topic.get("id").and_then(Value::as_str).filter(|id| id.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_'));
        id.ok_or_else(|| host_error("a child chat without a usable id".into()))
    }

    /// The door of the topics routes, which takes a chat back.
    fn unarchive(&self, topic: &Topic) -> Result<(), HostError> {
        let app = self.app().ok_or_else(closing)?;
        let id = Self::topic_id(topic)?;
        let body = json!({ "archived": false }).to_string();
        let response = self.wait(call(app, Method::DELETE, &format!("/api/topics/{id}"), body)).map_err(host_error)?;
        match response.status() {
            status if status.is_success() => Ok(()),
            status => Err(host_error(format!("the archive route answered {status}"))),
        }
    }
}

fn closing() -> HostError {
    host_error("the server is closing".into())
}

fn host_error(message: String) -> HostError {
    let busy = message.contains("database is locked");
    HostError { busy, message }
}

/// A request the server makes to itself (`internalRequest`).
async fn call(app: Arc<App>, method: Method, path: &str, body: String) -> Result<axum::http::Response<Body>, String> {
    call_as(app, method, path, body, None).await
}

/// The same with the sender the server declares for a message.
async fn call_as(app: Arc<App>, method: Method, path: &str, body: String, sender: Option<Value>) -> Result<axum::http::Response<Body>, String> {
    let router = app.router().with_state(app.ctx.clone());
    let mut request = Request::builder()
        .method(method)
        .uri(path)
        .header(header::CONTENT_TYPE, "application/json")
        .body(Body::from(body))
        .map_err(|e| e.to_string())?;
    request.extensions_mut().insert(Caller::new(None, std::net::IpAddr::from([127, 0, 0, 1]), false));
    request.extensions_mut().insert(ServerBuilt);
    request.extensions_mut().insert(OwnWords(sender));
    Ok(Handler::call(any_service(router), request, ()).await)
}

type PlaceInLine = std::pin::Pin<Box<dyn std::future::Future<Output = ()> + Send>>;

/// Asked before the spawn answers, so that the answer can say what the child waits for.
fn place_in_line(app: &Arc<App>, session_key: &str) -> Option<PlaceInLine> {
    let ceiling = crate::wire::turn_ceiling::door(app).and_then(|d| d.ceiling().cloned())?;
    if ceiling.try_admit(session_key) {
        return None;
    }
    let place = Box::pin(ceiling.admit(session_key));
    // The parent has paid this line: the turn that brings it the result does not queue again.
    let key = session_key.to_string();
    if let Some(child) = app.ctx.db.read_blocking(move |db| Ok(get_subagent_by_session_key(db, &key))).ok().flatten() {
        ceiling.credit(&child.parent_session_key);
    }
    Some(place)
}

/// The children whose move to a node is being asked, by id.
#[derive(Default)]
pub(crate) struct MovingChildren(std::sync::Mutex<std::collections::HashSet<String>>);

pub(crate) struct Claim<'a>(&'a MovingChildren, String);

impl Drop for Claim<'_> {
    fn drop(&mut self) {
        self.0 .0.lock().unwrap_or_else(|p| p.into_inner()).remove(&self.1);
    }
}

impl MovingChildren {
    pub(crate) fn claim(&self, id: &str) -> Claim<'_> {
        self.0.lock().unwrap_or_else(|p| p.into_inner()).insert(id.to_string());
        Claim(self, id.to_string())
    }

    /// Resolves once nobody is asking a node about this child.
    async fn settled(&self, id: &str) {
        while self.0.lock().unwrap_or_else(|p| p.into_inner()).contains(id) {
            tokio::time::sleep(std::time::Duration::from_millis(50)).await;
        }
    }
}

/// `sendInLine` (`native-subagent-line.ts`): a child's task waits its place
/// under the machine ceiling, and a chat somebody wrote in meanwhile is waited
/// out instead of failing the task.
async fn send_in_line(app: &Arc<App>, session_key: &str, body: String, retry_busy: bool, place: Option<PlaceInLine>, sender: Option<Value>) -> Result<axum::http::Response<Body>, String> {
    let child = || {
        let key = session_key.to_string();
        app.ctx.db.read_blocking(move |db| Ok(get_subagent_by_session_key(db, &key))).ok().flatten()
    };
    let waited = place.is_some();
    if let Some(place) = place {
        place.await;
        // The task may be leaving for a paired node: that is settled before a turn opens.
        if let (Some(moving), Some(row)) = (app.services.find::<MovingChildren>(), child()) {
            moving.settled(&row.id).await;
        }
        if child().is_some_and(|c| c.remote_machine_id.is_some()) {
            return Err("moved to a paired node while waiting for a place".into());
        }
        if child().is_some_and(|c| c.state != "running") {
            return Err("stopped while waiting for a place on the machine".into());
        }
    }
    loop {
        let response = call_as(app.clone(), Method::POST, "/api/chat", body.clone(), sender.clone()).await?;
        if response.status() != StatusCode::CONFLICT || !(waited || retry_busy) {
            return Ok(response);
        }
        let (parts, said) = response.into_parts();
        let bytes = axum::body::to_bytes(said, 64 * 1024).await.map_err(|e| e.to_string())?;
        if serde_json::from_slice::<Value>(&bytes).ok().is_none_or(|v| v["code"] != "stream_in_flight") {
            return Ok(axum::http::Response::from_parts(parts, Body::from(bytes)));
        }
        let busy = || {
            let ledger = app.services.find::<std::sync::Mutex<TurnLedger>>();
            ledger.is_some_and(|l| l.lock().unwrap_or_else(|p| p.into_inner()).is_open(session_key, &[]))
        };
        // Read as busy too: its end is seen at the poll's pace. Read as free,
        // the route knows better: ask rarely (`BUSY_RETRY_MS`).
        if !busy() {
            tokio::time::sleep(std::time::Duration::from_secs(30)).await;
        }
        while busy() {
            tokio::time::sleep(std::time::Duration::from_secs(1)).await;
        }
    }
}

impl Host {
    fn send(&self, session_key: &str, text: &str, client_message_id: &str, retry_busy: bool, sender: Option<&Value>) -> PortFuture<Result<Option<RouteResponse>, String>> {
        let host = self.clone();
        let (key, id, sender) = (session_key.to_owned(), client_message_id.to_owned(), sender.cloned());
        let body = json!({ "sessionKey": key, "messages": [{ "role": "user", "content": text }], "clientMessageId": id }).to_string();
        let place = self.app().and_then(|app| {
            let place = tokio::task::block_in_place(|| place_in_line(&app, &key));
            if let Some(natives) = app.services.find::<NativeSubagents>().filter(|_| place.is_some()) {
                natives.note_task_in_line(&key);
            }
            place
        });
        Box::pin(async move {
            let app = host.app().ok_or("the server is closing")?;
            let response = send_in_line(&app, &key, body, retry_busy, place, sender).await?;
            let status: StatusCode = response.status();
            let mut body = response.into_body();
            if !status.is_success() {
                let mut said = Vec::new();
                while let Some(chunk) = next_chunk(&mut body).await? {
                    said.extend(chunk);
                }
                let error = serde_json::from_slice::<Value>(&said).ok().and_then(|v| v["error"].as_str().map(str::to_owned));
                return Ok(Some(RouteResponse { status: status.as_u16(), error, stream: None }));
            }
            let stream: PortFuture<Result<(), String>> = Box::pin(drain(body));
            Ok(Some(RouteResponse { status: status.as_u16(), error: None, stream: Some(stream) }))
        })
    }
}

impl NativeHost for Host {
    fn send_turn(&self, session_key: &str, text: &str, client_message_id: &str, sender: Option<&Value>) -> PortFuture<Result<Option<RouteResponse>, String>> {
        self.send(session_key, text, client_message_id, false, sender)
    }

    fn send_queued_turn(&self, session_key: &str, text: &str, client_message_id: &str) -> PortFuture<Result<Option<RouteResponse>, String>> {
        self.send(session_key, text, client_message_id, true, None)
    }

    fn abort_turn(&self, session_key: &str) -> PortFuture<Result<(), String>> {
        let host = self.clone();
        let body = json!({ "sessionKey": session_key, "cause": "user" }).to_string();
        Box::pin(async move {
            let app = host.app().ok_or("the server is closing")?;
            call(app, Method::POST, "/api/chat/abort", body).await.map(|_| ())
        })
    }

    /// A child of the tree that runs in a terminal. Asked while the module holds its turn
    /// lock, which the end of a child takes too: the stop goes on by itself.
    fn stop_cli_child(&self, id: &str) {
        let Some(subagents) = self.app().and_then(|app| app.services.find::<Subagents>()) else {
            return eprintln!("[subagent-native] not wired: server-subagents::Subagents, the terminal child {id} keeps working");
        };
        let id = id.to_string();
        self.handle.spawn(async move { subagents.stop_cli_child(&id).await });
    }

    /// While the resume can still send the turn a restart cut, the child stays suspended; one
    /// that it gives up is told by `abandon_cut_turn`.
    fn cut_turn_resumable(&self, session_key: &str) -> PortFuture<bool> {
        let (resume, key) = (self.app().and_then(|app| app.services.find::<Resume>()), session_key.to_string());
        Box::pin(async move {
            let Some(resume) = resume else {
                eprintln!("[subagent-native] not wired: wire::chat::Resume, the cut turn of {key} is given up at once");
                return false;
            };
            let asked = tokio::task::spawn_blocking({
                let key = key.clone();
                move || resume.cut_turn_resumable(&key)
            });
            asked.await.unwrap_or_else(|e| Err(e.to_string())).unwrap_or_else(|error| {
                eprintln!("[subagent-native] {key}: cannot tell if its cut turn is sent again: {error}");
                false
            })
        })
    }

    /// A turn at work. The boot hold is none: the boot's own pass asks while it
    /// still holds the chat it gives up (Bun asks its open streams).
    fn is_busy(&self, session_key: &str) -> bool {
        let ledger = self.app().and_then(|app| app.services.find::<std::sync::Mutex<TurnLedger>>());
        ledger.is_some_and(|l| l.lock().unwrap_or_else(|p| p.into_inner()).is_open(session_key, &[TurnSource::Boot]))
    }

    fn topic_by_session_key(&self, session_key: &str) -> Result<Option<Topic>, HostError> {
        let found = self.read(|c| topic_by_session_key(c, &Topics, session_key))?;
        Ok(found.and_then(|v| match v {
            Value::Object(map) => Some(map),
            _ => None,
        }))
    }

    fn child_policy(&self, parent: &Topic, child_project: Option<&str>) -> Option<(Option<&'static str>, &'static str)> {
        let text = |key: &str| parent.get(key).and_then(Value::as_str);
        self.read(|c| {
            Ok(permission_policy::has_policy_columns(c).then(|| {
                let pin = permission_policy::child_policy_pin(c, text("permissionPolicy"), text("projectPath"), child_project);
                let policy = pin.unwrap_or_else(|| permission_policy::effective_policy_for_topic(c, None, child_project));
                (pin, permission_policy::legacy_autonomy_for_policy(policy))
            }))
        })
        .ok()
        .flatten()
    }

    fn save_topic(&self, topic: &Topic, created: bool) -> Result<(), HostError> {
        let app = self.app().ok_or_else(closing)?;
        let value = Value::Object(topic.clone());
        let saved = value.clone();
        self.write(move |c| save_single_topic(c, &saved))?;
        app.ctx.events.publish(json!({ "type": if created { "topic:created" } else { "topic:updated" }, "topic": value }));
        Ok(())
    }

    fn load_messages(&self, session_key: &str) -> Vec<StoredMessage> {
        let Some(prompt) = self.app().and_then(|app| app.services.find::<PromptService>()) else {
            eprintln!("[subagent-native] not wired: server-prompt::service::PromptService, a child's answer reads as empty");
            return Vec::new();
        };
        let read = self.read(|c| Ok(prompt.thread(c).load_active_thread(session_key, LoadOpts::default())));
        match read {
            Ok(Ok(rows)) => rows.into_iter().filter_map(|row| serde_json::from_value(Value::Object(row)).ok()).collect(),
            Ok(Err(error)) => {
                eprintln!("[subagent-native] {session_key}: the thread was not read: {error}");
                Vec::new()
            }
            Err(error) => {
                eprintln!("[subagent-native] {session_key}: the thread was not read: {error}");
                Vec::new()
            }
        }
    }

    fn engine_ready(&self) -> bool {
        let registry = self.app().and_then(|app| app.services.find::<Registry>());
        registry.and_then(|r| r.try_get(Some("topics"))).is_some_and(|p| p.connected())
    }

    fn archive(&self, topic: &Topic) -> Option<Result<(), HostError>> {
        let app = self.app().ok_or_else(closing);
        Some(app.and_then(|app| {
            let id = Self::topic_id(topic)?.to_string();
            let done = self.wait(self.handle.spawn_blocking(move || archive_for_system(&app, &id, "subagent-end")));
            done.map_err(|e| host_error(e.to_string()))?.map_err(host_error)
        }))
    }

    fn reopen(&self, topic: &Topic) -> Option<Result<(), HostError>> {
        Some(self.unarchive(topic))
    }

    fn restore_folder(&self, topic: &Topic) -> Result<(), HostError> {
        let Some(id) = topic.get("worktreeId").and_then(Value::as_str).filter(|id| !id.is_empty()) else { return Ok(()) };
        let app = self.app().ok_or_else(closing)?;
        // With no manager the archive route refuses the reopen by itself.
        let Some(manager) = app.services.find::<WorktreeManager>() else { return Ok(()) };
        let id = id.to_owned();
        let done = self.wait(self.handle.spawn_blocking(move || manager.restore_archived(&id)));
        done.map_err(|e| host_error(e.to_string()))?.map_err(|e| host_error(e.to_string()))
    }

    fn background_work(&self, session_key: &str) -> bool {
        let commands = self.app().and_then(|app| app.services.find::<Commands>());
        commands.is_some_and(|c| !matches!(c.command_wake_state(session_key, None), CommandWakeState::None))
    }

    fn open_waits(&self, session_key: &str) -> bool {
        self.app().is_some_and(|app| server_waits(&app, session_key) != "none")
    }

    fn stop_background_work(&self, session_key: &str) {
        if let Some(commands) = self.app().and_then(|app| app.services.find::<Commands>()) {
            let _guard = self.handle.enter();
            commands.stop_command_wakes_of(session_key);
        }
    }

    fn stop_orphan_servers(&self, session_key: &str) {
        if let Some(commands) = self.app().and_then(|app| app.services.find::<Commands>()) {
            let _guard = self.handle.enter();
            commands.stop_quiet_commands_of(session_key);
        }
    }

    fn log(&self, message: &str) {
        println!("[subagent-native] {message}");
    }

    fn migrated_prompt(&self, row: &SubagentRow, input: &str) -> PortFuture<Result<String, String>> {
        use topics_server_agents_around::agents::subagent_migration::{migrated_child_prompt_for, ChildRow};
        let projects = self.app().map(|app| app.ctx.home.join(".claude").join("projects"));
        let (row, input) = (row.clone(), input.to_owned());
        Box::pin(async move {
            let projects = projects.ok_or("the server is closing")?;
            tokio::task::spawn_blocking(move || {
                let child = ChildRow { name: &row.name, claude_session_id: row.claude_session_id.as_deref(), prompt_snippet: row.prompt_snippet.as_deref() };
                migrated_child_prompt_for(&child, &input, &projects)
            })
            .await
            .map_err(|e| e.to_string())
        })
    }

    fn profile_instructions(&self, path: &str) -> Option<String> {
        profile_instructions(path)
    }

    fn engine_tools(&self, tools: Option<&[String]>) -> Option<Vec<String>> {
        // A list that cannot be read gives no tool, never every tool.
        engine_tools_of_profile(tools).unwrap_or_else(|error| {
            eprintln!("[subagent-native] a profile's tools were not read: {error}");
            Some(Vec::new())
        })
    }
}

impl SpendHost for Host {
    fn file_usage_row(&self, row: &UsageRow) -> Result<(), HostError> {
        let row = row.clone();
        self.write(move |c| {
            c.execute(
                "INSERT INTO usage_records (timestamp, session_key, topic_id, model, input_tokens, output_tokens, total_tokens, cost_usd,
                   purpose, provider, cache_read_tokens, cache_creation_tokens, cache_creation_1h_tokens, measured, project_path)
                 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
                params![
                    row.timestamp,
                    row.session_key,
                    row.topic_id,
                    row.model,
                    row.input_tokens,
                    row.output_tokens,
                    row.total_tokens,
                    row.cost_usd,
                    row.purpose,
                    row.provider,
                    row.cache_read_tokens,
                    row.cache_creation_tokens,
                    row.cache_creation_1h_tokens,
                    row.measured,
                    row.project_path
                ],
            )
            .map(|_| ())
        })
    }

    fn quota_reading(&self) -> Option<Vec<(Option<f64>, f64)>> {
        let quota = self.app()?.services.find::<SharedProjectQuota>()?;
        let reading = quota.shared(topics_server_core::js::now_ms() as f64)?;
        let rows = reading.data["projects"].as_array()?;
        Some(rows.iter().map(|r| (r["points7d"].as_f64(), r["weighted7d"].as_f64().unwrap_or(0.0))).collect())
    }

    fn points_per_usd(&self) -> Option<f64> {
        let quota = self.app()?.services.find::<SharedProjectQuota>()?;
        quota.shared(topics_server_core::js::now_ms() as f64)?.data["rates"]["pointsPerUsd"].as_f64()
    }
}

/// Called from `start`: the runtime is the one the sub-agent routes made.
pub(super) fn start(app: &Arc<App>) {
    let Some(subagents) = app.services.find::<Subagents>() else {
        eprintln!("[native] not wired: server-subagents::Subagents, no sub-agent runs on the engine");
        return;
    };
    let host = Host { app: Arc::downgrade(app), handle: Handle::current() };
    let spend = Spend::new(app.ctx.db.clone(), Arc::new(host.clone()), process_env(), Arc::new(TokioClock::default()));
    let natives = NativeSubagents::new(Arc::new(host), subagents.runtime(), spend, Timings::default());
    app.services.put(Arc::new(natives.clone()));

    // Every end recorded on a chat: the module keeps those of its children.
    match (app.services.find::<TurnEnded>(), app.services.find::<TurnEnds>()) {
        (Some(ended), Some(ends)) => {
            let natives = natives.clone();
            ended.on_turn_ended(move |session_key| {
                let info = ends.read(session_key).and_then(|(info, _)| serde_json::from_value::<TurnEndInfo>(info).ok());
                // Here and now, like the start: an end heard after the next turn opened is ignored, its result lost.
                if let Some(info) = info {
                    natives.on_turn_end(session_key, &info);
                }
            });
        }
        _ => eprintln!("[native] not wired: server-chat::TurnEnded, the end of a child's turn is not heard"),
    }

}

/// The adoption of the children a restart left `running`, then the clock of the
/// ended ones. Needs a tokio runtime.
pub(super) fn adopt_children(app: &Arc<App>) {
    let Some(natives) = app.services.find::<NativeSubagents>() else { return };
    let natives = (*natives).clone();
    tokio::spawn(async move {
        // Ended children nobody will come back to leave the sidebar: once now,
        // for what piled up while the server was down, then every hour.
        natives.adopt_native_children_at_boot(None, None).await;
        loop {
            let natives = natives.clone();
            if let Err(error) = tokio::task::spawn_blocking(move || natives.archive_ended_child_chats(None)).await {
                eprintln!("[subagent-native] ended children sweep failed: {error}");
            }
            tokio::time::sleep(SWEEP).await;
        }
    });
}

#[cfg(test)]
mod archive_tests {
    use super::*;

    /// The ceiling on the real host: no verdict before the first quota
    /// reading, the verdict in quota points once it is there.
    #[tokio::test(flavor = "multi_thread")]
    async fn the_ceiling_waits_for_the_shared_quota_reading() {
        use topics_server_native_agent::subagent::{CapUnit, SpendCaps};
        let app = crate::wire::nodes::test_app("subagent-ceiling");
        let host = Host { app: Arc::downgrade(&app), handle: Handle::current() };
        let spend = Spend::new(app.ctx.db.clone(), Arc::new(host.clone()), Arc::new(|_| None), Arc::new(TokioClock::default()));
        app.ctx
            .db
            .write(|db| {
                db.execute_batch(
                    "INSERT INTO subagents (id, parent_session_key, name, cwd, state, runtime, session_key, created_at) VALUES ('a','mother','a','/tmp','running','topics','s','x');",
                )
            })
            .await
            .expect("child");
        assert_eq!((host.quota_reading(), host.points_per_usd()), (None, None));
        crate::wire::metering::money::quota_fixture::priced_chats(&app).await;
        assert!(host.points_per_usd().is_some_and(|rate| rate > 0.0));
        let caps = SpendCaps { unit: Some(CapUnit::Pct), child: 0.001, chain: 0.0, parent: None };
        let verdict = tokio::task::spawn_blocking(move || spend.verdict("s", Some(caps))).await.expect("thread").expect("verdict");
        assert!(verdict.over && verdict.detail.contains("% of the week"), "{}", verdict.detail);
    }

    /// A child chat woken by its own command opens a turn nobody here sent: the
    /// parent gets its result, once. One turn sent by the parent stays one result.
    #[tokio::test(flavor = "multi_thread", worker_threads = 4)]
    async fn a_turn_that_wakes_a_child_is_reported_to_its_parent_once() {
        use topics_server_providers::registry::config::ProviderConfig;
        let app = crate::wire::nodes::test_app("subagent-woken");
        // An endpoint that refuses the connection: the turn opens, writes its row and fails on its own.
        let mut config = ProviderConfig::new("openai-compatible");
        config.0.insert("endpoint".into(), json!({ "id": "none", "label": "none", "baseUrl": "http://127.0.0.1:9/v1", "kind": "openai-compatible" }));
        let registry = app.services.get::<Registry>();
        let provider = registry.register(&config).expect("provider");
        registry.set_default(provider.name()).expect("default");
        app.ctx
            .db
            .write(|db| {
                db.execute_batch(
                    "INSERT INTO topics (id, name, slug, session_key, created_at, updated_at) VALUES ('p','p','p','parent','x','x'), ('c','c','c','child','x','x');
                    INSERT INTO subagents (id, parent_session_key, name, cwd, state, runtime, session_key, created_at) VALUES ('a','parent','a','/tmp','running','topics','child','2026-01-01T00:00:00.000Z');",
                )
            })
            .await
            .expect("rows");
        start(&app);
        let reported = |turns: i64| {
            let app = app.clone();
            async move {
                let read = || {
                    app.ctx.db.read_blocking(|c| {
                        let turns: i64 = c.query_row("SELECT turns_reported FROM subagents WHERE id = 'a'", [], |r| r.get(0))?;
                        let claimed: i64 = c.query_row("SELECT COUNT(*) FROM subagent_reported_turns WHERE subagent_id = 'a'", [], |r| r.get(0))?;
                        Ok((turns, claimed))
                    })
                };
                for _ in 0..400 {
                    if read().expect("read").0 >= turns {
                        break;
                    }
                    tokio::time::sleep(Duration::from_millis(25)).await;
                }
                // Long enough for a second result of the same turn to land.
                tokio::time::sleep(Duration::from_millis(500)).await;
                read().expect("read")
            }
        };

        let wake = json!({ "sessionKey": "child", "messages": [{ "role": "user", "content": "[woken]" }],
            "processExit": { "processId": "p1", "exitCode": 0, "label": "build" } });
        let response = call(app.clone(), Method::POST, "/api/chat", wake.to_string()).await.expect("route");
        assert_eq!(response.status(), StatusCode::OK);
        drain(response.into_body()).await.expect("stream");
        assert_eq!(reported(1).await, (1, 1));

        let row = app.ctx.db.read_blocking(|c| Ok(get_subagent_by_session_key(c, "child"))).expect("read").map(topics_server_subagents::native_row).expect("row");
        let natives = app.services.get::<NativeSubagents>();
        natives.send_to_native_child(&row, "more", None).await.expect("sent");
        assert_eq!(reported(2).await, (2, 2));
    }

    async fn rows(app: &Arc<App>, rows: String) {
        app.ctx.db.write(move |db| db.execute_batch(&rows)).await.expect("rows");
    }

    fn one(app: &Arc<App>, query: &str) -> String {
        app.ctx.db.read_blocking(|c| c.query_row(query, [], |r| r.get(0))).expect("read")
    }

    /// A Stop on a child reaches the children it launched in a terminal, and nobody else's.
    ///
    /// @covers SUBAGENT-19
    #[tokio::test(flavor = "multi_thread", worker_threads = 4)]
    async fn stopping_a_child_stops_the_terminal_children_it_launched() {
        let app = crate::wire::nodes::test_app("subagent-terminal-child");
        let tree = "INSERT INTO topics (id, name, slug, session_key, created_at, updated_at) VALUES ('p','p','p','parent','x','x'), ('c','c','c','child','x','x');
            INSERT INTO subagents (id, parent_session_key, name, cwd, state, runtime, session_key, created_at) VALUES
              ('a','parent','a','/tmp','running','topics','child','x'), ('its','child','t','/tmp','running','claude-code',NULL,'x'), ('other','parent','o','/tmp','running','claude-code',NULL,'x');";
        rows(&app, tree.into()).await;
        start(&app);
        let row = app.ctx.db.read_blocking(|c| Ok(get_subagent_by_session_key(c, "child"))).expect("read").map(topics_server_subagents::native_row).expect("row");
        app.services.get::<NativeSubagents>().stop_native_child(&row, false).await.expect("stopped");
        let state = |id: &str| one(&app, &format!("SELECT state FROM subagents WHERE id = '{id}'"));
        for _ in 0..200 {
            if state("its") == "stopped" {
                break;
            }
            tokio::time::sleep(Duration::from_millis(25)).await;
        }
        assert_eq!((state("a"), state("its"), state("other")), ("stopped".into(), "stopped".into(), "running".into()));
    }

    /// Two children whose turn a restart cut. The resume can still send the first, so its
    /// parent hears nothing yet; the second has its answer written, and is given up.
    ///
    /// @covers SUBAGENT-19
    #[tokio::test(flavor = "multi_thread", worker_threads = 4)]
    async fn a_child_the_resume_can_still_send_is_not_reported_cut_short() {
        let app = crate::wire::nodes::test_app("subagent-cut-turn");
        let at = topics_server_core::js::iso_time(topics_server_core::js::now_ms() - 10 * 60_000);
        let cut = format!("INSERT INTO topics (id, name, slug, session_key, created_at, updated_at) VALUES ('p','p','p','parent','x','x'), ('c','c','c','cut','x','x'), ('d','d','d','over','x','x');
            INSERT INTO subagents (id, parent_session_key, name, cwd, state, runtime, session_key, created_at) VALUES ('a','parent','a','/tmp','running','topics','cut','x'), ('b','parent','b','/tmp','running','topics','over','x');
            INSERT INTO messages (id, session_key, role, content, blocks, partial, timestamp, sort_order) VALUES ('u1','cut','user','go',NULL,0,'{at}',1), ('u2','over','user','go',NULL,0,'{at}',1),
              ('m2','over','assistant','half an answer','[{{\"type\":\"text\",\"text\":\"half an answer\"}}]',0,'{at}',2);
            INSERT INTO subagent_started_turns (subagent_id, turn_id, started_at) VALUES ('a','u1','{at}'), ('b','u2','{at}');");
        rows(&app, cut).await;
        app.services.put(Resume::new(app.clone(), Handle::current()));
        start(&app);
        app.services.get::<NativeSubagents>().adopt_native_children_at_boot(Some(0), Some(10)).await;
        let reported = |id: &str| one(&app, &format!("SELECT CAST(COUNT(*) AS TEXT) FROM subagent_reported_turns WHERE subagent_id = '{id}'"));
        assert_eq!((reported("a"), reported("b")), ("0".into(), "1".into()), "(the one sent again, the one given up)");
        assert_eq!(one(&app, "SELECT state FROM subagents WHERE id = 'a'"), "running");
    }

    /// A child that is over leaves through the archive of the system
    /// (`routers-first.ts`), which does not write a person's `archive`.
    #[tokio::test(flavor = "multi_thread")]
    async fn an_ended_childs_chat_is_archived_as_a_subagents_end() {
        let app = crate::wire::nodes::test_app("subagent-end");
        app.ctx
            .db
            .write(|db| {
                db.execute_batch(
                    r#"INSERT INTO topics (id, name, slug, session_key, created_at, updated_at, archived) VALUES ('p','p','p','parent','x','x',1), ('c','c','c','child','x','x',0);
                    INSERT INTO subagents (id, parent_session_key, name, cwd, state, runtime, session_key, created_at, ended_at) VALUES ('a','parent','a','/tmp','retired','topics','child','2026-01-01T00:00:00.000Z','2026-01-01T00:00:00.000Z');"#,
                )
            })
            .await
            .expect("rows");
        start(&app);
        adopt_children(&app);
        // No call of the sweep here: the start itself owes it.
        for _ in 0..200 {
            let done = app.ctx.db.read(|c| c.query_row("SELECT archived FROM topics WHERE id = 'c'", [], |r| r.get::<_, i64>(0))).await.expect("read");
            let written = app.ctx.db.read(|c| c.query_row("SELECT COUNT(*) FROM retirements WHERE ref_id = 'c'", [], |r| r.get::<_, i64>(0))).await.expect("read");
            if done == 1 && written == 1 {
                break;
            }
            tokio::time::sleep(Duration::from_millis(50)).await;
        }
        let row: (i64, Option<String>) = app
            .ctx
            .db
            .read(|c| c.query_row("SELECT t.archived, r.reason FROM topics t LEFT JOIN retirements r ON r.ref_id = t.id WHERE t.id = 'c'", [], |r| Ok((r.get(0)?, r.get(1)?))))
            .await
            .expect("read");
        assert_eq!(row, (1, Some("subagent-end".into())));
    }

    /// The wake it asked for is a row of the server: with one still open the
    /// turn is over, the child is not, and its chat stays.
    #[tokio::test(flavor = "multi_thread", worker_threads = 4)]
    async fn a_child_with_an_open_wait_is_still_at_work() {
        let app = crate::wire::nodes::test_app("subagent-open-wait");
        app.ctx
            .db
            .write(|db| {
                db.execute_batch(
                    "INSERT INTO topics (id, name, slug, session_key, created_at, updated_at) VALUES ('p','p','p','parent','x','x'), ('w','w','w','waits','x','x'), ('d','d','d','done','x','x');
                    INSERT INTO subagents (id, parent_session_key, name, cwd, state, runtime, session_key, created_at)
                        VALUES ('a','parent','a','/tmp','running','topics','waits','2026-01-01T00:00:00.000Z'), ('b','parent','b','/tmp','running','topics','done','2026-01-01T00:00:00.000Z');
                    INSERT INTO local_waits (id, session_key, kind, target, expires_at, created_at) VALUES ('l', 'waits', 'pid', '42', '2999-01-01T00:00:00.000Z', 'x');",
                )
            })
            .await
            .expect("rows");
        start(&app);
        let natives = app.services.get::<NativeSubagents>();
        for child in ["waits", "done"] {
            natives.on_turn_start(child, child, false, None).expect("turn");
            app.services.get::<TurnEnds>().record(child, json!({ "end": "end_turn", "turnId": child }));
            app.services.get::<TurnEnded>().announce(child);
        }
        let read = || {
            let of = |c: &rusqlite::Connection, id: &str| {
                let sql = "SELECT s.state, t.archived, s.turns_reported FROM subagents s JOIN topics t ON t.session_key = s.session_key WHERE s.id = ?";
                c.query_row(sql, [id], |r| Ok((r.get::<_, String>(0)?, r.get::<_, i64>(1)?, r.get::<_, i64>(2)?)))
            };
            app.ctx.db.read_blocking(|c| Ok((of(c, "a")?, of(c, "b")?))).expect("read")
        };
        for _ in 0..200 {
            let (waits, done) = read();
            if waits.2 == 1 && done.1 == 1 {
                break;
            }
            tokio::time::sleep(Duration::from_millis(25)).await;
        }
        assert_eq!(read(), (("running".into(), 0, 1), ("retired".into(), 1, 1)));
    }

    /// The end of a child's turn is recorded before the next one can open:
    /// heard later it was taken for another turn's, and its result was lost.
    #[tokio::test(flavor = "multi_thread", worker_threads = 4)]
    async fn the_end_of_a_childs_turn_is_recorded_before_the_next_one_opens() {
        let app = crate::wire::nodes::test_app("subagent-turn-end");
        app.ctx
            .db
            .write(|db| {
                db.execute_batch(
                    "INSERT INTO topics (id, name, slug, session_key, created_at, updated_at) VALUES ('p','p','p','parent','x','x'), ('c','c','c','child','x','x');
                    INSERT INTO subagents (id, parent_session_key, name, cwd, state, runtime, session_key, created_at) VALUES ('a','parent','a','/tmp','running','topics','child','2026-01-01T00:00:00.000Z');",
                )
            })
            .await
            .expect("rows");
        start(&app);
        let natives = app.services.get::<NativeSubagents>();
        natives.on_turn_start("child", "u1", false, None).expect("first turn");
        app.services.get::<TurnEnds>().record("child", json!({ "end": "end_turn", "turnId": "u1" }));
        app.services.get::<TurnEnded>().announce("child");
        // Nothing awaited in between: whatever the announce only queued comes too late.
        natives.on_turn_start("child", "u2", false, None).expect("next turn");

        let claimed = || {
            app.ctx
                .db
                .read_blocking(|c| c.query_row("SELECT COUNT(*) FROM subagent_reported_turns WHERE subagent_id = 'a' AND turn_id = 'u1'", [], |r| r.get::<_, i64>(0)))
                .expect("read")
        };
        for _ in 0..200 {
            if claimed() == 1 {
                break;
            }
            tokio::time::sleep(Duration::from_millis(25)).await;
        }
        assert_eq!(claimed(), 1, "the result of the first turn reached the parent");
    }

    /// A listener of the end takes the engine's turn, and whoever drives a child
    /// holds it while asking for the streams: an end announced with the streams
    /// held stops both for good.
    #[tokio::test(flavor = "multi_thread", worker_threads = 4)]
    async fn the_end_of_a_stream_is_announced_with_the_streams_free() {
        let app = crate::wire::nodes::test_app("subagent-end-unlocked");
        let prompt = app.services.get::<PromptService>();
        let path = app.ctx.db.read_blocking(|c| Ok(c.path().map(str::to_string))).expect("read").expect("file");
        let db = rusqlite::Connection::open(path).expect("db");
        let thread = prompt.thread(&db);
        prompt.streams().start_stream(&thread, "child", "row", None, false, false);
        let heard = Arc::new(std::sync::Mutex::new(Vec::new()));
        let (seen, asked) = (heard.clone(), prompt.clone());
        app.services.get::<TurnEnded>().on_turn_ended(move |_| {
            let (answer, answered) = std::sync::mpsc::channel();
            let asked = asked.clone();
            std::thread::spawn(move || answer.send(asked.streams().is_streaming("child").is_some()));
            seen.lock().expect("heard").push(answered.recv_timeout(Duration::from_secs(5)).is_ok());
        });
        prompt.end_stream(&thread, "child", &Default::default());
        assert_eq!(*heard.lock().expect("heard"), vec![true], "another thread reaches the streams while the end is heard");
    }
}
