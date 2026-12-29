//! `TopicsPorts` of `native/server-chat-api` over the running neighbours.

use crate::wire::metering::money::message_quota_pct;
use crate::wire::chat::git::Changes;
use std::collections::HashSet;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex, PoisonError};

use axum::http::{HeaderMap, HeaderName, HeaderValue};

use serde_json::{json, Map, Value};
use topics_server_chat::checks::session_defaults::{self, NewTopicChoice};
use topics_server_chat::checks::shared_session_defaults::{resolve_session_defaults, SessionDefaults};
use topics_server_chat::external::{archive_topic, chat_tools, shared_chat_fork};
use topics_server_chat::ports::{ArchiveHost, DefaultsHost};
use topics_server_chat::resume::shared_open_questions;
use topics_server_chat_api::ports::{
    AdoptedCheckout, AdoptedSession, ArchiveOutcome, DiffTarget, NewWorktree, OwnerMarker, ProjectRow, TopicChangeInputs, TopicsPorts, TranscriptFacts, UiStateRow, WrittenTopics,
};
use topics_server_chat_api::topics::{self, previews, ui_state};
use topics_server_chat_around::adopted_checkout::{self, CheckoutFs};
use topics_server_chat_around::command_routing;
use topics_server_chat_around::detect_project_path::{self, RealFs};
use topics_server_chat_around::ports::{ProjectKeys, TranscriptPorts};
use topics_server_chat_around::relocate_pane;
use topics_server_chat_around::project_ref::{self, ProjectRefCandidate};
use topics_server_chat_around::utils::{self, store, topics as topic_rows};
use topics_server_chat_around::waiting_ask;
use topics_server_core::js::iso_time;
use topics_server_attention::api::{topic_subject, AttentionStore};
use topics_server_browser::{BrowserEngine, ChromiumEngine};
use topics_server_chat::api::PermissionBridge;
use topics_server_chat::external::topic_browser_teardown;
use topics_server_chat::resume::permission_bridge::PERMISSION_TTL_MS;
use topics_server_claude_code::api::SessionTracker;
use topics_server_claude_code::session::tracker::Tracker;
use topics_server_files::paths;
use topics_server_providers::openai::ports::CommandWork;
use topics_server_providers::registry::Registry;
use topics_server_providers::Provider;
use topics_server_shared::services::retirement;
use topics_server_terminals::api::TerminalsHandle;
use topics_server_worktrees::cleanup::{worktree_roots_for, Mode};
use topics_server_worktrees::lifecycle::{self as checkouts, read_owner_marker, WorktreeManager};
use topics_server_core::rusqlite::{self, params, Connection, OptionalExtension};
use topics_server_prompt::thread::Author;
use topics_server_shared::server::ask_user_bridge::AskUserBridge;
use topics_server_shared::server::{autonomy_mode, canonical_project_path, slash_command_source};
use topics_server_shared::services::{app_settings, project_store};
use topics_server_shared::shared::project_family::MergeMode;
use topics_server_shared::shared::lean_tool_call;

use super::host::{Codec, Host};
use super::{respawn, slash};
use crate::wire::chat_around::person::Person;
use crate::wire::review::ChatWiring;
use crate::App;

fn project_row(r: &rusqlite::Row<'_>) -> rusqlite::Result<ProjectRow> {
    let text = |name: &str| r.get::<_, Option<String>>(name).map(Option::unwrap_or_default);
    Ok(ProjectRow { id: text("id")?, name: text("name")?, slug: text("slug")?, path: text("path")?, archived: r.get::<_, Option<i64>>("archived")?.unwrap_or(0) != 0 })
}

fn worktrees_of(host: &Host) -> checkouts::WorktreeStore {
    checkouts::WorktreeStore::new(host.ctx.db.clone(), tokio::runtime::Handle::current())
}

fn changes(host: &Host) -> Changes {
    Changes::new(host.app.clone())
}

/// A row as the object the API answers: the columns in camel case.
fn camel_row(r: &rusqlite::Row<'_>) -> rusqlite::Result<Value> {
    use rusqlite::types::ValueRef;
    let mut out = Map::new();
    for (i, name) in r.as_ref().column_names().enumerate() {
        let mut key = String::new();
        let mut up = false;
        for c in name.chars() {
            if c == '_' {
                up = true;
            } else {
                key.push(if up { c.to_ascii_uppercase() } else { c });
                up = false;
            }
        }
        let value = match r.get_ref(i)? {
            ValueRef::Null => Value::Null,
            ValueRef::Integer(n) => json!(n),
            ValueRef::Real(n) => json!(n),
            ValueRef::Text(t) => Value::from(String::from_utf8_lossy(t).into_owned()),
            ValueRef::Blob(_) => Value::Null,
        };
        out.insert(key, value);
    }
    Ok(Value::Object(out))
}

fn is_within(path: &str, folder: &str) -> bool {
    std::path::Path::new(path).starts_with(folder)
}

/// `projectPanesKey` (`shared/project-keys.ts`).
struct PaneKeys;

impl ProjectKeys for PaneKeys {
    fn project_panes_key(&self, project_dir: &str) -> String {
        let hash = project_dir.encode_utf16().fold(0i32, |h, c| i32::from(c).wrapping_add((h << 5).wrapping_sub(h)));
        let mut n = hash.unsigned_abs();
        let mut digits = Vec::new();
        loop {
            digits.push(char::from_digit(n % 36, 36).unwrap_or('0'));
            n /= 36;
            if n == 0 {
                break;
            }
        }
        format!("topics-project-panes-{}", digits.iter().rev().collect::<String>())
    }
}

struct Disk;

impl CheckoutFs for Disk {
    fn read_file(&self, path: &str) -> Option<String> {
        std::fs::read_to_string(path).ok()
    }
    fn is_dir(&self, path: &str) -> bool {
        std::path::Path::new(path).is_dir()
    }
}

struct SearchFiles;

impl TranscriptPorts for SearchFiles {
    fn read_transcript_jsonl(&self, path: &std::path::Path) -> Option<String> {
        std::fs::read_to_string(path).ok()
    }
}

struct Defaults<'a>(&'a Host);

