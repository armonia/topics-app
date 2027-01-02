//! `IntakePort`: the request up to the provider call.

use topics_server_shared::server::mention_facts::{self, MentionChat, MentionWriter};
use std::sync::Arc;
use std::time::Duration;

use serde_json::{json, Value};
use topics_server_browser::socket::PaneHub;
use topics_server_chat::api::TurnSource;
use topics_server_chat::resume::question_outlives_asker;
use topics_server_chat_around::answer_relay::AnswerRelay;
use topics_server_shared::server::ask_user_bridge::AskUserBridge;
use topics_server_shared::server::slash_command_source::is_known_slash_command;
use topics_server_shared::server::subagent_store;
use topics_server_chat::external::chat_turn_origin::{self, ChatOrigin, ChatTurnInput};
use topics_server_chat_api::api::{next_of, TurnMessage};
use topics_server_chat_api::intake::TurnScope;
use topics_server_chat_api::ports::{HttpReply, IntakePort, ProviderInfo, ResolveError, SubagentOfChat, TurnLedger};
use topics_server_chat_around::crashed_turn_notice::{self, CrashedTurnRow};
use topics_server_chat_around::channel_recall::{ChannelRecall, RecallTarget};
use topics_server_chat_around::control_tools;
use topics_server_chat_around::user_row_marks;
use topics_server_core::js::now_ms;
use topics_server_db::auto_model;
use topics_server_native_agent::access::{newest_claude_id, Access};
use topics_server_native_agent::host::facts;
use topics_server_core::rusqlite::{params, OptionalExtension};
use topics_server_prompt::{adapt_envelope, inline_scope, AdaptOptions, CeilingOutcome, ContextEnvelope, InlineSlot};
use topics_server_providers::registry::resolve::{resolve_topic_provider, RegistryLookup, ResolveError as RouteError, TopicChoice};
use topics_server_providers::registry::snapshot::SnapshotManager;
use topics_server_providers::{Capability, ChatMessage, CompletionOptions, ContextStrategy, Provider};
use topics_server_metering::machine::session_token::{claimed_session_key, session_proof, SessionProof, SESSION_KEY_HEADER, SESSION_TOKEN_HEADER};
use topics_server_shared::server::{message_route, quiet_mode, resend_count};
use topics_server_system_around::security::identities;
use topics_server_system_around::security::ports::Orgs;

use super::{around, background};
use super::ports::{lock, skipped, Ports};
use super::stream::Columns;
use crate::wire::chat_api::approvals::relay;

pub(super) fn info(provider: &Arc<dyn Provider>) -> ProviderInfo {
    ProviderInfo {
        name: provider.name().to_string(),
        connected: provider.connected(),
        streaming: provider.capabilities().contains(&Capability::Streaming),
        can_reattach: provider.reattaches(),
        can_adopt_woken: provider.adopts_woken_turns(),
        default_model: provider.default_model(),
        // `streamHTTP` exists on these two adapters alone, as in Bun.
        has_stream_http: passthrough(provider.name()),
    }
}

/// `isPassthroughProvider`: the SDK adapters, which run no tools of their own.
pub(super) fn passthrough(provider: &str) -> bool {
    matches!(provider, "claude" | "openai")
}

/// `provenSessionKey`: the session whose token the request carries.
pub(crate) fn proven_session(header: impl Fn(&str) -> Option<String>) -> Option<String> {
    let key = claimed_session_key(header(SESSION_KEY_HEADER).as_deref())?;
    let proof = session_proof(header(SESSION_TOKEN_HEADER).as_deref(), &topics_server_core::dirs::topics_home(), &key);
    matches!(proof, Ok(SessionProof::Valid)).then_some(key)
}

impl Ports {
    /// Is the shared context of this conversation still in its system prompt? Not
    /// after a restart, nor once the engine has let an idle session go.
    pub(super) fn holds_shared_context(&self, provider: &str, key: &str) -> bool {
        if self.inline_dedup_off() {
            return false;
        }
        let scope = self.inline_scope(self.claude_session_id(key).as_deref(), self.compaction_count(key), self.context_epoch(provider, key));
        self.prompt.inline_sent.pinned(key, &scope).is_some()
    }
}

struct ActingPerson(Option<String>);

impl Orgs for ActingPerson {
    fn acting_person_id(&self, _device_id: Option<&str>) -> Option<String> {
        self.0.clone()
    }
}

fn object(value: Value) -> serde_json::Map<String, Value> {
    match value {
        Value::Object(map) => map,
        _ => serde_json::Map::new(),
    }
}

