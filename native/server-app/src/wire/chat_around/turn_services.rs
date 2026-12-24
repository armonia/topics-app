//! The services of `server-chat-around` a chat turn and its neighbours look up:
//! the sub-agent watch, the channel recall and the saving-phase hold.

use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex, Weak};
use std::time::Duration;

use serde_json::{json, Map, Value};
use tokio::runtime::Handle;
use tokio::task::JoinHandle;
use topics_server_agents_around::agents::subagent_exit::{self, ReportLanguage};
use topics_server_chat::api::TurnEnded;
use topics_server_chat_around::channel_recall::{read_recall_command, ChannelRecall, ProcessRunner};
use topics_server_chat_around::ports::{ExitWake, PanelRef, PortFuture, SavingHoldHost, SubagentHost};
use topics_server_chat_around::saving_hold::SavingHold;
use topics_server_chat_around::subagent_wake::subagent_result_card;
use topics_server_chat_around::subagent_watch::{SubagentWatcher, WatcherOptions};
use topics_server_chat_around::utils::topics as topic_rows;
use topics_server_core::js::{iso_time, now_ms};
use topics_server_core::rusqlite::{params, Connection, OptionalExtension};
use topics_server_prompt::service::PromptService;
use topics_server_prompt::{Author, Thread, ThreadError};
use topics_server_shared::server::instance_files::{instance_entry_path, InstanceDirs, SAVING_HOLDS};
use topics_server_shared::server::subagent_result;
use topics_server_shared::services::app_settings::{get_app_settings, resolve_output_language};
use topics_server_system_around::housekeeping::saving;

use crate::wire::chat::ports::Topics;
use crate::wire::chat::route;
use crate::App;