impl DefaultsHost for Defaults<'_> {
    fn effort_tiers(&self) -> Vec<String> {
        ["low", "medium", "high", "xhigh", "max"].map(String::from).to_vec()
    }
    fn subagent_models(&self) -> Vec<String> {
        topics_server_shared::shared::subagent_models::SUBAGENT_MODELS.iter().map(|m| m.to_string()).collect()
    }
    fn task_subagent_model(&self) -> Option<String> {
        self.0.read(|db| Ok(app_settings::get_app_settings(db).task_subagent_model))?
    }
    fn write_project_defaults(&self, _project_id: &str, _defaults: &SessionDefaults) -> Result<(), String> {
        // Only the settings of a project write them (`server-projects`); a new chat never does.
        Err("the creation of a chat writes no project defaults".into())
    }
}

impl ArchiveHost for &Host {
    fn drop_evidence(&self, topic_id: &str) {
        crate::wire::worktrees::chat_archived(&self.app, topic_id);
    }
    fn topic_by_id(&self, id: &str) -> Option<Value> {
        Host::topic_by_id(self, id)
    }
    fn save_topic(&self, topic: &Value) -> Result<(), String> {
        Host::save_topic(self, topic);
        self.failure().map_or(Ok(()), |(_, why)| Err(why))
    }
    fn unread_count(&self, topic_id: &str) -> f64 {
        self.read(|db| store::unread_of(db, topic_id)).unwrap_or(0) as f64
    }
    fn save_unread(&self, topic_id: &str, last_read_at: &str, unread_count: u32) -> Result<(), String> {
        let mut entries = Map::new();
        entries.insert(topic_id.to_string(), json!({ "lastReadAt": last_read_at, "unreadCount": unread_count }));
        self.write(move |db| store::save_unread_entries(db, &entries)).ok_or_else(|| "unread not saved".to_string())
    }
    fn broadcast(&self, frame: Value) {
        Host::broadcast(self, frame);
    }
    fn purge_from_ui_state(&self, topic_id: &str) -> Result<(), String> {
        ui_state::purge_topic_from_ui_state(&Ports(self), topic_id)
    }
    fn restore_in_ui_state(&self, topic_id: &str) {
        ui_state::restore_topic_in_ui_state(&Ports(self), topic_id);
    }
    fn park_claude_session(&self, session_key: &str) {
        Ports(self).park_topic_session(session_key);
    }
    fn stop_processes(&self, topic_id: &str) {
        Ports(self).stop_topic_processes(topic_id);
    }
    fn stop_chat_processes(&self, topic_id: &str) {
        crate::wire::shared::stop_chat_processes(&self.app, topic_id);
    }
    fn record_retirement(&self, topic_id: &str, at: &str) {
        Ports(self).record_retirement(topic_id, at, self.retirement_reason);
    }
    fn clear_retirement(&self, topic_id: &str) {
        Ports(self).clear_retirement(topic_id);
    }
    /// Without the bridge no tool call waits for an answer in this process.
    fn cancel_pending_ask(&self, session_key: &str, reason: &str) {
        crate::wire::tasks::close_asked_session(&self.app, session_key, reason);
    }
    fn set_attention_closed(&self, topic_id: &str, archived: bool) {
        Ports(self).set_topic_closed(topic_id, archived);
    }
}

/// A live terminal tab (`getTerminalSessionById`).
fn stored_terminal(host: &Host, id: &str) -> Option<Value> {
    let Some(terminals) = host.app.services.find::<TerminalsHandle>() else {
        // An id the table does not know has no terminal whoever answers.
        let known = host.read(|db| db.query_row("SELECT 1 FROM terminal_sessions WHERE id = ?", [id], |_| Ok(())).optional()).flatten();
        if known.is_some() {
            host.not_wired("server-terminals::TerminalsHandle");
        }
        return None;
    };
    let found = terminals.0.get(id)?;
    Some(json!({
        "id": found.id, "name": found.name, "cwd": found.cwd, "sessionType": found.session_type,
        "topicId": found.topic_id, "claudeSessionId": found.claude_session_id,
    }))
}

/// The engine of a chat (`resolveProvider`). `None` for a chat routed through
/// Topics, whose rules are not asked from here, and when there is none.
pub(in crate::wire::chat_api) fn provider_for(app: &App, topic: Option<&Value>) -> Option<Arc<dyn Provider>> {
    if topic.is_some_and(|t| t["topicsRouting"] == true) {
        return None;
    }
    let registry = app.services.find::<Registry>()?;
    let name = topic.and_then(|t| t["provider"].as_str()).filter(|p| !p.is_empty());
    match name.map(|p| if p == "claude-code-team" { "claude-code" } else { p }) {
        Some(name) => registry.get(Some(name)),
        None => registry.default_provider(),
    }
    .ok()
}

fn header_map(req: &topics::Request) -> HeaderMap {
    req.headers.iter().filter_map(|(k, v)| Some((k.parse::<HeaderName>().ok()?, v.parse::<HeaderValue>().ok()?))).collect()
}

pub(in crate::wire::chat_api) struct Ports<'a>(pub &'a Host);