impl Ports {
    /// `automaticTurnModel` of `chat-provider.ts` (MSEL-15): nobody named a model
    /// for this turn and the native engine serves it, so the engine picks one.
    pub(super) fn automatic_turn_model(&self, scope: &mut TurnScope) {
        if scope.override_model.is_some() || scope.topic_provider.name != "topics" {
            return;
        }
        let Some(mut topic) = scope.matched_topic.clone() else { return };
        let Some(id) = topic["id"].as_str().map(str::to_string) else { return };
        if facts::settings(&self.app.ctx.db).model().is_some() {
            // A default chosen by hand replaces what Automatic had decided.
            if topic.as_object_mut().and_then(|t| t.shift_remove("autoModel")).is_some() {
                self.db("forget automatic model", |db| Ok(auto_model::keep_model(db, &id, None).map_err(|e| eprintln!("[chat] forget automatic model: {e}"))));
                self.broadcast_all(json!({ "type": "topic:updated", "topic": topic }));
                scope.matched_topic = Some(topic);
            }
            return;
        }
        let settings = std::fs::read_to_string(topics_server_core::dirs::app_data_dir().join("agent-engine.json"));
        let limits = auto_model::parse_thresholds(&settings.ok().and_then(|raw| serde_json::from_str(&raw).ok()).unwrap_or(Value::Null));
        let (key, may_climb) = (scope.session_key.clone(), !scope.adotta_turno_vivo);
        // The engine's own catalog; the process-wide one is not installed on every boot path.
        let access = self.app.services.find::<Access>();
        let newest = |family: &str| access.as_ref().map_or_else(|| newest_claude_id(family), |a| a.catalog.newest_claude_id(family));
        let chosen = self.db("automatic model", |db| Ok(auto_model::automatic_model(db, (&id, &key), may_climb, limits, newest)));
        let (model, climbed) = match chosen {
            Some(Ok(chosen)) => chosen,
            Some(Err(error)) => return eprintln!("[chat] automatic model: {error}"),
            None => return,
        };
        if climbed {
            topic["autoModel"] = Value::from(model.as_str());
            self.broadcast_all(json!({ "type": "topic:updated", "topic": topic }));
            println!("[Chat] {key}: Automatic moved this chat up to {model}");
            scope.matched_topic = Some(topic);
        }
        scope.spawned_model = Some(model.clone());
        scope.override_model = Some(model);
    }
}