/// Runs `work` on a connection of its own: these ports are synchronous.
fn with_thread<T>(app: &Weak<App>, work: impl FnOnce(&App, &Connection, &Thread<'_>) -> Result<T, ThreadError>) -> Result<T, String> {
    let app = app.upgrade().ok_or("the server is stopping")?;
    let prompt = app.services.find::<PromptService>().ok_or("not wired: server-prompt::PromptService")?;
    let path = app
        .ctx
        .db
        .read_blocking(|db| Ok(db.path().map(str::to_string)))
        .map_err(|e| e.to_string())?
        .filter(|p| !p.is_empty())
        .ok_or("the database has no file")?;
    let db = Connection::open(path).map_err(|e| e.to_string())?;
    db.busy_timeout(Duration::from_secs(10)).map_err(|e| e.to_string())?;
    db.pragma_update(None, "foreign_keys", true).map_err(|e| e.to_string())?;
    let done = work(&app, &db, &prompt.thread(&db)).map_err(|e| e.to_string());
    done
}

struct Server(Weak<App>);

impl Server {
    fn run<T>(&self, work: impl FnOnce(&App, &Connection, &Thread<'_>) -> Result<T, ThreadError>) -> Result<T, String> {
        with_thread(&self.0, work)
    }

    fn publish(&self, frame: Value) {
        if let Some(app) = self.0.upgrade() {
            app.ctx.events.publish(frame);
        }
    }

    fn language(&self) -> ReportLanguage {
        let said = self.run(|_, db, _| Ok(resolve_output_language(&get_app_settings(db))));
        match said.as_deref() {
            Ok("en") => ReportLanguage::En,
            _ => ReportLanguage::It,
        }
    }
}

fn text(value: &Value) -> &str {
    value.as_str().unwrap_or_default()
}

// ---- the sub-agent watch ----

impl SubagentHost for Server {
    fn topic_by_session_key(&self, session_key: &str) -> Option<Value> {
        self.run(|_, db, _| Ok(topic_rows::topic_by_session_key(db, &Topics, session_key)?)).map_err(|e| eprintln!("[subagents] {e}")).ok().flatten()
    }

    fn save_topic(&self, topic: &Value) -> Result<(), String> {
        self.run(|_, db, _| Ok(topic_rows::save_single_topic(db, topic)?))
    }

    fn append_assistant_message(&self, session_key: &str, content: &str, blocks: Option<&Value>) -> Result<String, String> {
        self.run(|_, _, thread| {
            let row = thread.append_local_message(session_key, "assistant", content, &Author::default(), blocks, None)?;
            Ok(row.get("id").and_then(Value::as_str).unwrap_or_default().to_string())
        })
    }

    fn broadcast_to_all(&self, frame: Value) {
        self.publish(frame);
    }

    fn bump_unread(&self, topic_id: &str) {
        let count = self.run(|_, db, _| {
            let topic = topic_rows::topic_by_id(db, &Topics, topic_id)?;
            // A side question and an archived chat count nothing.
            if topic.is_some_and(|t| t["sideQuestionOf"].is_string() || t["archived"] == true) {
                return Ok(None);
            }
            Ok(Some(db.query_row(
                "INSERT INTO unread (topic_id, last_read_at, unread_count) VALUES (?, ?, 1) ON CONFLICT(topic_id) DO UPDATE SET unread_count = unread_count + 1 RETURNING unread_count",
                params![topic_id, iso_time(now_ms())],
                |r| r.get::<_, i64>(0),
            )?))
        });
        match count {
            Ok(Some(count)) => self.publish(json!({ "type": "unread:updated", "topicId": topic_id, "unreadCount": count })),
            Ok(None) => {}
            Err(error) => eprintln!("[subagents] unread of {topic_id}: {error}"),
        }
    }

    fn report_language(&self) -> String {
        match self.language() {
            ReportLanguage::En => "en".into(),
            ReportLanguage::It => "it".into(),
        }
    }

    fn exit_result(&self, info: &Value) -> Value {
        subagent_exit::sub_agent_result_of(info)
    }

    fn result_key(&self, result: &Value) -> String {
        subagent_result::result_key(text(&result["agentId"]), result["turn"].as_i64().unwrap_or_default(), text(&result["status"]))
    }

    fn exit_body(&self, info: &Value, language: &str) -> String {
        subagent_exit::format_sub_agent_exit_body(info, if language == "en" { ReportLanguage::En } else { ReportLanguage::It })
    }

    fn exit_message(&self, info: &Value, language: &str) -> String {
        subagent_exit::format_sub_agent_exit_message(info, if language == "en" { ReportLanguage::En } else { ReportLanguage::It })
    }

    fn result_card(&self, result: &Value) -> Value {
        subagent_result_card(result)
    }

    fn can_wake(&self) -> bool {
        self.0.upgrade().is_some_and(|app| super::wakes::can_wake(&app))
    }

    fn request_wake(&self, request: ExitWake) {
        if let Some(app) = self.0.upgrade() {
            super::wakes::request_wake(&app, request);
        }
    }
}

// ---- the saving-phase hold ----

struct Holds {
    server: Server,
    runtime: Handle,
    budgets: saving::Budgets,
    timers: Arc<Mutex<HashMap<u64, JoinHandle<()>>>>,
    next: AtomicU64,
}

fn lock<T>(mutex: &Mutex<T>) -> std::sync::MutexGuard<'_, T> {
    mutex.lock().unwrap_or_else(std::sync::PoisonError::into_inner)
}

/// The line of the row that carries the panel: an empty body is dropped by the client.
const PANEL_ROW: &str = "Messaggio in attesa: fase risparmio."; // allow-italian: text Bun stores

impl SavingHoldHost for Holds {
    fn now_ms(&self) -> i64 {
        now_ms()
    }

    fn folder_of(&self, session_key: &str) -> Result<Option<String>, String> {
        let folder = self.server.run(|_, db, _| {
            Ok(db.query_row("SELECT project_path FROM topics WHERE session_key = ?", [session_key], |r| r.get::<_, Option<String>>(0)).optional()?)
        })?;
        Ok(folder.flatten())
    }

    fn saving_verdict(&self, folder: Option<&str>, now: i64) -> Result<Option<(i64, String)>, String> {
        let app = self.server.0.upgrade().ok_or("the server is stopping")?;
        let file = saving::budgets_file(std::env::var("USAGE_HUB_BUDGETS").ok().as_deref(), &app.ctx.home);
        let doc = self.budgets.read(&file);
        Ok(saving::saving_verdict(folder, now, doc.as_ref()).map(|v| (v.until, v.label)))
    }

    fn is_confirm_word(&self, typed: Option<&str>) -> bool {
        saving::is_confirm_word(typed)
    }

    fn store_user_row(&self, session_key: &str, typed: &str, client_message_id: Option<&str>, author: Option<&Value>) -> Result<Option<String>, String> {
        let field = |name: &str| author.and_then(|a| a[name].as_str()).map(str::to_string);
        let author = Author { person_id: field("authorPersonId"), device_id: field("authorDeviceId") };
        let stored = self.server.run(|_, db, thread| {
            let row = thread.append_local_message(session_key, "user", typed, &author, None, client_message_id)?;
            let topic = db.query_row("SELECT id FROM topics WHERE session_key = ?", [session_key], |r| r.get::<_, String>(0)).optional()?;
            Ok((row.get("id").and_then(Value::as_str).map(str::to_string), topic))
        });
        // A row that cannot be stored lets the message through.
        let Ok((id, topic)) = stored.map_err(|e| eprintln!("[saving-hold] row not stored, message passes: {e}")) else { return Ok(None) };
        if let (Some(id), Some(topic)) = (&id, topic) {
            let preview: String = typed.chars().take(100).collect();
            let mut frame = json!({ "type": "message:new", "topicId": topic, "sessionKey": session_key, "role": "user", "messageId": id, "content": typed, "preview": preview });
            if let Some(key) = client_message_id {
                frame["clientMessageId"] = key.into();
            }
            self.server.publish(frame);
        }
        Ok(id)
    }

    fn paint_panel(&self, session_key: &str, call: &Value) -> Result<Option<String>, String> {
        let blocks = json!([{ "kind": "tool", "toolCall": call }]);
        let painted = self.server.run(|_, db, thread| {
            let row = thread.append_local_message(session_key, "assistant", PANEL_ROW, &Author::default(), Some(&blocks), None)?;
            let topic = db.query_row("SELECT id FROM topics WHERE session_key = ?", [session_key], |r| r.get::<_, String>(0)).optional()?;
            Ok((row.get("id").and_then(Value::as_str).map(str::to_string), topic))
        });
        let Ok((id, topic)) = painted.map_err(|e| eprintln!("[saving-hold] panel not painted, message passes: {e}")) else { return Ok(None) };
        if let (Some(id), Some(topic)) = (&id, topic) {
            self.server.publish(json!({ "type": "message:new", "topicId": topic, "sessionKey": session_key, "role": "assistant", "messageId": id, "content": PANEL_ROW, "preview": PANEL_ROW, "blocks": blocks }));
        }
        Ok(id)
    }

    fn settle_panel(&self, session_key: &str, panel: &PanelRef, answer: &str) -> Result<(), String> {
        let mut answers = Map::new();
        answers.insert(panel.question.clone().unwrap_or_default(), answer.into());
        let response = json!({ "kind": "questions", "answers": answers, "submittedAt": iso_time(now_ms()) });
        let settled = self.server.run(|_, db, thread| {
            if let Some(row) = panel.row_id.as_deref() {
                let patch = Map::from_iter([("status".to_string(), json!("success")), ("userResponse".to_string(), response.clone())]);
                thread.update_tool_call_fields(session_key, &panel.tool_call_id, &patch, Some(row))?;
            }
            Ok(db.query_row("SELECT id FROM topics WHERE session_key = ?", [session_key], |r| r.get::<_, String>(0)).optional()?)
        });
        // A panel that cannot be settled never stops the release.
        match settled {
            Ok(topic) => {
                let mut frame = json!({ "type": "stream:tool_update", "sessionKey": session_key, "toolCallId": panel.tool_call_id, "status": "success", "userResponse": response });
                if let Some(topic) = topic {
                    frame["topicId"] = topic.into();
                }
                self.server.publish(frame);
            }
            Err(error) => eprintln!("[saving-hold] panel not settled: {error}"),
        }
        Ok(())
    }

    fn resend<'a>(&'a self, session_key: &'a str, body_json: &'a str) -> PortFuture<'a, Result<(), String>> {
        Box::pin(async move {
            let app = self.server.0.upgrade().ok_or("the server is closing")?;
            let response = route::post(&app, "/api/chat", body_json.to_string()).await?;
            if !response.status().is_success() {
                return Err(format!("the chat route answered {} for {session_key}", response.status().as_u16()));
            }
            // The turn runs as long as somebody reads it.
            route::drain(response.into_body()).await
        })
    }

    fn write_state_file(&self, path: &Path, content: &str) -> Result<(), String> {
        if let Some(parent) = path.parent() {
            std::fs::create_dir_all(parent).map_err(|e| e.to_string())?;
        }
        topics_server_shared::api::write_file_atomic(path, content.as_bytes(), None).map_err(|e| e.to_string())
    }

    fn set_timer(&self, session_key: &str, ms: i64) -> u64 {
        let id = self.next.fetch_add(1, Ordering::Relaxed) + 1;
        let (app, timers, session) = (self.server.0.clone(), self.timers.clone(), session_key.to_string());
        let mut held = lock(&self.timers);
        let task = self.runtime.spawn(async move {
            tokio::time::sleep(Duration::from_millis(ms.max(0) as u64)).await;
            // Out of the map first: clearing a fired timer must not stop its release.
            lock(&timers).remove(&id);
            if let Some(hold) = app.upgrade().and_then(|app| app.services.find::<SavingHold>()) {
                hold.on_timer(&session).await;
            }
        });
        held.insert(id, task);
        id
    }

    fn clear_timer(&self, timer: u64) {
        if let Some(task) = lock(&self.timers).remove(&timer) {
            task.abort();
        }
    }

    fn log(&self, line: &str) {
        eprintln!("[saving-hold] {line}");
    }
}