impl TopicsPorts for Ports<'_> {
    fn effective_policy(&self, topic: &Value) -> Option<&'static str> {
        self.0.read(|db| Ok(crate::wire::chat_api::effective_policy(db, topic))).flatten()
    }
    fn now_ms(&self) -> i64 {
        topics_server_core::js::now_ms()
    }
    fn new_uuid(&self) -> String {
        super::host::uuid_v4()
    }
    fn home_dir(&self) -> PathBuf {
        self.0.ctx.home.clone()
    }
    fn app_data_dir(&self) -> PathBuf {
        topics_server_core::dirs::app_data_dir()
    }
    fn server_cwd(&self) -> String {
        self.0.app.root.to_string_lossy().into_owned()
    }
    fn resolve_path(&self, path: &str) -> PathBuf {
        topics_server_core::paths::resolve(path)
    }
    fn broadcast(&self, frame: Value) {
        self.0.broadcast(frame);
    }

    fn topic_by_id(&self, id: &str) -> Option<Value> {
        self.0.topic_by_id(id)
    }
    fn topic_by_session_key(&self, session_key: &str) -> Option<Value> {
        self.0.topic_by_session_key(session_key)
    }
    fn load_topics(&self, archived: bool) -> Value {
        let filter = topic_rows::Filter { archived: Some(archived), list_shape: true };
        self.0.read(|db| topic_rows::load_topics(db, &Codec, filter)).map(|mut d| d["topics"].take()).unwrap_or_else(|| json!({}))
    }
    fn written_topics(&self, archived: bool) -> Option<WrittenTopics> {
        let side = |id: &str| shared_chat_fork::is_side_question_topic_id(id);
        let list = self.0.read(|db| topic_rows::list_topics_json(db, &Codec, archived, &side))??;
        Some(WrittenTopics { json: list.json, project_paths: list.project_paths })
    }
    fn count_topics(&self) -> i64 {
        self.0.read(topic_rows::count_topics).unwrap_or(0)
    }
    fn topic_ids_in_project(&self, project_path: &str) -> Vec<String> {
        self.0.read(|db| topic_rows::topic_ids_in_project(db, project_path)).unwrap_or_default()
    }
    fn slugify(&self, name: &str) -> String {
        utils::slugify(name)
    }
    fn save_topic(&self, topic: &Value) {
        self.0.save_topic(topic);
    }
    /// `save_single_topic` opens its own transaction, so a list is not atomic as in Bun.
    fn save_topics(&self, topics: &[Value]) {
        let topics = topics.to_vec();
        self.0.write(move |db| topics.iter().try_for_each(|topic| topic_rows::save_single_topic(db, topic)));
    }
    fn create_topic(&self, topic: &Value, tools: Option<&[String]>) {
        let topic = topic.clone();
        let tools = tools.map(<[String]>::to_vec);
        self.0.write(move |db| {
            // The limit goes in first: a topic is never visible without it.
            if let Some(tools) = &tools {
                let text = |k: &str| topic[k].as_str().unwrap_or_default();
                chat_tools::insert_chat_tools(db, text("sessionKey"), tools, text("createdAt"))?;
            }
            topic_rows::save_single_topic(db, &topic)
        });
    }
    fn create_adopted_topic(&self, topic: &Value, session: &AdoptedSession, messages: &[Value]) -> Result<(), String> {
        let (topic, session) = (topic.clone(), session.clone());
        let messages: Vec<Map<String, Value>> = messages.iter().filter_map(|m| m.as_object().cloned()).collect();
        let prompt = self.0.prompt().ok_or("not wired: server-prompt::PromptService")?;
        self.0
            .write(move |db| {
                topic_rows::save_single_topic(db, &topic)?;
                let transaction = db.unchecked_transaction()?;
                bind_session(&transaction, &session)?;
                let thread = prompt.thread(&transaction);
                if let Err(error) = thread.append_imported_messages(&session.session_key, &messages) {
                    transaction.rollback()?;
                    db.execute("DELETE FROM topics WHERE id = ?", [topic["id"].as_str().unwrap_or_default()])?;
                    return Ok(Err(error.to_string()));
                }
                transaction.commit()?;
                Ok(Ok(()))
            })
            .ok_or_else(|| "the database refused the write".to_string())?
    }
    fn bind_claude_session(&self, session: &AdoptedSession) {
        let session = session.clone();
        self.0.write(move |db| bind_session(db, &session));
    }
    fn drop_evidence(&self, id: &str) {
        crate::wire::worktrees::chat_archived(&self.0.app, id);
    }
    fn save_topics_and_unread(&self, topics: &[Value], unread: &[String], now: &str) {
        let (topics, unread, now) = (topics.to_vec(), unread.to_vec(), now.to_string());
        self.0.write(move |db| {
            topics.iter().try_for_each(|topic| topic_rows::save_single_topic(db, topic))?;
            let entries: Map<String, Value> = unread.iter().map(|id| (id.clone(), json!({ "lastReadAt": now, "unreadCount": 0 }))).collect();
            store::save_unread_entries(db, &entries)
        });
    }
    fn reorder_topics(&self, order: &[Value], now: &str) {
        let ids: Vec<String> = order.iter().filter_map(|v| v.as_str().map(str::to_string)).collect();
        let now = now.to_string();
        self.0.write(move |db| {
            let transaction = db.unchecked_transaction()?;
            for (position, id) in ids.iter().enumerate() {
                transaction.execute("UPDATE topics SET sort_order = ?, updated_at = ? WHERE id = ?", params![position as i64, now, id])?;
            }
            transaction.commit()
        });
    }
    fn archive_topic_fully(&self, id: &str) -> ArchiveOutcome {
        let now = iso_time(self.now_ms());
        match archive_topic::archive_topic_fully(&self.0, id, &now) {
            Ok(done) => ArchiveOutcome { topic: done.topic.unwrap_or(Value::Null), purge_error: done.purge_error },
            Err(why) => {
                self.0.fail(&why);
                ArchiveOutcome { topic: Value::Null, purge_error: Some(why) }
            }
        }
    }
    fn reopen_topic_fully(&self, id: &str) -> Option<Value> {
        let now = iso_time(self.now_ms());
        archive_topic::reopen_topic_fully(&self.0, id, &now).unwrap_or_else(|why| {
            self.0.fail(why);
            None
        })
    }
    fn rewrite_ui_state(&self, rewrite: &mut dyn FnMut(&str, &str) -> Option<String>) -> Result<Vec<UiStateRow>, String> {
        let rows: Vec<(String, String)> = self
            .0
            .read(|db| {
                db.prepare("SELECT key, value FROM ui_state")?
                    .query_map([], |r| Ok((r.get::<_, String>(0)?, r.get::<_, Option<String>>(1)?.unwrap_or_default())))?
                    .collect()
            })
            .ok_or("ui_state not read")?;
        let changed: Vec<(String, String, String)> = rows.into_iter().filter_map(|(key, value)| rewrite(&key, &value).map(|next| (key, value, next))).collect();
        if changed.is_empty() {
            return Ok(Vec::new());
        }
        self.0
            .write(move |db| {
                let transaction = db.unchecked_transaction()?;
                let max: i64 = transaction.query_row("SELECT COALESCE(MAX(server_seq), 0) FROM ui_state", [], |r| r.get(0))?;
                let mut out = Vec::new();
                for (key, seen, next) in changed {
                    let seq = max + out.len() as i64 + 1;
                    // A record that moved since it was read is left to its writer.
                    let done = transaction.execute(
                        "UPDATE ui_state SET value = ?, payload_version = 2, server_seq = ?, updated_at = datetime('now') WHERE key = ? AND value = ?",
                        params![next, seq, key, seen],
                    )?;
                    if done == 1 {
                        out.push(UiStateRow { key, value: next, server_seq: seq });
                    }
                }
                transaction.commit()?;
                Ok(out)
            })
            .ok_or_else(|| "ui_state not written".to_string())
    }
    fn ui_state_rows(&self) -> Result<Vec<(String, String)>, String> {
        self.0
            .read(|db| {
                db.prepare("SELECT key, value FROM ui_state")?
                    .query_map([], |r| Ok((r.get::<_, String>(0)?, r.get::<_, Option<String>>(1)?.unwrap_or_default())))?
                    .collect()
            })
            .ok_or_else(|| "ui_state not read".to_string())
    }
    fn ui_state_put(&self, key: &str, value: &str) -> Result<i64, String> {
        let (key, value) = (key.to_string(), value.to_string());
        self.0
            .write(move |db| {
                let transaction = db.unchecked_transaction()?;
                let seq: i64 = transaction.query_row("SELECT COALESCE(MAX(server_seq), 0) + 1 FROM ui_state", [], |r| r.get(0))?;
                transaction.execute(
                    "INSERT INTO ui_state (key, value, payload_version, server_seq, updated_at) VALUES (?, ?, 2, ?, datetime('now'))
                     ON CONFLICT(key) DO UPDATE SET value = excluded.value, payload_version = 2, server_seq = excluded.server_seq, updated_at = datetime('now')",
                    params![key, value, seq],
                )?;
                transaction.commit()?;
                Ok(seq)
            })
            .ok_or_else(|| "ui_state not written".to_string())
    }
    fn ui_state_delete(&self, key: &str) -> Result<(), String> {
        let key = key.to_string();
        self.0
            .write(move |db| db.execute("DELETE FROM ui_state WHERE key = ?", params![key]).map(|_| ()))
            .ok_or_else(|| "ui_state not written".to_string())
    }
    fn purge_topic_browser_state(&self, topic_id: &str) {
        let ids = vec![topic_id.to_string()];
        let app = self.0.app.clone();
        let runtime = tokio::runtime::Handle::current();
        self.0.write(move |db| {
            let engine = app.services.find::<ChromiumEngine>();
            let destroy = |context: &str| match &engine {
                Some(engine) => {
                    let (engine, context) = (engine.clone(), context.to_string());
                    // No such context is the common case, and nothing to say.
                    runtime.spawn(async move { drop(engine.destroy_context(&context).await) });
                }
                None => eprintln!("[topic-browser] context {context} not destroyed: not wired: server-browser::ChromiumEngine"),
            };
            topic_browser_teardown::purge_topic_browser_state(db, &ids, &|frame| app.ctx.events.publish(frame), &destroy);
            Ok(())
        });
    }
    fn load_unread(&self) -> Value {
        self.0.read(store::load_unread).map(Value::Object).unwrap_or_else(|| json!({}))
    }
    fn update_unread_count(&self, topic_id: &str) {
        let (id, now) = (topic_id.to_string(), self.now_ms());
        if let Some(count) = self.0.write(move |db| store::bump_unread(db, &id, now)) {
            self.0.broadcast(json!({ "type": "unread:updated", "topicId": topic_id, "unreadCount": count }));
        }
    }

    fn local_messages(&self, session_key: &str) -> Vec<Value> {
        self.0
            .thread(|t| t.load_active_thread(session_key, topics_server_prompt::thread::LoadOpts::default()))
            .unwrap_or_default()
            .into_iter()
            .map(Value::Object)
            .collect()
    }
    fn append_local_message(&self, session_key: &str, role: &str, content: &str) -> Value {
        let (key, role, content) = (session_key.to_string(), role.to_string(), content.to_string());
        self.0.thread_write(move |t| t.append_local_message(&key, &role, &content, &Author::default(), None, None)).map(Value::Object).unwrap_or(Value::Null)
    }
    fn thread_messages(&self, session_key: &str, limit: Option<i64>, offset: Option<i64>) -> (Vec<Value>, i64) {
        let number = |n: Option<i64>| n.map_or(f64::NAN, |n| n as f64);
        let Some(window) = self.0.thread(|t| {
            let mut window = t.load_thread_window(session_key, number(limit), number(offset))?;
            t.hydrate_message_bodies(&mut window.messages, true)?;
            Ok(window)
        }) else {
            return (Vec::new(), 0);
        };
        let provider = self.0.topic_by_session_key(session_key).and_then(|t| t["provider"].as_str().map(str::to_string));
        let messages = window
            .messages
            .into_iter()
            .map(|mut m| {
                // A partial goes out whole and the hydration does not rebuild its calls from the blocks.
                if m.get("partial").and_then(Value::as_bool) == Some(true) {
                    topics_server_prompt::thread::restore_tool_calls_from_blocks(&mut m);
                }
                let row = Value::Object(m);
                let quota = message_quota_pct(&self.0.app, &row, provider.as_deref());
                let mut lean = lean_tool_call::lean_message_for_wire(&row).into_owned();
                if let Some(pct) = quota {
                    lean["quotaPct"] = serde_json::json!(pct);
                }
                lean
            })
            .collect();
        (messages, window.total as i64)
    }
    fn message_session_key(&self, message_id: &str) -> Option<String> {
        self.0.thread(|t| t.get_message_session_key(message_id))?
    }
    fn message_by_id(&self, message_id: &str) -> Option<Value> {
        self.0.thread(|t| t.get_message_by_id(message_id))?.map(Value::Object)
    }
    fn lean_message(&self, message: Value) -> Value {
        lean_tool_call::lean_message_for_wire(&message).into_owned()
    }
    fn search_transcripts(&self, query: &Value, limit: &Value) -> Vec<Value> {
        let text = topics::js::to_string(query);
        let limit = limit.as_f64().unwrap_or(20.0);
        let data = self.app_data_dir();
        let roots = utils::Roots::new(
            &self.0.ctx.data_dir,
            self.0.ctx.data_dir.join("context"),
            data,
            topics_server_core::dirs::topics_home(),
            self.0.ctx.home.clone(),
            std::env::var_os("SESSIONS_DIR").map(PathBuf::from),
        );
        self.0.read(|db| store::search_transcripts(db, &Codec, &SearchFiles, &roots, &text, limit)).unwrap_or_default()
    }
    fn readable_answers(&self, content: &str) -> String {
        shared_open_questions::readable_answers(content)
    }
    fn topic_previews(&self, archived: bool) -> Value {
        let parse = |text: &str| topics_server_chat::turn::js_values::date_parse(text).unwrap_or(0);
        self.0
            .read(|db| previews::topic_previews(db, archived, &shared_open_questions::readable_answers, &parse))
            .unwrap_or_else(|| json!({}))
    }

    fn active_stream_keys(&self) -> Vec<String> {
        let Some(prompt) = self.0.prompt() else { return Vec::new() };
        let keys: Vec<String> = self
            .0
            .read(|db| db.prepare("SELECT session_key FROM topics")?.query_map([], |r| r.get::<_, Option<String>>(0))?.filter_map(Result::transpose).collect())
            .unwrap_or_default();
        let streams = prompt.streams();
        keys.into_iter().filter(|key| streams.is_streaming(key).is_some()).collect()
    }
    fn pending_input_since(&self, topic: &Value) -> Option<i64> {
        provider_for(&self.0.app, Some(topic))?.pending_input_since(topic["sessionKey"].as_str()?)
    }
    /// The longer of the two waits for a person (`humanHoldAgeMs`).
    fn human_hold_age_ms(&self, session_key: &str) -> Option<i64> {
        let now = self.now_ms();
        let asked = self.0.app.services.find::<AskUserBridge>().and_then(|b| b.pending_ask_age_ms(session_key, Some(now)));
        let permission = self.0.app.services.find::<PermissionBridge>().and_then(|b| b.pending_age_ms(session_key, now));
        asked.max(permission.filter(|age| *age < PERMISSION_TTL_MS))
    }
    fn latest_row_body(&self, db: &Connection, session_key: &str) -> Option<(Option<String>, Option<String>)> {
        let sql = "SELECT tool_calls, blocks FROM messages WHERE session_key = ? ORDER BY sort_order DESC LIMIT 1";
        let decode = |v: rusqlite::types::Value| topics_server_db::decode_col(&v).ok().flatten();
        db.query_row(sql, [session_key], |r| Ok((decode(r.get(0)?), decode(r.get(1)?)))).optional().ok().flatten()
    }
    fn waiting_ask_started_at(&self, tool_calls: Option<String>, blocks: Option<String>, now: i64) -> Option<i64> {
        waiting_ask::waiting_ask_started_at(tool_calls.as_deref(), blocks.as_deref(), Some(now as f64), false).map(|at| at as i64)
    }
    fn with_background_work(&self, sessions: Vec<Value>) -> Vec<Value> {
        let topic_of = |key: &str| {
            let topic = self.0.topic_by_session_key(key)?;
            Some((topic["id"].as_str()?.to_string(), topic["sessionKey"].as_str().map(str::to_string)))
        };
        let commands = crate::wire::fleet::processes::running_commands(&self.0.app);
        if commands.is_none() {
            self.0.skipped("server-fleet::Commands (the background line does not name commands)");
        }
        let commands = commands.as_ref().map(|c| c as &dyn CommandWork);
        crate::wire::chat_api::background_work::with_background_work(&self.0.app, sessions, &topic_of, commands)
    }
    fn command_services(&self) -> Value {
        crate::wire::fleet::processes::command_services(&self.0.app).unwrap_or_else(|| {
            self.0.skipped("server-fleet::command_services");
            json!([])
        })
    }
    fn is_side_question_topic(&self, id: &str) -> bool {
        shared_chat_fork::is_side_question_topic_id(id)
    }

    fn provider_name(&self, topic: &Value) -> Result<String, String> {
        match topic["provider"].as_str().filter(|p| !p.is_empty()) {
            Some(name) => Ok(name.to_string()),
            None => self
                .declared_provider_name(None, true)
                .ok_or_else(|| "not wired: server-providers::default_provider".to_string()),
        }
    }
    fn declared_provider_name(&self, name: Option<&str>, with_default: bool) -> Option<String> {
        let default = if with_default {
            let found = self.0.app.services.find::<Registry>();
            if found.is_none() && name.is_none() {
                self.0.skipped("server-providers::default_provider");
            }
            found.and_then(|r| r.default_name())
        } else {
            None
        };
        command_routing::declared_provider_name(name, default.as_deref())
    }
    fn apply_session_defaults(&self, mut asked: Value, project_path: Option<&str>) -> Value {
        let request: NewTopicChoice = serde_json::from_value(asked.clone()).unwrap_or_default();
        let layers = self.0.read(|db| {
            let app = app_settings::get_app_settings(db);
            let app = SessionDefaults {
                provider: app.session_default_provider,
                model: app.session_default_model,
                effort: app.session_default_effort,
                fast: app.session_default_fast,
                subagent_model: app.task_subagent_model,
            };
            Ok((session_defaults::project_session_defaults_for_path(db, project_path), app))
        });
        let Some((project, app)) = layers else { return asked };
        let defaults = resolve_session_defaults(&[project.as_ref(), Some(&app)]);
        let born = session_defaults::apply_session_defaults_to_new_topic(&request, &defaults, &Defaults(self.0));
        for (key, value) in [("provider", json!(born.provider)), ("model", json!(born.model)), ("effort", json!(born.effort)), ("fast", json!(born.fast))] {
            asked[key] = value;
        }
        asked
    }
    fn requested_chat_tools(&self, tools: Option<&Value>) -> Result<Option<Vec<String>>, ()> {
        chat_tools::requested_chat_tools(tools)
    }
    fn send_initial_message(&self, session_key: &str, content: &str) {
        // Through the chat route, as Bun does, without holding the creation.
        let (app, session_key) = (self.0.app.clone(), session_key.to_string());
        let body = json!({ "sessionKey": session_key, "messages": [{ "role": "user", "content": content }] }).to_string();
        tokio::runtime::Handle::current().spawn(async move {
            match crate::wire::chat::route::post(&app, "/api/chat", body).await {
                Ok(response) if response.status().is_success() => {
                    if let Err(error) = crate::wire::chat::route::drain(response.into_body()).await {
                        eprintln!("[topics] initial message of {session_key}: {error}");
                    }
                }
                Ok(response) => eprintln!("[topics] initial message of {session_key} refused by the chat route: {}", response.status().as_u16()),
                Err(error) => eprintln!("[topics] initial message of {session_key}: {error}"),
            }
        });
    }
    fn respawn_after_config_change(&self, topic: &Value, autonomy_before: &Value, model_before: &Value, effort_changed: bool) {
        respawn::after_config_change(self.0, topic, autonomy_before, model_before, effort_changed);
    }

    fn is_interface_request(&self, req: &topics::Request) -> bool {
        req.header("x-topics-action-origin") == Some("interface") && !self.0.agent_auth_ok(|h| req.header(h).map(str::to_string))
    }
    fn is_verified_person(&self, req: &topics::Request) -> bool {
        let person = Person::new(&self.0.app, &self.0.ctx);
        person.verified(&req.method, &req.path, &header_map(req), req.body.as_bytes())
    }
    fn person_only_body(&self, what: &str) -> Value {
        crate::wire::chat_around::person::Person::only_body(what)
    }
    fn client_project_path_refused(&self, req: &topics::Request, path: &str) -> bool {
        if self.0.ctx.caller.device.is_none() || self.0.agent_auth_ok(|h| req.header(h).map(str::to_string)) {
            return false;
        }
        let canonical = self.canonical_project_path(path);
        !self.projects().iter().any(|p| !p.path.is_empty() && is_within(&canonical, &p.path))
    }
    fn client_project_path_error(&self) -> &str {
        "path must be inside a known project"
    }
    fn is_global_orchestrator_topic(&self, topic_id: &str) -> bool {
        self.0.is_global_orchestrator_topic(topic_id)
    }
    fn is_global_orchestrator_session(&self, session_key: &str) -> bool {
        self.0.is_global_orchestrator_session(session_key)
    }
    fn is_eligible_orchestrator_session(&self, session_key: &str) -> bool {
        self.0.is_eligible_orchestrator_session(session_key)
    }
    fn present_orchestrator_topic(&self, topic: Value) -> Value {
        let original = topic.clone();
        self.0.read(|db| Ok(topics_server_chat::checks::global_orchestrator_session::present_global_orchestrator_topic(db, topic))).unwrap_or(original)
    }

    fn canonical_project_path(&self, path: &str) -> String {
        canonical_project_path::canonical_project_path(path, &self.0.ctx.home.to_string_lossy())
    }
    fn projects(&self) -> Vec<ProjectRow> {
        self.0.read(|db| db.prepare("SELECT * FROM projects")?.query_map([], project_row)?.collect()).unwrap_or_default()
    }
    fn project_by_path(&self, path: &str) -> Option<ProjectRow> {
        self.0.read(|db| db.query_row("SELECT * FROM projects WHERE path = ?", [path], project_row).optional())?
    }
    fn canonical_project_of(&self, dir: &str) -> Option<ProjectRow> {
        let canonical = self.canonical_project_path(dir);
        self.projects()
            .into_iter()
            .filter(|p| !p.path.is_empty() && !p.archived && is_within(&canonical, &p.path))
            .max_by_key(|p| p.path.len())
    }
    fn match_project_ref_all(&self, reference: &str, candidates: &[(String, Option<String>, Option<String>)]) -> Vec<String> {
        let candidates: Vec<ProjectRefCandidate> =
            candidates.iter().map(|(path, name, slug)| ProjectRefCandidate { path: path.clone(), name: name.clone(), slug: slug.clone() }).collect();
        project_ref::match_project_ref_all(reference, &candidates, utils::slugify)
    }
    fn project_id_for_path(&self, path: &str) -> String {
        topics_server_tasks::pure::board_base::project_id_for_path(path)
    }
    fn detect_project_path(&self, messages: &[Value]) -> Option<String> {
        let messages: Vec<detect_project_path::Message> = messages
            .iter()
            .map(|m| detect_project_path::Message { role: m["role"].as_str().unwrap_or_default().into(), content: m["content"].as_str().unwrap_or_default().into() })
            .collect();
        detect_project_path::detect_project_path(&messages, &RealFs, &self.0.ctx.home.to_string_lossy())
    }
    fn worktree(&self, id: &str) -> Option<Value> {
        self.0.read(|db| db.query_row("SELECT * FROM worktrees WHERE id = ?", [id], camel_row).optional())?
    }
    fn worktree_by_abs_path(&self, abs_path: &str) -> Option<Value> {
        self.0.read(|db| db.query_row("SELECT * FROM worktrees WHERE abs_path = ?", [abs_path], camel_row).optional())?
    }
    fn worktree_names(&self, project_id: &str) -> Vec<String> {
        self.0.read(|db| db.prepare("SELECT name FROM worktrees WHERE project_id = ?")?.query_map([project_id], |r| r.get(0))?.collect()).unwrap_or_default()
    }
    /// A checkout somebody else made: the row only says where it is.
    fn create_worktree(&self, row: NewWorktree) -> String {
        let new = checkouts::NewWorktree {
            project_id: row.project_id,
            name: row.name,
            base_ref: row.branch.clone(),
            branch_name: row.branch,
            mode: Mode::Reuse,
            abs_path: row.abs_path,
            source: Some(row.source),
            session_ref: row.session_ref.flatten(),
        };
        match worktrees_of(self.0).create(new) {
            Ok(made) => made.id,
            Err(error) => {
                self.0.fail(error);
                String::new()
            }
        }
    }
    fn set_worktree_ready(&self, id: &str) {
        let patch = checkouts::WorktreePatch { status: Some("ready"), ..Default::default() };
        if let Err(error) = worktrees_of(self.0).update(id, patch) {
            self.0.fail(error);
        }
    }
    fn owner_marker(&self, abs_path: &str) -> Option<OwnerMarker> {
        let marker = read_owner_marker(Path::new(abs_path))?;
        let session = marker.session.and_then(|s| s.transcript.or(Some(s.id)));
        Some(OwnerMarker { creator: marker.creator.unwrap_or_default(), session_ref: session })
    }
    fn is_inside_worktree_root(&self, abs_path: &str) -> bool {
        let Some(env) = self.0.app.services.find::<topics_server_projects::Env>() else {
            // In doubt a folder nobody registered is not adopted.
            self.0.not_wired("server-projects::Env");
            return true;
        };
        let root = self.0.read(|db| Ok(topics_server_projects::worktree_root(&env, db)));
        root.is_none_or(|root| paths::is_inside(Path::new(abs_path), Path::new(&root)))
    }
    fn worktree_roots_for(&self, topic_paths: &[String], known: &[String]) -> Value {
        json!(worktree_roots_for(topic_paths, &known.iter().cloned().collect()))
    }
    fn registered_projects(&self) -> Vec<(String, bool)> {
        let found = self.0.read(|db| Ok(project_store::list(db, None))).and_then(|listed| listed.ok());
        found
            .unwrap_or_default()
            .into_iter()
            .map(|p| (p.path, p.parent_id.is_none() || p.merge_mode == MergeMode::Separa))
            .collect()
    }
    /// The manager brings a checkout back; nobody builds one in this process yet.
    fn restore_archived_worktree(&self, id: &str) -> Result<(), String> {
        match self.0.app.services.find::<WorktreeManager>() {
            Some(manager) => manager.restore_archived(id).map_err(|e| e.to_string()),
            None => {
                self.0.not_wired("server-worktrees::WorktreeManager");
                Err("not wired: server-worktrees::WorktreeManager".into())
            }
        }
    }
    fn list_topic_in_project(&self, topic: &mut Value, gesture: bool) -> bool {
        // `listForProjectGesture` / `listIfOnlyProjectChat` (`server/lib/project-listing.ts`).
        let project = topic["projectPath"].as_str().unwrap_or_default().to_string();
        // Read before the database is taken: a topic is read through a connection of its own.
        let others: Vec<Value> = if gesture { Vec::new() } else { self.topic_ids_in_project(&project).iter().filter_map(|id| self.topic_by_id(id)).collect() };
        let mut marked = topic.clone();
        let listed = self.0.read(|db| Ok(mark_listed(db, &Snapshot(others), &mut marked, gesture))).unwrap_or(false);
        if listed {
            *topic = marked;
        }
        listed
    }
    fn move_topic_pane_to_project(&self, topic_id: &str, browser_context: &str, project: &str) {
        let (topic, context, project) = (topic_id.to_string(), browser_context.to_string(), project.to_string());
        let now = self.now_ms();
        let frames = self.0.write(move |db| {
            let mut frames = Vec::new();
            let moved = relocate_pane::move_topic_to_project(db, &PaneKeys, &mut |frame| frames.push(frame), &topic, &[context], &project, now);
            // As in Bun, a layout that cannot be rewritten does not undo the binding.
            if let Err(error) = moved {
                eprintln!("[relocate] {topic}: {error}");
            }
            Ok(frames)
        });
        for frame in frames.into_iter().flatten() {
            self.0.broadcast(frame);
        }
    }
    fn move_terminal_pane_to_project(&self, terminal: &Value, project: &str) -> (String, String) {
        let text = |name: &str| terminal[name].as_str().unwrap_or_default().to_string();
        let (id, name, project, now) = (text("id"), text("name"), project.to_string(), self.now_ms());
        let moved = self.0.write(move |db| {
            let mut frames = Vec::new();
            let moved = relocate_pane::move_terminal_pane_to_project(db, &PaneKeys, &mut |frame| frames.push(frame), &id, Some(&name), &project, now);
            Ok(moved.map(|keys| (keys, frames)).map_err(|e| e.to_string()))
        });
        match moved {
            Some(Ok((keys, frames))) => {
                for frame in frames {
                    self.0.broadcast(frame);
                }
                keys
            }
            Some(Err(error)) => {
                self.0.fail(error);
                (String::new(), String::new())
            }
            None => (String::new(), String::new()),
        }
    }
    fn terminal_session(&self, id: &str) -> Option<Value> {
        stored_terminal(self.0, id)
    }

    /// Fire and forget, as in Bun: a ref that stays does not fail an archive.
    fn drop_turn_checkpoints(&self, project: &str, session_key: &str) {
        let (project, session) = (project.to_string(), session_key.to_string());
        std::thread::spawn(move || topics_server_projects::drop_turn_checkpoints(&project, &session));
    }
    /// The commands and the preview of the chat (`stopTopicProcessesAndPreview`).
    fn stop_topic_processes(&self, topic_id: &str) {
        match self.0.app.services.find::<ChatWiring>() {
            Some(chats) => chats.stop_topic_processes_and_preview(topic_id),
            None => self.0.skipped("server-review::ChatPreviewWiring"),
        }
    }
    fn stop_session_processes(&self, session_key: &str) {
        crate::wire::shared::stop_session_processes(&self.0.app, session_key);
    }
    /// `parkTopicSession`: the tracked session goes dormant, no process is touched.
    fn park_topic_session(&self, session_key: &str) {
        let Some(tracker) = self.0.app.services.find::<Tracker>() else { return self.0.skipped("server-claude-code::Tracker") };
        if let Some(state) = SessionTracker::get_session_by_key(&*tracker, session_key).filter(|s| !s.claude_session_id.is_empty()) {
            SessionTracker::note_dormant(&*tracker, &state.claude_session_id, None);
        }
    }
    fn record_retirement(&self, topic_id: &str, at: &str, why: &str) {
        let (topic, at, why) = (topic_id.to_string(), at.to_string(), why.to_string());
        self.0.write(move |db| {
            if let Err(error) = retirement::record_retirement(db, "topic", &topic, Some(&at), Some(&why)) {
                eprintln!("[retirement] {topic}: {error}");
            }
            Ok(())
        });
    }
    fn clear_retirement(&self, topic_id: &str) {
        let topic = topic_id.to_string();
        self.0.write(move |db| {
            if let Err(error) = retirement::clear_retirement(db, "topic", &topic) {
                eprintln!("[retirement] {topic}: {error}");
            }
            Ok(())
        });
    }
    fn set_topic_closed(&self, topic_id: &str, closed: bool) {
        let Some(store) = self.0.app.services.find::<Mutex<AttentionStore>>() else { return self.0.skipped("server-attention::AttentionStore") };
        store.lock().unwrap_or_else(PoisonError::into_inner).set_closed(&topic_subject(topic_id), Some(closed), None, None);
    }

    fn parse_transcript_facts(&self, text: &str) -> TranscriptFacts {
        let facts = topics_server_claude_code::session::external::parse_transcript_facts(text);
        TranscriptFacts { cwd: facts.cwd, branch: facts.branch, permission_mode: facts.permission_mode }
    }
    fn parse_transcript_messages(&self, text: &str) -> Vec<Value> {
        topics_server_mcp::transcript::parse_claude_transcript(text)
    }
    fn resolve_adopted_checkout(&self, cwd: &str) -> AdoptedCheckout {
        let found = adopted_checkout::resolve_adopted_checkout(cwd, &Disk);
        AdoptedCheckout { project_dir: found.project_dir, worktree_dir: found.worktree_dir, worktree_name: found.worktree_name }
    }
    fn autonomy_for_permission_mode(&self, mode: Option<&str>) -> Option<String> {
        autonomy_mode::autonomy_for_permission_mode(mode).map(str::to_string)
    }
    fn resumable_claude_sessions(&self, project: &str, owned: &HashSet<String>, before: Option<&str>) -> Value {
        use topics_server_claude_code::ports::session as tracker;
        use topics_server_claude_code::session::resumable;
        /// The page of resumable sessions asks only for the folder name of a project.
        struct Names;
        impl tracker::Transcripts for Names {
            fn read_tail_window(&self, _path: &str, _from: u64, _size: u64) -> Result<tracker::TailWindow, topics_server_claude_code::api::Error> {
                Ok(tracker::TailWindow { lines: Vec::new(), consumed_bytes: 0, held_bytes: 0 })
            }
            fn note_big_tail_read(&self, _path: &str, _held_bytes: u64) {}
            fn find_fork_continuation(&self, _: &str, _: u64, _: &dyn Fn(&str) -> bool, _: &dyn Fn(&str, f64) -> bool) -> Result<tracker::ForkResult, topics_server_claude_code::api::Error> {
                Ok(tracker::ForkResult::default())
            }
            fn parse_transcript_delta(&self, _text: &str, _parent_id: Option<&str>) -> tracker::Delta {
                tracker::Delta::default()
            }
            fn claude_project_dir_name(&self, cwd: &str) -> String {
                topics_server_chat::external::claude_transcript_path::claude_project_dir_name(cwd)
            }
        }
        let home = self.0.ctx.home.to_string_lossy().into_owned();
        let mut options = resumable::ListOptions::new(&home, project, owned, &Names);
        options.before = before;
        serde_json::to_value(resumable::list_resumable_claude_sessions(&options)).unwrap_or(Value::Null)
    }

    fn is_valid_slash_command_name(&self, name: &str) -> bool {
        slash_command_source::is_valid_slash_command_name(name)
    }
    fn slash_command_source(&self, name: &str, cwd: &str) -> Option<Value> {
        let home = self.0.ctx.home.to_string_lossy();
        let found = slash_command_source::read_slash_command_source(name, &home, cwd, None)?;
        serde_json::to_value(found).ok()
    }
    fn slash_menu_entries(&self, provider: Option<&str>, session_key: Option<&str>, project_path: Option<&str>, cwd: &str) -> Value {
        slash::entries(provider, session_key, project_path, cwd, self.0.ctx.home.to_string_lossy().into_owned())
    }
    fn task_for_topic(&self, topic_id: &str) -> Option<Value> {
        self.0.read(|db| db.query_row("SELECT * FROM tasks WHERE assigned_topic_id = ? LIMIT 1", [topic_id], camel_row).optional())?
    }
    fn topic_changes(&self, inputs: &TopicChangeInputs) -> Value {
        changes(self.0).summary(inputs.cwd.as_deref(), &inputs.messages, inputs.anchors.as_ref())
    }
    fn resolve_change_target(&self, inputs: &TopicChangeInputs) -> Option<DiffTarget> {
        changes(self.0).target(inputs.cwd.as_deref(), &inputs.messages, inputs.anchors.as_ref()).map(DiffTarget)
    }
    fn diff_stat(&self, target: &DiffTarget) -> Vec<Value> {
        changes(self.0).stat(&target.0)
    }
    fn diff_file_patch(&self, target: &DiffTarget, file: &str, full_context: bool, original: Option<&str>) -> Option<Value> {
        changes(self.0).file_patch(&target.0, file, full_context, original)
    }
    fn diff_bundle(&self, target: &DiffTarget) -> (Value, Value) {
        changes(self.0).bundle(&target.0)
    }
    fn serve_diff_blob(&self, target: &DiffTarget, file: &str, blob: &str) -> (u16, Vec<(String, String)>, Vec<u8>) {
        changes(self.0).blob(&target.0, file, blob)
    }
    fn can_start_chat_preview(&self) -> bool {
        true
    }
    fn start_chat_preview(&self, topic_id: &str) {
        let Some(chats) = self.0.app.services.find::<ChatWiring>() else { return self.0.not_wired("server-review::ChatPreviewWiring") };
        let topic = topic_id.to_string();
        tokio::runtime::Handle::current().spawn(async move { chats.ensure_chat_preview(&topic).await });
    }
}