impl IntakePort for Ports {
    fn effective_policy(&self, topic: &Value) -> Option<&'static str> {
        self.db("permission policy", |db| Ok(crate::wire::chat_api::effective_policy(db, topic)))?
    }

    fn reopen_if_auto_archived(&self, topic: &Value) -> Option<Value> {
        around::reopen_auto_archived(self, topic["id"].as_str()?)
    }

    fn is_internal(&self) -> bool {
        self.internal
    }

    fn agent_auth_ok(&self) -> bool {
        self.host().agent_auth_ok(|name| self.header(name))
    }

    fn proven_session_key(&self) -> Option<String> {
        proven_session(|name| self.header(name))
    }

    fn sender_of_request(&self, to_session: &str, declared: Option<&Value>, sent_by_agent: bool, channel: Option<&Value>) -> Value {
        let proven = self.proven_session_key();
        let channel = channel.and_then(identities::parse_sender).map(|s| {
            message_route::channel_party(&s.channel, &identities::normalize_external_id(&s.channel, &s.id), &s.name)
        });
        let asked = message_route::Asked { declared, proven: proven.as_deref(), sent_by_agent, channel };
        let turn_of = |key: &str| self.prompt.streams().is_streaming(key).map(|s| s.message_id.clone());
        self.db("who sent the message", |db| message_route::sender_of_request(db, &turn_of, asked, to_session)).unwrap_or_else(|| json!({}))
    }

    fn request_identity(&self) -> Value {
        // The access gate already judged the request: nothing narrows it here.
        Value::Null
    }

    fn told_with_mentions(&self, text: &str, writer: &MentionWriter, topic: Option<&Value>) -> String {
        self.db("mention note", |db| Ok(mention_facts::told_with_mentions(db, text, writer, &MentionChat::of(topic)))).unwrap_or_else(|| text.to_string())
    }

    fn guest_device(&self) -> Option<String> {
        self.guest.then(|| self.device.clone()).flatten()
    }

    fn parse_sender(&self, raw: &Value) -> Option<Value> {
        identities::parse_sender(raw).map(|_| raw.clone())
    }

    /// `senderAllowed`: only the owner declares who a channel message is from.
    fn sender_allowed(&self, _identity: &Value) -> bool {
        !self.guest
    }

    /// `authorForSender`: the channel's person, created on the first message.
    fn author_for_sender(&self, sender: &Value) -> Result<Value, String> {
        let sender = identities::parse_sender(sender).ok_or("not a sender")?;
        let device = self.device.as_deref();
        let person = self.db("acting person", |db| Ok(topics_server_shared::server::orgs::acting_person_id(db, device))).flatten();
        self.db("channel sender", |db| {
            Ok(identities::author_for_sender(db, &ActingPerson(person), &sender, now_ms()).map_err(|e| e.to_string()))
        })
        .ok_or("the sender was not resolved")?
    }

    fn author_from_identity(&self, _identity: &Value) -> Option<Value> {
        let device = self.device.as_deref();
        let person = self.db("acting person", |db| Ok(topics_server_shared::server::orgs::acting_person_id(db, device))).flatten();
        Some(json!({ "authorPersonId": person, "authorDeviceId": device }))
    }

    fn chat_takes_turns(&self, topic: &Value, session_key: &str) -> bool {
        let archived = topic["archived"].as_bool().unwrap_or(false);
        let (id, key) = (topic["id"].as_str().map(str::to_string), session_key.to_string());
        !archived || self.db("chat takes turns", |db| Ok(topics_server_shared::server::wake_adoption::chat_takes_turns(db, id.as_deref(), archived, &key))).unwrap_or(false)
    }

    fn topic_by_session_key(&self, key: &str) -> Option<Value> {
        Ports::topic_by_session_key(self, key)
    }

    fn topic_by_id(&self, id: &str) -> Option<Value> {
        Ports::topic_by_id(self, id)
    }

    fn save_topic(&self, topic: &Value) {
        self.db("save topic", |db| topics_server_chat_around::utils::topics::save_single_topic(db, topic));
    }

    fn touch_topic_activity(&self, id: &str, updated_at: &str) -> Option<Value> {
        self.db("touch topic", |db| topics_server_chat_around::utils::topics::touch_topic_activity(db, &super::Codec, id, updated_at))?
    }

    fn update_unread_count(&self, id: &str) {
        let now = now_ms();
        let count = self.db("unread", |db| {
            let archived: bool = db.query_row("SELECT archived FROM topics WHERE id = ?", [id], |r| r.get::<_, Option<bool>>(0)).optional()?.flatten().unwrap_or(false);
            if archived {
                return Ok(None);
            }
            db.query_row(
                "INSERT INTO unread (topic_id, last_read_at, unread_count) VALUES (?, ?, 1) ON CONFLICT(topic_id) DO UPDATE SET unread_count = unread_count + 1 RETURNING unread_count",
                params![id, topics_server_core::js::iso_time(now)],
                |r| r.get::<_, i64>(0),
            )
            .map(Some)
        });
        if let Some(Some(count)) = count {
            self.publish(json!({ "type": "unread:updated", "topicId": id, "unreadCount": count }));
        }
    }

    fn chat_deleted(&self, session_key: &str) -> bool {
        self.db("deleted chat", |db| Ok(topics_server_chat_api::deletion::is_deleted_chat(db, session_key))).unwrap_or(false)
    }

    fn worktree_archived(&self, worktree_id: &str) -> bool {
        self.db("worktree", |db| {
            db.query_row("SELECT status FROM worktrees WHERE id = ?", [worktree_id], |r| r.get::<_, Option<String>>(0)).optional()
        })
        .flatten()
        .flatten()
        .is_some_and(|status| status == "archived")
    }

    fn running_task_owns_topic(&self, topic_id: &str) -> bool {
        self.db("card of chat", |db| {
            db.query_row(
                "SELECT 1 FROM tasks WHERE status = 'in_progress' AND assigned_topic_id = ?1 \
                 UNION ALL SELECT 1 FROM task_attempts a JOIN tasks t ON t.id = a.task_id WHERE a.topic_id = ?1 AND a.state = 'running' AND t.status = 'in_progress' LIMIT 1",
                [topic_id],
                |_| Ok(()),
            )
            .optional()
        })
        .flatten()
        .is_some()
    }

    fn is_global_orchestrator_topic(&self, topic_id: &str) -> bool {
        self.host().is_global_orchestrator_topic(topic_id)
    }

    fn is_eligible_orchestrator_session(&self, key: &str) -> bool {
        self.host().is_eligible_orchestrator_session(key)
    }

    fn project_id_of_topic(&self, topic_id: Option<&str>) -> Option<String> {
        let topic = self.topic_by_id(topic_id?)?;
        let path = topic["projectPath"].as_str()?.to_string();
        Some(topics_server_usage::projects::project_id_for_path(&path))
    }

    fn resolve_topic_cwd(&self, topic: &Value) -> Option<String> {
        topic["projectPath"].as_str().filter(|p| !p.is_empty()).map(str::to_string)
    }

    fn auto_bind_project(&self, topic: &Value) {
        around::auto_bind(self, topic);
    }

    fn detect_localhost_auto_nav(&self, content: &str, topic: Option<&Value>) {
        self.localhost_auto_nav(content, topic);
    }

    fn forget_browser_navigation(&self, topic_id: &str) {
        lock(&super::router_state(&self.app).navigated).remove(topic_id);
    }

    fn scaffold_project(&self, name: &str) -> Result<(String, bool), String> {
        around::scaffold(self, name, None)
    }

    fn bind_topic_to_project(&self, topic_id: &str, dir: &str) {
        around::bind(self, topic_id, dir);
    }

    fn resolve_project_ref(&self, arg: &str) -> Option<String> {
        // From a paired device, only a folder inside a known project.
        around::resolve_ref(self, arg, true).filter(|dir| self.device.is_none() || self.agent_auth_ok() || crate::wire::files::device_may_name(&self.app, dir))
    }

    fn workspace_projects(&self) -> Vec<String> {
        around::workspace_projects(self)
    }

    fn broadcast_all(&self, frame: Value) {
        self.publish(frame);
    }

    fn broadcast_to_topic(&self, _topic_id: &str, frame: Value) {
        self.publish(frame);
    }

    fn classify_turn_end(&self, frame: &Value) -> Value {
        around::verdict(frame)
    }

    fn attention_turn_started(&self, topic_id: &str, dispatched: bool, archived: bool) {
        around::turn_started(&self.app, topic_id, dispatched, archived);
    }

    fn attention_turn_ended(&self, topic_id: &str, end: Value) {
        around::turn_ended(&self.app, topic_id, &end);
    }

    fn background_of(&self, _provider: &str, key: &str) -> Option<Value> {
        background::of_process(self, key)
    }

    fn command_wake_state(&self, key: &str, own_wake: Option<&str>) -> String {
        background::command_wake(self, key, own_wake).into()
    }

    fn subagent_wake_state(&self, key: &str) -> String {
        background::subagent_wake(self, key).into()
    }

    fn external_waits(&self, key: &str) -> Value {
        background::external(self, key)
    }

    fn with_command_task(&self, tasks: Value, state: &str, at: &str) -> Value {
        background::add_command(&tasks, state, at)
    }

    fn with_subagent_task(&self, tasks: Value, state: &str, at: &str) -> Value {
        background::add_subagent(&tasks, state, at)
    }

    fn with_external_waits(&self, tasks: Value, waits: &Value) -> Value {
        background::add_external(&tasks, waits)
    }

    fn append_local_message(&self, key: &str, role: &str, content: &Value, author: Option<&Value>, blocks: Option<&Value>, client_message_id: Option<&str>) -> Result<Value, String> {
        let field = |name: &str| author.and_then(|a| a[name].as_str()).map(str::to_string);
        let author = topics_server_prompt::Author { person_id: field("authorPersonId"), device_id: field("authorDeviceId") };
        // A turn's content that is not text is stored as its JSON.
        let content = content.as_str().map_or_else(|| topics_server_core::js::stringify(content), str::to_string);
        self.thread_result(|t| t.append_local_message(key, role, &content, &author, blocks, client_message_id)).map(Value::Object)
    }

    fn update_last_message(&self, key: &str, updates: Value, row_id: &str) -> Option<Value> {
        let updates = object(updates);
        self.thread("update row", |t| t.update_last_message(key, &updates, Some(row_id)))?.map(Value::Object)
    }

    fn create_partial_message(&self, key: &str) -> Value {
        self.thread("open row", |t| t.create_partial_message(key, "assistant")).map_or(Value::Null, Value::Object)
    }

    fn discard_if_empty_turn(&self, key: &str, row: Option<&Value>) -> Option<String> {
        let row = row.and_then(Value::as_object);
        self.thread("discard empty turn", |t| t.discard_if_empty_turn(key, row))?
    }

    fn add_tool_call(&self, key: &str, call: Value, row_id: &str) {
        super::stream::patch_tool_calls(self, key, row_id, |calls| calls.push(call));
    }

    fn update_tool_call_result(&self, key: &str, tool_call_id: &str, result: &str, row_id: &str) {
        self.update_tool_call_fields(key, tool_call_id, json!({ "result": result }), Some(row_id));
    }

    fn update_tool_call_fields(&self, key: &str, tool_call_id: &str, patch: Value, row_id: Option<&str>) {
        super::stream::patch_tool(self, key, tool_call_id, patch, row_id);
    }

    fn close_crashed_row(&self, row_id: &str, content: Option<&str>) {
        self.db("close crashed row", |db| match content {
            Some(content) => db.execute("UPDATE messages SET content = ?, partial = 0, end_reason = 'error' WHERE id = ?", [content, row_id]),
            None => db.execute("UPDATE messages SET partial = 0, end_reason = 'error' WHERE id = ?", [row_id]),
        });
    }

    fn crashed_turn_notice(&self, row_id: &str, error: &str) -> Option<String> {
        let row = self.thread("crashed row", |t| t.get_message_by_id(row_id))??;
        let text = |name: &str| row.get(name).filter(|v| !v.is_null()).map(topics_server_core::js::stringify);
        let row = CrashedTurnRow {
            content: row.get("content").and_then(Value::as_str).unwrap_or_default().to_string(),
            tool_calls_json: text("toolCalls"),
            blocks_json: text("blocks"),
        };
        crashed_turn_notice::crashed_turn_notice(Some(&row), error)
    }

    fn short_error_detail(&self, error: &str) -> String {
        crashed_turn_notice::short_error_detail(error)
    }

    fn held_user_row_exists(&self, row_id: &str, key: &str) -> bool {
        self.db("held row", |db| db.query_row("SELECT 1 FROM messages WHERE id = ? AND session_key = ? AND role = 'user'", [row_id, key], |_| Ok(())).optional()).flatten().is_some()
    }

    fn row_stored_under_key(&self, key: &str, message_key: &str) -> Option<String> {
        if message_key.is_empty() {
            return None;
        }
        self.db("row under key", |db| db.query_row("SELECT id FROM messages WHERE session_key = ? AND client_message_id = ?", [key, message_key], |r| r.get(0)).optional())?
    }

    fn key_taken_by(&self, error: &str, key: &str, message_key: Option<&str>) -> Option<String> {
        if !error.contains("UNIQUE constraint failed") {
            return None;
        }
        self.row_stored_under_key(key, message_key?)
    }

    fn user_row_marks(&self, input: Value) -> Option<Value> {
        user_row_marks::user_row_marks(&input).map(Value::Array)
    }

    fn repeated_row_marks(&self, key: &str, content: &Value) -> Value {
        let Some(content) = content.as_str() else { return Value::Null };
        self.db("repeated row", |db| Ok(user_row_marks::repeated_row_marks(db, &Columns, key, content))).flatten().map_or(Value::Null, Value::Array)
    }

    fn note_resend_copy(&self, key: &str, resend_of: &str, row_id: &str) {
        self.db("resend copy", |db| resend_count::note_resend_copy(db, key, resend_of, row_id));
    }

    fn open_questions(&self, key: &str) -> Result<Vec<Value>, String> {
        let rows = self.db("open questions", |db| {
            db.prepare("SELECT id, tool_calls FROM messages WHERE session_key = ? AND role = 'assistant' ORDER BY sort_order DESC LIMIT 20")?
                .query_map([key], |r| Ok((r.get::<_, String>(0)?, topics_server_chat::turn::shared_message_blob::decode_col(r.get_ref(1)?).ok().flatten())))?
                .collect::<Result<Vec<_>, _>>()
        });
        let rows = rows.ok_or("the recent rows cannot be read")?;
        let mut open = Vec::new();
        for (row_id, calls) in rows {
            let calls: Vec<Value> = calls.and_then(|c| serde_json::from_str(&c).ok()).unwrap_or_default();
            open.extend(calls.into_iter().filter(|c| c["status"] == "waiting_for_input").map(|call| json!({ "rowId": row_id, "call": call })));
        }
        Ok(open)
    }

    fn has_pending_ask(&self, key: &str) -> bool {
        match self.app.services.find::<AskUserBridge>() {
            Some(bridge) => bridge.has_pending_ask(key),
            None => {
                skipped("server-shared::AskUserBridge (an asked question looks unasked)");
                false
            }
        }
    }

    fn asker_still_there(&self, pending_ask: bool, call: &Value) -> bool {
        question_outlives_asker::asker_still_there(pending_ask, Some(call))
    }

    fn is_streaming(&self, key: &str) -> Option<Value> {
        self.prompt.streams().is_streaming(key).map(|s| json!({ "messageId": s.message_id }))
    }

    fn turn_ledger(&self, key: &str, ignore_boot: bool) -> Option<TurnLedger> {
        let ledger = self.ledger()?;
        let ledger = lock(&ledger);
        let ignore: &[TurnSource] = if ignore_boot { &[TurnSource::Boot] } else { &[] };
        let sources = ledger.sources_of(key).iter().map(|s| format!("{s:?}").to_lowercase()).collect();
        Some(TurnLedger { open: ledger.is_open(key, ignore), state: ledger.state_of(key).to_json(), sources })
    }

    fn start_stream(&self, key: &str, message_id: &str, survives_restart: bool, broker_keeps: bool) {
        topics_server_chat_api::ports::StreamPorts::start_stream(self, key, message_id, survives_restart, broker_keeps);
    }

    fn end_stream(&self, key: &str, row_id: Option<&str>) {
        topics_server_chat_api::ports::StreamPorts::end_stream(self, key, row_id.unwrap_or(""), &[]);
    }

    fn stop_turn_body(&self, row_id: Option<&str>) {
        if let Some(row_id) = row_id {
            topics_server_chat_api::ports::StreamPorts::stop_turn_body(self, row_id);
        }
    }

    fn idempotency_lookup(&self, slot: &str) -> Option<String> {
        lock(&super::router_state(&self.app).idempotency).get(slot).cloned()
    }

    fn idempotency_remember(&self, slot: &str, row_id: &str) {
        let state = super::router_state(&self.app);
        let mut known = lock(&state.idempotency);
        // The database's unique key is the last word; this only spares a read.
        if known.len() >= 2000 {
            known.clear();
        }
        known.insert(slot.to_string(), row_id.to_string());
    }

    fn new_uuid(&self) -> String {
        topics_server_prompt::ports::ThreadPorts::new_id(self.prompt.thread_ports())
    }

    fn chat_turn_origin(&self, input: Value) -> Value {
        let body = input.get("body").cloned().unwrap_or(Value::Null);
        let flag = |name: &str| input[name].as_bool().unwrap_or(false);
        let origin = chat_turn_origin::chat_turn_origin(&ChatTurnInput {
            internal: flag("internal"),
            sent_by_agent: flag("sentByAgent"),
            channel_sender: flag("channelSender"),
            body: &body,
        });
        // The gate reads `kind` and `source`, as the TypeScript object.
        match origin {
            ChatOrigin::Person => json!({ "kind": "person" }),
            ChatOrigin::Automation(source) => json!({ "kind": "automation", "source": source }),
        }
    }

    fn turn_gate_allowed(&self, origin: &Value, project_id: &str) -> bool {
        around::gate_allows(self, origin, project_id)
    }

    fn hold_until_resumed(&self, project_id: &str, hold_key: &str, session_key: &str, payload: String, sender: &Value) -> Result<(), String> {
        around::hold(&self.app, project_id, hold_key, session_key, payload, sender)
    }

    fn machine_has_room(&self, session_key: &str) -> bool {
        crate::wire::turn_ceiling::has_place(&self.app, session_key)
    }

    fn hold_at_ceiling(&self, session_key: &str, key: &str, payload: String, sender: &Value) -> Result<bool, String> {
        crate::wire::turn_ceiling::door(&self.app)
            .map_or(Ok(false), |door| door.hold(session_key, key, payload, Some(sender.clone()), crate::wire::turn_ceiling::held_sender(&self.app)))
    }

    fn gated_turn_opens(&self, session_key: &str) {
        if let Some(ceiling) = crate::wire::turn_ceiling::door(&self.app).and_then(|d| d.ceiling().cloned()) {
            ceiling.started(session_key);
        }
    }

    fn quiet_skip(&self) -> bool {
        quiet_mode::quiet_skip("chat turn", &topics_server_shared::api::process_env())
    }

    fn saving_intercept(&self, key: &str, text: &str, body: &Value, author: Option<&Value>) -> Option<Value> {
        around::saving_intercept(&self.app, key, text, body, author)
    }

    fn has_answer_relay(&self) -> bool {
        self.app.services.find::<AnswerRelay>().is_some()
    }

    fn relay_claim(&self, key: &str, tool_call_id: &str) -> Option<Value> {
        self.app.services.find::<AnswerRelay>()?.claim(key, tool_call_id).map(|carry| relay::carry_value(&carry))
    }

    fn relay_take_owed(&self, key: &str) -> Option<Value> {
        self.app.services.find::<AnswerRelay>()?.take_owed(key).map(|carry| relay::carry_value(&carry))
    }

    fn relay_not_carried(&self, carry: &Value) {
        if let (Some(relay), Some(carry)) = (self.app.services.find::<AnswerRelay>(), relay::carry_of(carry)) {
            around::blocking(|| relay.not_carried(&carry));
        }
    }

    fn relay_heard(&self, carry: &Value) {
        if let (Some(relay), Some(carry)) = (self.app.services.find::<AnswerRelay>(), relay::carry_of(carry)) {
            around::blocking(|| relay.heard(&carry));
        }
    }

    fn take_held_results(&self, key: &str) -> Option<Value> {
        crate::wire::chat_around::wakes::take_held_results(&self.app, key)
    }

    fn held_results_heard(&self, carried: &Value) {
        crate::wire::chat_around::wakes::held_results_heard(&self.app, carried);
    }

    fn held_results_lost(&self, carried: &Value) {
        crate::wire::chat_around::wakes::held_results_lost(&self.app, carried);
    }

    fn register_recall(&self, key: &str, place: Value) {
        let Some(recall) = self.app.services.find::<ChannelRecall>() else { return skipped("server-chat-around::ChannelRecall") };
        let text = |name: &str| place[name].as_str().map(str::to_string);
        let (Some(platform), Some(channel)) = (text("platform"), text("channel")) else { return };
        let (key, target) = (key.to_string(), RecallTarget { platform, channel, thread: text("thread") });
        tokio::spawn(async move {
            if let Err(error) = recall.register(&key, &target, now_ms()).await {
                eprintln!("[recall] {key}: {error}");
            }
        });
    }

    fn steer_state(&self, key: &str, id: &str) -> Option<Value> {
        Some(self.steer()?.state(key, id)?.to_json())
    }

    fn takes_steer(&self, key: &str) -> bool {
        self.steer().is_some_and(|steer| steer.takes(key))
    }

    fn offer_steer(&self, key: &str, text: &str, meta: Value) -> Option<String> {
        self.steer()?.offer(key, text, meta).map(|item| item.id)
    }

    fn waiting_in_line(&self, key: &str, id: &str) {
        self.steer().inspect(|steer| steer.in_line(key, id));
    }

    fn waiting_taken(&self, key: &str, id: &str, row_id: &str) {
        self.steer().inspect(|steer| steer.carried(key, id, row_id));
    }

    fn note_steer_message(&self, key: &str, id: &str, row_id: &str) {
        if let Some(steer) = self.steer() {
            steer.note_message(key, id, row_id);
        }
    }

    fn note_steer_failed(&self, key: &str, id: &str) {
        if let Some(steer) = self.steer() {
            steer.note_failed(key, id);
        }
    }

    fn steered_mark(&self, meta: &Value) -> Value {
        chat_turn_origin::steered_mark(meta["into"].as_str(), meta.get("replay"), meta.get("route"))
    }

    fn attended_by_steer(&self, key: &str, meta: &Value) {
        if meta["replay"]["fromAgent"] == true {
            return;
        }
        let into = meta["into"].as_str().filter(|row| !row.is_empty());
        let mut streams = self.prompt.streams();
        let mut next = streams.entry_mut(key);
        while let Some(stream) = next {
            if into.is_none_or(|row| row == stream.message_id) {
                stream.unattended = false;
            }
            next = stream.shadowed.as_deref_mut();
        }
    }

    async fn turn_ended(&self, key: &str) {
        super::next_turn_end(&self.app, key).await
    }

    fn resume_attempt_of(&self, body: &Value) -> i64 {
        topics_server_chat::resume::ripresa_boot::resume_attempt_of(body) as i64
    }

    fn is_blank_for_api(&self, text: &str) -> bool {
        text.trim().is_empty()
    }

    fn is_machine_body(&self, body: &Value) -> bool {
        chat_turn_origin::is_machine_body(body)
    }

    fn is_person_sender(&self, body: &Value) -> bool {
        body["sender"]["kind"] == "person"
    }

    fn plan_mode_for(&self, turn_flag: bool, autonomy: Option<&str>) -> bool {
        topics_server_shared::server::autonomy_mode::plan_mode_for(turn_flag.then_some(true), autonomy)
    }

    fn is_side_question_topic(&self, topic_id: &str) -> bool {
        self.topic_by_id(topic_id).is_some_and(|t| t["sideQuestionOf"].is_string())
    }

    fn readable_answers(&self, text: &str) -> String {
        topics_server_chat::resume::shared_open_questions::readable_answers(text)
    }

    fn last_user_text(&self, messages: &Value) -> String {
        topics_server_chat::turn::turn_steer::last_user_text(messages.as_array().map_or(&[][..], Vec::as_slice))
    }

    fn subagent_of(&self, key: &str) -> Option<SubagentOfChat> {
        self.db("sub-agent of a chat", |db| {
            Ok(subagent_store::get_subagent_by_session_key(db, key)
                .map(|row| SubagentOfChat { adopted: subagent_store::is_adopted_subagent(db, &row.id), id: row.id, runtime: row.runtime }))
        })
        .flatten()
    }

    fn checkpoints_enabled(&self) -> bool {
        around::checkpoints_enabled(self)
    }

    async fn capture_checkpoint(&self, project_path: &str, key: &str, label: &str) -> Result<(), String> {
        around::checkpoint(&self.app, project_path, key, label, "before")?.await.map_err(|e| e.to_string())?
    }

    fn resolve_provider(&self, topic: Option<&Value>) -> Result<ProviderInfo, ResolveError> {
        let registry = self.registry().map_err(ResolveError::Other)?;
        let text = |name: &str| topic.and_then(|t| t[name].as_str()).map(str::to_string);
        let choice = topic.map(|t| TopicChoice { provider: text("provider"), model: text("model"), topics_routing: t["topicsRouting"].as_bool() });
        let snapshots = self.app.services.find::<SnapshotManager>();
        let lookup = RegistryLookup { registry: &registry, snapshot: || snapshots.as_ref().map_or(Value::Null, |s| s.snapshot()) };
        let provider = registry.retry_after_boot(crate::wire::chat::PROVIDERS_BOOT, || resolve_topic_provider(choice.as_ref(), &lookup, &crate::wire::providers::ChatRouting)).map_err(|error| match error {
            RouteError::TopicsRoutingIncompatible { provider, reason } => {
                ResolveError::RoutingIncompatible { message: reason, code: "topics_routing_incompatible".into(), provider: Some(provider) }
            }
            RouteError::Unavailable(message) => ResolveError::Other(message),
        })?;
        lock(&self.live).provider = Some(provider.clone());
        Ok(info(&provider))
    }

    fn provider_by_name(&self, name: &str) -> Result<ProviderInfo, String> {
        let provider = self.registry()?.get(Some(name))?;
        lock(&self.live).provider = Some(provider.clone());
        Ok(info(&provider))
    }

    fn context_epoch(&self, provider: &str, key: &str) -> Option<i64> {
        self.provider_named(provider)?.context_epoch(key).map(|e| e as i64)
    }

    fn register_stream_handler(&self, provider: &str, key: &str, run_id: Option<&str>) {
        let handler = {
            let mut live = lock(&self.live);
            if live.handler.is_none() {
                let inbox: Option<tokio::sync::mpsc::UnboundedSender<TurnMessage>> = live.inbox.clone();
                let stopping = self.app.services.find::<crate::wire::chat::Stopping>().unwrap_or_default();
                live.handler = inbox.map(|inbox| super::provider_handler(inbox, stopping));
            }
            live.handler.clone()
        };
        if let (Some(provider), Some(handler)) = (self.provider_named(provider), handler) {
            provider.register_stream_handler(key, run_id, handler);
        }
    }

    fn unregister_stream_handler(&self, provider: &str, key: &str) {
        let handler = lock(&self.live).handler.clone();
        if let Some(provider) = self.provider_named(provider) {
            provider.unregister_stream_handler(key, handler.as_ref());
        }
    }

    async fn complete(&self, provider: &str, messages: &Value, key: &str) -> Result<String, String> {
        let provider = self.provider_named(provider).ok_or("not wired: server-providers::Registry")?;
        let messages: Vec<ChatMessage> = serde_json::from_str(&messages.to_string()).map_err(|e| e.to_string())?;
        let options = CompletionOptions { session_key: Some(key.to_string()), user_facing: Some(true), ..CompletionOptions::default() };
        let answer = provider.complete(messages, options).await.map_err(|e| e.to_string())?;
        match answer.error {
            Some(error) => Err(error),
            None => Ok(answer.content),
        }
    }

    async fn stream_http(&self, provider: &str, messages: &Value, _key: &str) -> Result<HttpReply, (bool, String)> {
        let provider = self.provider_named(provider).ok_or((false, "not wired: server-providers::Registry".to_string()))?;
        let messages: Vec<ChatMessage> = serde_json::from_str(&messages.to_string()).map_err(|e| (false, e.to_string()))?;
        let asked = async {
            let Some(answer) = provider.stream_http(messages).await else {
                // `info` offers this only for the providers that have it.
                return Err("the provider has no streamHTTP".to_string());
            };
            let mut stream = answer.map_err(|e| e.to_string())?;
            let content_type = stream.headers.iter().find(|h| h.0.eq_ignore_ascii_case("content-type")).map(|h| h.1.to_string()).unwrap_or_default();
            let status = stream.status;
            let mut text = String::new();
            // An error or a JSON answer is read here; a stream stays for the consumer.
            if !(200..300).contains(&status) || content_type.contains("application/json") {
                let mut bytes = Vec::new();
                while let Some(chunk) = next_of(&mut stream.body).await {
                    bytes.extend(chunk.map_err(|e| e.to_string())?);
                }
                text = String::from_utf8_lossy(&bytes).into_owned();
            } else {
                lock(&self.live).http = Some(stream);
            }
            Ok(HttpReply { status, content_type, text })
        };
        match tokio::time::timeout(Duration::from_secs(300), asked).await {
            Ok(answer) => answer.map_err(|e| (false, e)),
            Err(_) => Err((true, "Request timeout (5 min)".to_string())),
        }
    }

    /// The body is consumed once the fallback has answered: `turn` builds the pipe.
    fn consume_gateway(&self, _key: &str, partial_id: &str) {
        lock(&self.live).gateway = Some(partial_id.to_string());
    }

    fn provider_survives_restart(&self, provider: &str) -> bool {
        self.provider_named(provider).is_some_and(|p| p.reattaches())
    }

    fn turn_survives_restart(&self, provider_reattaches: bool, board_card: bool) -> bool {
        provider_reattaches || !board_card
    }

    fn record_usage(&self, session_key: &str, topic_id: Option<&str>, model: &str, input: f64, output: f64) {
        around::record_usage(&self.app, session_key, topic_id, model, input, output);
    }

    fn provider_strategy(&self, provider: &str) -> Value {
        let strategy = self.provider_named(provider).and_then(|p| p.context_strategy());
        match strategy {
            Some(ContextStrategy::InlineSystem) => json!("inline-system"),
            _ => json!("history-aware"),
        }
    }

    async fn enforce_context_ceiling(&self, key: &str, topic_id: Option<&str>, provider: &str) -> Value {
        let Some(provider) = self.provider_named(provider) else { return json!({ "action": "none" }) };
        match crate::wire::prompt::enforce_ceiling(&self.app, provider, key, topic_id).await {
            Ok(CeilingOutcome::Nudge { used }) => json!({ "action": "nudge", "used": used }),
            Ok(_) => json!({ "action": "none" }),
            Err(error) => {
                eprintln!("[chat] context ceiling of {key}: {error}");
                json!({ "action": "none" })
            }
        }
    }

    fn delegation_nudge(&self, used: &Value) -> String {
        used.as_f64().map(topics_server_prompt::agents::delegation_nudge).unwrap_or_default()
    }

    async fn recall_memory(&self, content: &str, working_dir: Option<&str>) -> Option<String> {
        around::recall(&self.app, content, working_dir).await
    }

    fn push_snapshot(&self, envelope: &Value) {
        if let Ok(envelope) = serde_json::from_str::<ContextEnvelope>(&envelope.to_string()) {
            self.prompt.snapshots.push(envelope);
        }
    }

    fn inline_dedup_off(&self) -> bool {
        std::env::var("TOPICS_INLINE_CONTEXT_DEDUP").is_ok_and(|v| v == "0")
    }

    fn claude_session_id(&self, key: &str) -> Option<String> {
        self.db("claude session", |db| db.query_row("SELECT claude_session_id FROM claude_code_sessions WHERE session_key = ?", [key], |r| r.get(0)).optional())?
    }

    fn compaction_count(&self, key: &str) -> i64 {
        self.session_context_tokens(key)
    }

    fn inline_scope(&self, claude_session_id: Option<&str>, compactions: i64, epoch: Option<i64>) -> String {
        inline_scope(claude_session_id, compactions, epoch)
    }

    fn adapt_envelope(&self, envelope: &Value, dedup: Option<&str>, slash_cwd: Option<&str>, cli_session_key: Option<&str>) -> Value {
        let content = envelope["userMessage"]["content"].clone();
        match serde_json::from_str::<ContextEnvelope>(&envelope.to_string()) {
            Ok(envelope) => {
                let home = self.app.ctx.home.to_string_lossy();
                let known = |name: &str| is_known_slash_command(name, &home, slash_cwd, cli_session_key);
                let held = &self.prompt.inline_sent;
                let sent = dedup.map(|scope| held.sent(&envelope.session_key, scope));
                let pinned = dedup.and_then(|scope| held.pinned(&envelope.session_key, scope));
                let options = AdaptOptions { already_sent: sent.as_deref(), is_slash_command: Some(&known), pinned_context: pinned.as_deref() };
                let payload = adapt_envelope(&envelope, &options);
                let mut out = json!({ "userContent": payload.user_content });
                if let Some(value) = payload.slash_context {
                    out["slashContext"] = value.into();
                }
                if let Some(value) = payload.stable_context {
                    out["stableContext"] = value.into();
                }
                if let Some(slots) = payload.inline_slots {
                    out["inlineSlots"] = slots.iter().map(|s| json!({ "slot": s.slot, "hash": s.hash })).collect();
                }
                if let Some(history) = payload.history {
                    out["history"] = history.iter().map(|m| json!({ "role": m.role, "content": m.content })).collect();
                }
                out
            }
            Err(error) => {
                eprintln!("[chat] the context does not read back, the message goes alone: {error}");
                json!({ "userContent": content })
            }
        }
    }

    fn mark_inline_sent(&self, key: &str, scope: &str, payload: &Value) -> bool {
        let slot = |s: &Value| Some(InlineSlot { slot: s["slot"].as_str()?.into(), hash: s["hash"].as_str()?.into() });
        let slots: Vec<InlineSlot> = payload["inlineSlots"].as_array().into_iter().flatten().filter_map(slot).collect();
        let rollback = self.prompt.inline_sent.mark(key, scope, &slots, payload["stableContext"].as_str());
        lock(&self.live).inline_mark = Some(rollback);
        true
    }

    fn rekey_inline_sent(&self, key: &str, from: &str, to: &str) {
        self.prompt.inline_sent.rekey(key, from, to);
    }

    fn is_passthrough_provider(&self, provider: &str) -> bool {
        passthrough(provider)
    }

    fn passthrough_tools(&self, with_browser: bool) -> Vec<Value> {
        let mut tools = if with_browser { topics_server_mcp::catalog::own_key_browser_tools() } else { Vec::new() };
        tools.extend(control_tools::control_tools());
        tools
    }

    fn has_browser_service(&self) -> bool {
        self.app.services.find::<PaneHub>().is_some()
    }

    fn record_turn_tools(&self, topic_id: &Value, tools: &[Value]) {
        if let Some(id) = topic_id.as_str() {
            self.prompt.snapshots.record_turn_tools(id, tools);
        }
    }
}