// ---- install and start ----

pub(super) fn install(app: &Arc<App>) {
    let server = Arc::new(Server(Arc::downgrade(app)));
    app.services.put(SubagentWatcher::new(server, WatcherOptions::new(&topics_server_core::dirs::app_data_dir())));
    let recall = ChannelRecall::new(
        app.ctx.db.clone(),
        read_recall_command(std::env::var("TOPICS_RECALL_COMMAND").ok().as_deref()),
        Arc::new(ProcessRunner),
        Box::new(|line: &str| println!("[recall] {line}")),
    );
    app.services.put(Arc::new(recall));
}

/// The hold reads its file and arms its timers, so it starts with the server.
pub(super) fn start(app: &Arc<App>) {
    let state_dir: PathBuf = topics_server_core::dirs::state_dir(&app.root);
    let dirs = InstanceDirs { state_dir: Some(state_dir.to_string_lossy().into_owned()), ..Default::default() };
    match instance_entry_path(&SAVING_HOLDS, &dirs) {
        Ok(file) => {
            let host = Holds { server: Server(Arc::downgrade(app)), runtime: Handle::current(), budgets: saving::Budgets::default(), timers: Arc::default(), next: AtomicU64::new(0) };
            app.services.put(Arc::new(SavingHold::new(Arc::new(host), file.into())));
        }
        Err(error) => eprintln!("[saving-hold] no state file, no message is held: {error}"),
    }
    // A question born in a channel goes back there when the chat's turn ends.
    let recall = app.services.get::<ChannelRecall>();
    match app.services.find::<TurnEnded>() {
        Some(ended) => {
            let runtime = Handle::current();
            ended.on_turn_ended(move |session| {
                let (recall, session) = (recall.clone(), session.to_string());
                runtime.spawn(async move {
                    if let Err(error) = recall.deliver(&session).await {
                        eprintln!("[recall] {session}: {error}");
                    }
                });
            });
        }
        None => eprintln!("[recall] not wired: server-chat::TurnEnded, nothing is posted back"),
    }
}