fn bind_session(db: &Connection, session: &AdoptedSession) -> rusqlite::Result<()> {
    db.execute(
        "INSERT INTO claude_code_sessions (session_key, claude_session_id, created_at, updated_at, jsonl_path, import_offset) VALUES (?1, ?2, ?3, ?3, ?4, ?5) \
         ON CONFLICT(session_key) DO UPDATE SET claude_session_id = ?2, updated_at = ?3, jsonl_path = ?4, import_offset = ?5",
        params![session.session_key, session.claude_session_id, session.now, session.jsonl_path, session.import_offset],
    )?;
    Ok(())
}


/// The chats of one project, read once.
struct Snapshot(Vec<Value>);

impl topics_server_chat_around::ports::ProjectTopics for Snapshot {
    fn topic_ids_in_project(&self, _project_path: &str) -> Vec<String> {
        self.0.iter().filter_map(|t| t["id"].as_str().map(str::to_string)).collect()
    }
    fn topic_by_id(&self, id: &str) -> Option<Value> {
        self.0.iter().find(|t| t["id"] == id).cloned()
    }
}

/// An unlisted chat already in the project does not hold its row: it does not count.
fn mark_listed(db: &topics_server_core::rusqlite::Connection, others: &Snapshot, topic: &mut Value, gesture: bool) -> bool {
    use topics_server_chat_around::project_listing::{list_for_project_gesture, list_if_only_project_chat};
    if gesture {
        list_for_project_gesture(db, topic)
    } else {
        list_if_only_project_chat(db, others, topic)
    }
}

#[cfg(test)]
mod purge_tests {
    use crate::wire::switch_on_tests::{ask, built};
    use serde_json::{json, Value};

    /// Archiving a chat takes it out of what the windows remember as open.
    #[tokio::test(flavor = "multi_thread")]
    async fn an_archived_chat_leaves_the_saved_tabs() {
        let (_at, app) = built("purge").await;
        app.ctx
            .db
            .write(|db| db.execute(r#"INSERT INTO ui_state (key, value, updated_at) VALUES ('tabs', '{"openChatTopicIds":["t","other"],"activeChatTopicId":"t"}', 'x')"#, []).map(drop))
            .await
            .unwrap();
        let (status, body) = ask(&app, "DELETE", "/api/topics/t", json!({ "archived": true }), false).await;
        assert_eq!(status, 200, "{body}");
        let kept: String = app.ctx.db.read_blocking(|db| db.query_row("SELECT value FROM ui_state WHERE key = 'tabs'", [], |r| r.get(0))).unwrap();
        let kept: Value = serde_json::from_str(&kept).unwrap();
        assert_eq!((&kept["openChatTopicIds"], kept.get("activeChatTopicId")), (&json!(["other"]), None), "{kept}");
    }
}
