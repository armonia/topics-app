//! The session ports of `native/server-chat-api` over the running neighbours.

use topics_server_shared::server::mention_facts::{self, MentionChat, MentionWriter};
use super::child_weight::ChildWeights;
use crate::wire::review::ChatWiring;
use crate::wire::chat_api::topics::refresh_and_say_change;
use crate::wire::metering::money::message_quota_pct;
use topics_server_shared::ports::SubagentWaitEvents;
use topics_server_shared::server::subagent_store;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};

use tokio::sync::watch;
use topics_server_chat::transcript_gzip::read_gzipped_transcript;
use topics_server_chat_api::api::next_of;
use topics_server_prompt::{adapt_envelope, assemble_topic_context, AdaptOptions, AssembleArgs, Author, HistoryMessage, UserMessage};
use topics_server_providers::registry::resolve::{resolve_topic_provider, RegistryLookup, TopicChoice};
use topics_server_providers::registry::snapshot::SnapshotManager;
use topics_server_providers::registry::Registry;
use topics_server_providers::{BrokerTurnState as ProviderTurnState, ChatMessage, CompletionOptions, HttpStream, Provider};
use topics_server_review::checks::api::{regeneration_prompt_block, EvidenceLimits};

use super::super::turn::gateway;
use crate::wire::claude_code::ClaudeCodeEngine;
use crate::wire::providers::ChatRouting;
use topics_server_claude_code::api::SessionTracker;
use topics_server_claude_code::session::tracker::Tracker;
use topics_server_dispatcher::support::summarize_tool_input;
use topics_server_metering::money::api::HubBudget;
use topics_server_providers::codex;
use topics_server_system_around::processes::live_work::{self, LiveWorkInput};
use topics_server_tasks::pure::board_base::project_id_for_path;

use axum::body::Body;
use axum::http::HeaderMap;
use serde_json::{json, Map, Value};
use topics_server_chat::checks::global_orchestrator_session as orchestrator;
use topics_server_attention::api::{topic_subject, AttentionStore, TurnEnd};
use topics_server_fleet::api::commands::Commands;
use topics_server_native_agent::host::NativeAgent;
use topics_server_native_agent::session::CompactNow;
use topics_server_subagents::Subagents;
use topics_server_terminals::api::TerminalsHandle;
use topics_server_chat::checks::session_control_core::{self, SwitchTopicResult};
use topics_server_chat::external::shared_chat_find::{self, ChatFindHit, ChatFindResult};
use topics_server_chat::external::shared_chat_move::ChatDestination;
use topics_server_chat::external::{chat_fork, chat_fork_store, chat_move, chat_tools, shared_chat_fork};
use topics_server_chat::resume::side_question;
use topics_server_chat::checks::permission_policy;
use topics_server_chat::ports::{SideHost, SideTopic, AdoptedChat, ChatMoveHost, DirectProviders, MachineMarks, OrchestratorHost, SessionControlHost, SubagentRow};
use topics_server_chat::turn::turn_body_flush::TurnBodyFlushers;
use topics_server_chat::api::TurnSource;
use topics_server_chat::turn::turn_ledger::TurnLedger;
use topics_server_chat::turn::stream_catchup_frame::{self, CatchupStream};
use topics_server_chat_api::policy::BrokerTurnState;
use topics_server_chat_api::ports::{
    CommandPorts, Compaction, EditFailure, EditPorts, ForkPorts, HistoryPorts, MessageColumns, MovePorts, OrchestratorPorts, SessionControlPorts, SessionReply, SessionStore,
};
use topics_server_chat_api::topics::{previews::not_person_row_sql, projects};
use topics_server_chat_around::command_routing;
use topics_server_chat_around::live_work::{live_children_of, live_work_of};
use topics_server_chat_around::ports::{LiveWorkHost, ProjectKeys, Thrown};
use topics_server_chat_around::relocate_pane;
use topics_server_chat_around::utils::topics as topic_rows;
use topics_server_core::rusqlite::{self, params, Connection, OptionalExtension};
use topics_server_db::compaction_markers;
use topics_server_prompt::thread::{LoadOpts, Message};
use topics_server_shared::ports::BoardIds;
use topics_server_shared::services::{agent_census, project_path_resolver};
use topics_server_shared::shared::{lean_tool_call, project_keys, prompt_number};

use super::super::topics::host::{uuid_v4, Codec, Host};
use crate::wire::chat::hub_ports::{catchup_stream, ChatMedia};
use crate::wire::chat_around::person::Person;

pub(super) struct Ports<'a> {
    pub host: &'a Host,
    /// Method, path with query and body: what a person's signature covers.
    pub method: &'a str,
    pub target: &'a str,
    pub body: &'a [u8],
    /// Whose request this is: the agent token is read from here.
    pub headers: &'a HeaderMap,
    /// The stream opened for an edit or a regeneration, until it is piped.
    pub reply: Mutex<Option<(HttpStream, watch::Sender<bool>)>>,
    /// The chat of this request and its provider, for the share of each message.
    pub provider: Mutex<Option<(String, Option<String>)>>,
}

fn objects(values: &[Value]) -> Vec<Message> {
    values.iter().filter_map(|v| v.as_object().cloned()).collect()
}

fn values(messages: Vec<Message>) -> Vec<Value> {
    messages.into_iter().map(Value::Object).collect()
}

fn marker_json(m: compaction_markers::Marker) -> Value {
    json!({
        "id": m.id, "topicId": m.topic_id, "sessionKey": m.session_key, "afterMessageId": m.after_message_id,
        "trigger": m.trigger, "preTokens": m.pre_tokens, "postTokens": m.post_tokens, "createdAt": m.created_at,
    })
}

fn now_iso() -> String {
    topics_server_core::js::iso_time(topics_server_core::js::now_ms())
}

impl Ports<'_> {
    fn headers_auth(&self, headers: &HeaderMap) -> bool {
        self.host.agent_auth_ok(|name| headers.get(name).and_then(|v| v.to_str().ok()).map(str::to_string))
    }

    fn ledger<T>(&self, work: impl FnOnce(&TurnLedger) -> T) -> Option<T> {
        let Some(ledger) = self.host.app.services.find::<Mutex<TurnLedger>>() else {
            self.host.not_wired("server-chat::TurnLedger");
            return None;
        };
        let ledger = ledger.lock().unwrap_or_else(|p| p.into_inner());
        Some(work(&ledger))
    }

    fn streaming(&self, session_key: &str) -> Option<Value> {
        let prompt = self.host.prompt()?;
        let streams = prompt.streams();
        let stream = streams.is_streaming(session_key)?;
        Some(json!({
            "sessionKey": stream.session_key, "startedAt": stream.started_at, "isThinking": stream.is_thinking,
            "lastActivity": stream.last_activity, "content": stream.content, "thinking": stream.thinking, "messageId": stream.message_id,
        }))
    }

    /// The live entry of the turn writing this row (`streamOfRow`).
    fn stream_of_row(&self, session_key: &str, row: &Value) -> Option<CatchupStream> {
        let prompt = self.host.prompt()?;
        let streams = prompt.streams();
        streams.of_row(session_key, row["id"].as_str()?).map(catchup_stream)
    }

    fn project_dirs(&self) -> Vec<String> {
        projects::workspace_projects(&projects::workspace_dir(&super::super::topics::ports(self.host)))
    }
}

impl SessionStore for Ports<'_> {
    fn topic_by_id(&self, id: &str) -> Option<Value> {
        self.host.topic_by_id(id)
    }
    fn topic_by_session_key(&self, session_key: &str) -> Option<Value> {
        self.host.topic_by_session_key(session_key)
    }
    fn save_topic(&self, topic: &Value) {
        self.host.save_topic(topic);
    }
    fn broadcast(&self, frame: Value) {
        self.host.broadcast(frame);
    }
    fn is_global_orchestrator_session(&self, session_key: &str) -> bool {
        self.host.is_global_orchestrator_session(session_key)
    }
    fn is_eligible_global_orchestrator_session(&self, session_key: &str) -> bool {
        self.host.is_eligible_orchestrator_session(session_key)
    }
    fn is_global_orchestrator_topic(&self, topic_id: &str) -> bool {
        self.host.is_global_orchestrator_topic(topic_id)
    }
}

impl HistoryPorts for Ports<'_> {
    fn load_thread_skeleton(&self, session_key: &str) -> Vec<Value> {
        self.host.thread(|t| t.load_prompt_skeleton(session_key, &not_person_row_sql("blocks"))).map(values).unwrap_or_default()
    }
    fn load_thread_rows(&self, rows: &[Value]) -> Vec<Value> {
        let rows = objects(rows);
        self.host.thread(|t| t.load_thread_rows(&rows)).map(values).unwrap_or_default()
    }
    fn load_local_messages(&self, session_key: &str, columns: MessageColumns) -> Vec<Value> {
        let opts = LoadOpts { with_blocks: columns.blocks, with_tool_calls: columns.tool_calls, with_tool_outputs: columns.tool_outputs };
        self.host.thread(|t| t.load_active_thread(session_key, opts)).map(values).unwrap_or_default()
    }
    fn hydrate_message_bodies(&self, rows: Vec<Value>, tool_outputs: bool) -> Vec<Value> {
        let mut rows: Vec<Message> = rows.into_iter().filter_map(|v| if let Value::Object(row) = v { Some(row) } else { None }).collect();
        self.host.thread(|t| t.hydrate_message_bodies(&mut rows, tool_outputs));
        values(rows)
    }
    fn message_ids(&self, sql: &str, session_key: &str) -> Option<Vec<String>> {
        self.host.read(|db| db.prepare_cached(sql)?.query_map([session_key], |r| r.get(0))?.collect())
    }
    fn get_message_by_id(&self, id: &str) -> Option<Value> {
        self.host.thread(|t| t.get_message_by_id(id))?.map(Value::Object)
    }
    fn decode_column(&self, value: rusqlite::types::Value) -> Option<String> {
        topics_server_db::decode_col(&value).ok().flatten()
    }
    fn flush_turn_body(&self, session_key: &str) {
        match self.host.app.services.find::<TurnBodyFlushers>() {
            Some(flushers) => {
                flushers.flush(session_key);
            }
            None => self.host.skipped("server-chat::TurnBodyFlushers"),
        }
    }
    fn is_streaming(&self, session_key: &str) -> Option<Value> {
        self.streaming(session_key)
    }
    fn stream_content(&self, session_key: &str) -> Option<Value> {
        let stream = self.streaming(session_key)?;
        Some(json!({ "content": stream["content"], "thinking": stream["thinking"] }))
    }
    /// `brokerTurnStateFor`: a probe that fails is `unknown`, and it never parks.
    fn broker_turn_state(&self, session_key: &str) -> BrokerTurnState {
        let Ok(provider) = self.session_provider(session_key) else { return BrokerTurnState::Unknown };
        match tokio::runtime::Handle::current().block_on(provider.broker_turn_state(session_key, false)) {
            Some(ProviderTurnState::Open) => BrokerTurnState::Open,
            Some(ProviderTurnState::Idle) => BrokerTurnState::Idle,
            Some(ProviderTurnState::Unknown) | None => BrokerTurnState::Unknown,
        }
    }
    fn boot_held(&self, session_key: &str) -> bool {
        self.ledger(|l| l.sources_of(session_key).contains(&TurnSource::Boot)).unwrap_or(false)
    }
    fn delete_message_reparenting(&self, id: &str) {
        let id = id.to_string();
        self.host.write(move |db| {
            let transaction = db.unchecked_transaction()?;
            transaction.execute("UPDATE messages SET parent_id = (SELECT parent_id FROM messages WHERE id = ?1) WHERE parent_id = ?1", [&id])?;
            transaction.execute("DELETE FROM messages WHERE id = ?", [&id])?;
            transaction.commit()
        });
    }
    fn close_partial(&self, id: &str) {
        let id = id.to_string();
        self.host.write(move |db| db.execute("UPDATE messages SET partial = 0, end_reason = 'closed-outside' WHERE id = ?", [&id]));
    }
    fn append_local_message(&self, session_key: &str, role: &str, content: &str) {
        let (key, role, content) = (session_key.to_string(), role.to_string(), content.to_string());
        self.host.thread_write(move |t| t.append_local_message(&key, &role, &content, &Default::default(), None, None));
    }
    fn turn_state(&self, session_key: &str) -> Option<Value> {
        self.ledger(|l| l.state_of(session_key).to_json())
    }
    fn compaction_markers(&self, session_key: &str) -> Value {
        let found = self.host.read(|db| Ok(compaction_markers::get_compaction_markers_by_session(db, session_key).map_err(|e| e.to_string())));
        match found {
            Some(Ok(markers)) => Value::Array(markers.into_iter().map(marker_json).collect()),
            Some(Err(why)) => {
                self.host.fail(why);
                json!([])
            }
            None => json!([]),
        }
    }
    fn prompt_numbers(&self, thread: &[Value], machine_ids: &[String]) -> Map<String, Value> {
        let machine = machine_ids.iter().cloned().collect();
        prompt_number::prompt_numbers(thread, Some(&machine))
            .unwrap_or_default()
            .into_iter()
            .map(|(id, n)| (id, json!(n)))
            .collect()
    }
    fn as_replayed(&self, row: Value, session_key: &str) -> Value {
        let stream = self.stream_of_row(session_key, &row);
        // The row was written before it was read, and the text laid over it is of a moment later.
        if stream.as_ref().is_some_and(|s| s.replayed_blocks.is_none()) {
            let said = |key: &str| row[key].as_str().unwrap_or_default().to_string();
            let (mut content, mut thinking) = (said("content"), said("thinking"));
            let mut row = row;
            stream_catchup_frame::in_step(&mut row, &mut content, &mut thinking);
            row["content"] = content.into();
            if !thinking.is_empty() {
                row["thinking"] = thinking.into();
            }
            return row;
        }
        stream_catchup_frame::as_replayed(&row, stream.as_ref())
    }
    fn with_live_tool_tails(&self, row: Value, session_key: &str) -> Value {
        match self.stream_of_row(session_key, &row) {
            Some(stream) => stream_catchup_frame::with_live_tool_tails(&row, &stream.live_tool_tails),
            None => row,
        }
    }
    fn quota_pct(&self, row: &Value, session_key: &str) -> Option<f64> {
        let mut known = self.provider.lock().unwrap_or_else(|p| p.into_inner());
        if known.as_ref().is_none_or(|(key, _)| key != session_key) {
            let topic = self.host.topic_by_session_key(session_key);
            *known = Some((session_key.to_string(), topic.and_then(|t| t["provider"].as_str().map(str::to_string))));
        }
        message_quota_pct(&self.host.app, row, known.as_ref().and_then(|(_, provider)| provider.as_deref()))
    }
    fn lean_row(&self, row: Value) -> Value {
        lean_tool_call::lean_row_for_history(row)
    }
    fn with_media_sizes(&self, row: Value) -> Value {
        match self.host.app.services.find::<ChatMedia>() {
            Some(media) => media.with_media_sizes(row),
            None => {
                self.host.not_wired("server-chat-around::MediaSizer (ChatMedia)");
                row
            }
        }
    }
    /// No provider of Bun implements `getHistory`: there is nothing to migrate from.
    fn provider_history(&self, _session_key: &str, _limit: f64) -> Result<Option<Value>, String> {
        Ok(None)
    }
    fn sessions_dir(&self) -> PathBuf {
        std::env::var_os("SESSIONS_DIR").map(PathBuf::from).unwrap_or_else(|| {
            topics_server_core::dirs::app_data_dir().join("agents/main/sessions")
        })
    }
    fn read_transcript(&self, path: &Path) -> Result<Option<String>, String> {
        match std::fs::read_to_string(path) {
            Ok(text) => Ok(Some(text)),
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => read_gzipped_transcript(path).map_err(|e| e.to_string()),
            Err(error) => Err(error.to_string()),
        }
    }
    fn append_chat_find(&self, result: &mut Value, messages: &[Value], query: &str, match_case: bool) {
        let part = |name: &str| match name {
            "thinking" => "thinking",
            "tool" => "tool",
            _ => "text",
        };
        let hits = result["hits"].as_array().into_iter().flatten().map(|h| ChatFindHit {
            message_id: h["messageId"].as_str().unwrap_or_default().into(),
            part: part(h["part"].as_str().unwrap_or_default()),
            tool_call_id: h["toolCallId"].as_str().map(str::to_string),
            offset: h["offset"].as_u64().unwrap_or(0) as usize,
        });
        let mut found = ChatFindResult { total: result["total"].as_u64().unwrap_or(0) as usize, hits: hits.collect(), truncated: result["truncated"] == true };
        shared_chat_find::append_chat_find(&mut found, messages, query, match_case, None);
        if let Ok(next) = serde_json::to_value(found) {
            *result = next;
        }
    }
}

impl MovePorts for Ports<'_> {
    fn agent_auth_ok(&self, headers: &HeaderMap) -> bool {
        self.headers_auth(headers)
    }
    fn signer_is_human(&self, headers: &HeaderMap) -> bool {
        Person::new(&self.host.app, &self.host.ctx).signer_is_human(headers)
    }
    fn is_verified_person(&self, headers: &HeaderMap) -> bool {
        Person::new(&self.host.app, &self.host.ctx).verified(self.method, self.target, headers, self.body)
    }
    fn person_only_body(&self, action: &str) -> Value {
        crate::wire::chat_around::person::Person::only_body(action)
    }
    fn client_project_path_refusal(&self, headers: &HeaderMap, path: &str) -> Option<String> {
        if self.host.ctx.caller.device.is_none() || self.headers_auth(headers) {
            return None;
        }
        (!crate::wire::files::device_may_name(&self.host.app, path)).then(|| "path must be inside a known project".into())
    }
    fn canonical_project_path(&self, path: &str) -> String {
        topics_server_shared::server::canonical_project_path::canonical_project_path(path, &self.host.ctx.home.to_string_lossy())
    }
    fn move_chat(&self, actor: &Value, topic_id: &str, to: &Value, may_widen: bool) -> Value {
        let text = |k: &str| actor[k].as_str().unwrap_or_default().to_string();
        let actor = match actor["kind"].as_str() {
            Some("agent") => chat_move::MoveActor::Agent { session_key: text("sessionKey") },
            _ => chat_move::MoveActor::Person { label: text("label") },
        };
        let Some(db) = self.host.open_reader() else { return Value::Null };
        match chat_move::move_chat(&db, self, &actor, topic_id, &ChatDestination::from_json(to), may_widen, &now_iso()) {
            Ok(m) => json!({ "ok": true, "topic": m.topic, "undo": m.undo.to_json(), "changed": m.changed }),
            Err(e) => json!({ "ok": false, "status": e.status, "error": e.error, "code": e.code }),
        }
    }
    fn has_move_grant(&self, session_key: &str) -> bool {
        self.host.read(|db| Ok(chat_move::has_move_grant(db, session_key))).unwrap_or(false)
    }
    fn set_move_grant(&self, session_key: &str, granted: bool, by: &str) {
        let (key, by) = (session_key.to_string(), by.to_string());
        self.host.write(move |db| chat_move::set_move_grant(db, &key, granted, &by, &now_iso()));
    }
}

impl ChatMoveHost for Ports<'_> {
    fn topic_by_id(&self, id: &str) -> Option<Value> {
        self.host.topic_by_id(id)
    }
    fn topic_by_session_key(&self, session_key: &str) -> Option<Value> {
        self.host.topic_by_session_key(session_key)
    }
    fn save_topic(&self, topic: &Value) -> Result<(), String> {
        self.host.save_topic(topic);
        self.host.failure().map_or(Ok(()), |(_, why)| Err(why))
    }
    fn reopen(&self, topic_id: &str) {
        use topics_server_chat_api::ports::TopicsPorts;
        super::super::topics::ports(self.host).reopen_topic_fully(topic_id);
    }
    fn announce(&self, topic_id: &str) {
        if let Some(topic) = self.host.topic_by_id(topic_id) {
            self.host.broadcast(json!({ "type": "topic:updated", "topic": topic }));
        }
    }
    fn is_global_coordinator(&self, session_key: &str) -> bool {
        self.host.is_global_orchestrator_session(session_key)
    }
    fn cwd_of(&self, topic: &Value) -> String {
        topic["projectPath"].as_str().filter(|p| !p.is_empty()).map(str::to_string).unwrap_or_else(|| self.host.app.root.to_string_lossy().into_owned())
    }
    fn list_if_only_project_chat(&self, topic: &mut Value) {
        use topics_server_chat_api::ports::TopicsPorts;
        super::super::topics::ports(self.host).list_topic_in_project(topic, false);
    }
    fn parent_of(&self, session_key: &str) -> Option<String> {
        let sql = "SELECT parent_session_key FROM subagents WHERE id = ?1 OR session_key = ?1 LIMIT 1";
        self.host.read(|db| db.query_row(sql, [session_key], |r| r.get::<_, Option<String>>(0)).optional())?.flatten()
    }
    fn subagent_row(&self, session_key: &str) -> Option<SubagentRow> {
        let sql = "SELECT id, parent_session_key, state FROM subagents WHERE session_key = ? LIMIT 1";
        self.host.read(|db| {
            db.query_row(sql, [session_key], |r| {
                Ok(SubagentRow { id: r.get(0)?, parent_session_key: r.get::<_, Option<String>>(1)?.unwrap_or_default(), state: r.get::<_, Option<String>>(2)?.unwrap_or_default() })
            })
            .optional()
        })?
    }
    fn pending_results(&self, row_id: &str) -> usize {
        self.host.read(|db| Ok(subagent_store::pending_results_of(db, row_id).len())).unwrap_or(0)
    }
    fn release_subagent(&self, row_id: &str) -> Result<(), String> {
        let (id, waiters) = (row_id.to_string(), Waiters::of(&self.host.app));
        self.host.write(move |db| {
            subagent_store::release_subagent_row(db, &waiters, &id);
            Ok(())
        });
        self.host.failure().map_or(Ok(()), |(_, why)| Err(why))
    }
    fn reparent_subagent(&self, row_id: &str, parent_session_key: &str) -> Result<(), String> {
        let (id, parent, waiters) = (row_id.to_string(), parent_session_key.to_string(), Waiters::of(&self.host.app));
        self.host.write(move |db| {
            subagent_store::reparent_subagent(db, &waiters, &id, &parent);
            Ok(())
        });
        self.host.failure().map_or(Ok(()), |(_, why)| Err(why))
    }
    fn adopt_chat(&self, chat: &AdoptedChat) -> bool {
        let chat = subagent_store::AdoptedChat {
            id: chat.id.clone(),
            session_key: chat.session_key.clone(),
            parent_session_key: chat.parent_session_key.clone(),
            name: chat.name.clone(),
            cwd: chat.cwd.clone(),
            adopted_by: chat.adopted_by.clone(),
        };
        let waiters = Waiters::of(&self.host.app);
        self.host.write(move |db| Ok(subagent_store::adopt_chat(db, &waiters, &chat, &now_iso()))).unwrap_or(false)
    }
}

/// The chat that waits on a sub-agent: its waits are read again, on a thread of their own.
struct Waiters(std::sync::Weak<crate::App>, tokio::runtime::Handle);

impl Waiters {
    fn of(app: &Arc<crate::App>) -> Self {
        Self(Arc::downgrade(app), tokio::runtime::Handle::current())
    }
}

impl SubagentWaitEvents for Waiters {
    fn note_subagent_wait_changed(&self, parent_session_key: Option<&str>) {
        let Some((app, parent)) = self.0.upgrade().zip(parent_session_key.map(str::to_string)) else { return };
        self.1.spawn_blocking(move || crate::wire::agents_around::sync_waits(&app, &parent));
    }
}

impl MachineMarks for Ports<'_> {
    fn has_machine_mark(&self, blocks: Option<&Value>) -> bool {
        prompt_number::has_machine_mark(blocks)
    }
}

impl DirectProviders for Ports<'_> {
    fn is_direct_provider_name(&self, name: &str) -> bool {
        name.starts_with("direct-")
    }
}

impl Ports<'_> {
    /// The cleanup of a side question walks every table and sets a pragma, which
    /// `Db::write` refuses: it takes a connection of its own, as the sweep at boot does.
    fn sweeper(&self) -> Option<Connection> {
        let path = self.host.read(|db| Ok(db.path().map(str::to_string)))??;
        let db = Connection::open(path).and_then(|mut db| {
            db.busy_timeout(std::time::Duration::from_secs(10))?;
            db.pragma_update(None, "foreign_keys", true)?;
            // As the writer of `server-core`: a transaction that reads first must still write.
            db.set_transaction_behavior(topics_server_core::rusqlite::TransactionBehavior::Immediate);
            Ok(db)
        });
        db.map_err(|e| self.host.fail(e)).ok()
    }
}

impl SideHost for Ports<'_> {
    fn prefix(&self) -> String {
        shared_chat_fork::SIDE_QUESTION_TOPIC_PREFIX.to_string()
    }
    fn is_streaming(&self, session_key: &str) -> bool {
        self.streaming(session_key).is_some()
    }
    /// `discardEphemeralSession`: the private session and its transcript.
    fn discard_session(&self, session_key: &str) -> Result<(), String> {
        let engine = self.claude_engine().ok_or("Claude provider cannot discard ephemeral sessions")?;
        tokio::runtime::Handle::current().block_on(engine.discard_ephemeral_session(session_key)).map_err(|e| e.to_string())
    }
    /// `stopTopicProcessesAndPreview`.
    fn stop_processes(&self, topic_id: &str) {
        match self.host.app.services.find::<ChatWiring>() {
            // TERM is out before the call returns; the preview comes down on its own.
            Some(chats) => chats.stop_topic_processes_and_preview(topic_id),
            None => self.host.skipped("server-review::ChatPreviewWiring"),
        }
    }
    fn topic(&self, db: &Connection, id: &str) -> Option<SideTopic> {
        db.query_row("SELECT id, session_key, created_at FROM topics WHERE id = ?", [id], |r| {
            Ok(SideTopic { id: r.get(0)?, session_key: r.get(1)?, created_at: r.get(2)? })
        })
        .optional()
        .ok()
        .flatten()
    }
    fn now_ms(&self) -> f64 {
        topics_server_core::js::now_ms() as f64
    }
}

/// The registry of the coordinator writes inside its own transaction: the topic
/// goes in the same one.
struct Coordinator {
    template: Value,
}

impl OrchestratorHost for Coordinator {
    fn topic_by_id(&self, db: &Connection, id: &str) -> Option<Value> {
        topic_rows::topic_by_id(db, &Codec, id).ok().flatten()
    }
    /// Inside the registry's transaction, where `save_single_topic` cannot open its own.
    fn save_topic(&self, db: &Connection, topic: &Value) -> Result<(), String> {
        if db.is_autocommit() {
            return topic_rows::save_single_topic(db, topic).map_err(|e| e.to_string());
        }
        let text = |k: &str| topic[k].as_str().filter(|t| !t.is_empty());
        db.execute(
            "INSERT INTO topics (id, name, slug, session_key, color, icon, system_prompt, project_path, sort_order, autonomy_level, provider, model, archived, created_at, updated_at) \
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?15) \
             ON CONFLICT(id) DO UPDATE SET name = ?2, slug = ?3, session_key = ?4, color = ?5, icon = ?6, system_prompt = ?7, project_path = ?8, sort_order = ?9, autonomy_level = ?10, provider = ?11, model = ?12, archived = ?13, updated_at = ?15",
            params![
                text("id"), text("name"), text("slug"), text("sessionKey"), text("color"), text("icon"), text("systemPrompt"), text("projectPath"),
                topic["sortOrder"].as_i64().unwrap_or(0), text("autonomyLevel").unwrap_or("auto-apply"), text("provider"), text("model"),
                topic["archived"] == true, text("createdAt"), text("updatedAt")
            ],
        )
        .map(drop)
        .map_err(|e| e.to_string())
    }
    fn create_topic(&self) -> Result<Value, String> {
        Ok(self.template.clone())
    }
    fn now_iso(&self) -> String {
        now_iso()
    }
}

impl OrchestratorPorts for Ports<'_> {
    fn count_topics(&self) -> i64 {
        self.host.read(topic_rows::count_topics).unwrap_or(0)
    }
    fn is_guest(&self, _headers: &HeaderMap) -> bool {
        self.host.ctx.caller.role == Some(topics_server_core::Role::Guest)
    }
    fn ensure_global_orchestrator_session(&self, template: Value) -> Result<Value, String> {
        let coordinator = Coordinator { template };
        let done = self.host.write(move |db| Ok(orchestrator::ensure_global_orchestrator_session(db, &coordinator).map_err(|e| format!("{e:?}"))));
        let (topic, created) = done.ok_or("the database refused the write")??;
        Ok(json!({ "topic": topic, "created": created }))
    }
    fn present_global_orchestrator_topic(&self, topic: &Value) -> Value {
        self.host.read(|db| Ok(orchestrator::present_global_orchestrator_topic(db, topic.clone()))).unwrap_or_else(|| topic.clone())
    }
    fn reopen_attention(&self, topic_id: &str) {
        self.attention(|store| {
            store.set_closed(&topic_subject(topic_id), Some(false), None, None);
        });
    }
}

impl SessionControlHost for Ports<'_> {
    fn topic_by_id(&self, id: &str) -> Option<Value> {
        self.host.topic_by_id(id)
    }
    fn count_topics(&self) -> i64 {
        self.host.read(topic_rows::count_topics).unwrap_or(0)
    }
    fn child_policy_pin(&self, parent_policy: Option<&str>, parent_project: Option<&str>, child_project: Option<&str>) -> Option<&'static str> {
        self.host.read(|db| Ok(permission_policy::child_policy_pin(db, parent_policy, parent_project, child_project))).flatten()
    }
    fn live_topics(&self) -> Vec<Value> {
        let filter = topic_rows::Filter { archived: Some(false), list_shape: false };
        let data = self.host.read(|db| topic_rows::load_topics(db, &Codec, filter)).unwrap_or(Value::Null);
        data["topics"].as_object().into_iter().flatten().map(|(_, t)| t.clone()).collect()
    }
    fn save_topic(&self, topic: &Value) -> Result<(), String> {
        ChatMoveHost::save_topic(self, topic)
    }
    fn slugify(&self, name: &str) -> String {
        topics_server_chat_around::utils::slugify(name)
    }
    fn broadcast(&self, frame: Value) {
        self.host.broadcast(frame);
    }
    fn new_id(&self) -> String {
        uuid_v4()
    }
    fn now_iso(&self) -> String {
        now_iso()
    }
}

impl SessionControlPorts for Ports<'_> {
    fn terminal_session(&self, session_key: &str) -> Option<Value> {
        let Some(terminals) = self.host.app.services.find::<TerminalsHandle>() else {
            self.host.not_wired("server-terminals::TerminalsHandle");
            return None;
        };
        terminals.0.get(session_key).map(|t| json!({ "id": t.id, "name": t.name }))
    }
    fn switch_topic(&self, current: &Value, target_id: &str) -> Value {
        match session_control_core::switch_topic_core(current, target_id, self) {
            SwitchTopicResult::Ok { to_topic_id } => json!({ "ok": true, "toTopicId": to_topic_id }),
            SwitchTopicResult::Err { code, message } => json!({ "ok": false, "code": code, "message": message }),
        }
    }
    fn create_topic(&self, current: &Value, title: &str) -> Value {
        session_control_core::create_topic_core(current, title, self).unwrap_or_else(|why| {
            self.host.fail(why);
            Value::Null
        })
    }
    /// `scaffoldProject`: beside the known projects, else in the workspace.
    fn scaffold_project(&self, name: &str) -> Result<(String, bool), String> {
        let ports = super::super::topics::ports(self.host);
        let workspace = projects::workspace_dir(&ports).to_string_lossy().into_owned();
        let db = self.host.open_reader().ok_or("the database is not there")?;
        let known = projects::known_project_paths(&ports, &db).map_err(|e| e.to_string())?;
        drop(db);
        let (name, home) = (name.to_string(), self.host.ctx.home.to_string_lossy().into_owned());
        // A registration nobody signs: a chat it would loosen is pinned to the policy it had.
        let done = self.host.write(move |db| {
            Ok(permission_policy::write_keeping_policies(db, || project_path_resolver::scaffold_new_project(&ProjectIds, Some(db), &name, &workspace, &home, &known)))
        });
        done.ok_or("the database refused the write")?.map(|made| (made.dir, made.exists))
    }
    fn bind_topic_to_project(&self, topic_id: &str, dir: &str, focus: bool, gesture: bool) -> bool {
        projects::bind_topic_to_project(&super::super::topics::ports(self.host), topic_id, dir, focus, gesture)
    }
    fn move_terminal_pane_to_project(&self, terminal: &Value, dir: &str) {
        let text = |k: &str| terminal[k].as_str().unwrap_or_default().to_string();
        let (id, name, dir, now) = (text("id"), text("name"), dir.to_string(), topics_server_core::js::now_ms());
        let frames = self.host.write(move |db| {
            let mut frames = Vec::new();
            let moved = relocate_pane::move_terminal_pane_to_project(db, &PaneKeys, &mut |frame| frames.push(frame), &id, Some(&name), &dir, now);
            Ok((frames, moved.map(drop).map_err(|e| e.to_string())))
        });
        let Some((frames, moved)) = frames else { return };
        for frame in frames {
            self.host.broadcast(frame);
        }
        // Bun throws where the layout cannot be rewritten.
        if let Err(error) = moved {
            self.host.fail(error);
        }
    }
    fn resolve_project_ref(&self, reference: &str, trust_raw_paths: bool) -> Option<String> {
        let db = self.host.open_reader()?;
        let found = projects::resolve_project_ref(&super::super::topics::ports(self.host), &db, reference, trust_raw_paths).unwrap_or_else(|why| {
            self.host.fail(why);
            None
        });
        found.filter(|dir| !trust_raw_paths || self.client_project_path_refusal(self.headers, dir).is_none())
    }
    /// Fire and forget: the hub is asked off this thread.
    fn seed_chat_project_unless_card(&self, session_key: &str, name: &str) {
        if !register_chat_project(&self.host.app, session_key, name) {
            self.host.skipped("server-metering::HubBudget::seed_chat_project");
        }
    }
}

/// A project a chat made gets its share on the usage hub; one a card made has the card's. Both roads to a new
/// project end here: the route, and the tool of a turn with a key of its own. `false`: nobody holds the shares.
pub(in crate::wire::chat_api) fn register_chat_project(app: &crate::App, session_key: &str, name: &str) -> bool {
    // A lookup that fails counts as a chat, as in Bun.
    let card = app.ctx.db.read_blocking(|db| Ok(agent_census::board_task_for_session(db, session_key).ok().flatten()));
    if card.ok().flatten().is_some() {
        return true;
    }
    let Some(hub) = app.services.find::<HubBudget>() else { return false };
    let name = name.to_string();
    tokio::runtime::Handle::current().spawn_blocking(move || {
        if hub.seed_chat_project(&name) == "failed" {
            eprintln!("[hub-project-budget] could not register {name} on the hub");
        }
    });
    true
}

impl CommandPorts for Ports<'_> {
    fn default_model_of_provider(&self, provider: Option<&str>) -> Option<String> {
        let registry = self.registry()?;
        let declared = command_routing::declared_provider_name(provider, registry.default_name().as_deref())?;
        registry.try_get(Some(&declared))?.default_model()
    }
    fn load_local_messages(&self, session_key: &str) -> Vec<Value> {
        self.host.thread(|t| t.load_active_thread(session_key, LoadOpts { with_blocks: true, with_tool_calls: true, with_tool_outputs: true })).map(values).unwrap_or_default()
    }
    fn save_local_messages(&self, session_key: &str, messages: &[Value]) {
        let (key, messages) = (session_key.to_string(), objects(messages));
        self.host.thread_write(move |t| t.save_local_messages(&key, &messages));
    }
    fn base_dir(&self) -> PathBuf {
        self.host.app.root.clone()
    }
    fn consume_fork(&self, session_key: &str) {
        let key = session_key.to_string();
        self.host.write(move |db| chat_fork_store::consume_fork(db, &key));
    }
    /// Every provider of this server takes `reset_session` (a no-op for those
    /// that keep nothing), and none of Bun's has `sendToSession`.
    fn clear_action(&self, session_key: &str) -> String {
        match self.session_provider(session_key) {
            Ok(_) => "reset".into(),
            Err(why) => {
                self.host.fail(format!("Command failed: {why}"));
                "none".into()
            }
        }
    }
    fn reset_provider_session(&self, session_key: &str) -> Result<(), String> {
        let provider = self.session_provider(session_key)?;
        tokio::runtime::Handle::current().block_on(provider.reset_session(session_key)).map_err(|e| e.to_string())
    }
    /// Unreachable: `clear_action` never answers `in-band`.
    fn send_to_session(&self, _session_key: &str, _text: &str) -> Result<(), String> {
        Err("no provider takes a command inside its session".into())
    }
    fn refresh_and_say(&self, topic: &Value, what: &str) -> Map<String, Value> {
        let mut pending = Map::new();
        match self.resolve(Some(topic)) {
            Ok(provider) => {
                if let Some(waits) = tokio::task::block_in_place(|| refresh_and_say_change(&self.host.app, topic, &*provider, what)) {
                    pending.insert("pending".into(), waits.into());
                }
            }
            Err(why) => eprintln!("[topics] refreshSessionConfig failed for {}: {why}", topic["sessionKey"].as_str().unwrap_or_default()),
        }
        pending
    }
    /// Only the native engine compacts on request.
    fn compact_now(&self, session_key: &str) -> Option<Compaction> {
        let nothing = |busy, before| Some(Compaction { compacted: false, busy, before, after: before });
        let provider = match self.session_provider(session_key) {
            Ok(provider) => provider,
            Err(why) => {
                self.host.fail(format!("Command failed: {why}"));
                return nothing(false, 0.0);
            }
        };
        if provider.name() != "topics" {
            return None;
        }
        let Some(engine) = self.host.app.services.find::<NativeAgent>().and_then(|agent| agent.current()) else {
            self.host.not_wired("server-native-agent::NativeAgent::current");
            return nothing(false, 0.0);
        };
        match engine.compact_now(session_key) {
            Ok(CompactNow::Compacted { before, after }) => Some(Compaction { compacted: true, busy: false, before: before as f64, after: after as f64 }),
            Ok(CompactNow::Busy) => nothing(true, 0.0),
            Ok(CompactNow::Nothing { before }) => nothing(false, before as f64),
            Err(why) => {
                self.host.fail(format!("Command failed: {why}"));
                nothing(false, 0.0)
            }
        }
    }
    fn insert_compaction_marker(&self, marker: Value) -> Value {
        let text = |v: &Value| v.as_str().map(str::to_string);
        let input = compaction_markers::NewMarker {
            session_key: text(&marker["sessionKey"]).unwrap_or_default(),
            topic_id: text(&marker["topicId"]),
            after_message_id: text(&marker["afterMessageId"]),
            trigger: text(&marker["marker"]["trigger"]).unwrap_or_default(),
            pre_tokens: marker["marker"]["preTokens"].as_f64(),
            post_tokens: marker["marker"]["postTokens"].as_f64(),
        };
        let stored = self.host.write(move |db| {
            Ok(compaction_markers::insert_compaction_marker_if_new(db, &topics_server_db::SystemEnv, &input).map_err(|e| e.to_string()))
        });
        match stored {
            Some(Ok(stored)) => marker_json(stored),
            Some(Err(why)) => {
                self.host.fail(format!("Command failed: {why}"));
                Value::Null
            }
            None => Value::Null,
        }
    }
    fn reasoning_message(&self, provider: Option<&str>) -> String {
        let default = self.registry().and_then(|r| r.default_name());
        command_routing::reasoning_elsewhere_message(command_routing::declared_provider_name(provider, default.as_deref()).as_deref())
    }
    fn workspace_projects(&self) -> Vec<String> {
        self.project_dirs()
    }
    fn project_id_for_topic(&self, topic_id: &str) -> Option<String> {
        projects::project_id_for_topic(&super::super::topics::ports(self.host), topic_id)
    }
    /// Unreachable: `/api/processes` is registered by the fleet wiring, not here.
    fn topic_command_processes(&self, _topic_id: &str) -> Vec<Value> {
        self.host.not_wired("server-fleet::topic_command_processes");
        Vec::new()
    }
    /// No provider of Bun implements `listSessions`.
    fn list_provider_sessions(&self, _topic_id: &str) -> Result<Option<Value>, String> {
        Ok(None)
    }
    fn subagent_processes(&self, _sessions: &Value) -> Vec<Value> {
        Vec::new()
    }
    fn live_children(&self) -> Value {
        live_children_of(&Strip(self))
    }
    fn live_work(&self, topic: &Value) -> Value {
        let text = |k: &str| topic[k].as_str().unwrap_or_default();
        live_work_of(text("id"), text("sessionKey"), &Strip(self))
    }
}

impl ForkPorts for Ports<'_> {
    fn is_side_question_topic_id(&self, id: &str) -> bool {
        shared_chat_fork::is_side_question_topic_id(id)
    }
    fn side_question_topic_id(&self, uuid: &str) -> String {
        format!("{}{uuid}", shared_chat_fork::SIDE_QUESTION_TOPIC_PREFIX)
    }
    fn delete_side_question(&self, topic: &Value) -> Result<(), String> {
        let text = |k: &str| topic[k].as_str().unwrap_or_default().to_string();
        let side = SideTopic { id: text("id"), session_key: text("sessionKey"), created_at: text("createdAt") };
        let db = self.sweeper().ok_or("the database is not there")?;
        side_question::delete_side_question(&db, self, &side)
    }
    fn cleanup_stale_side_questions(&self) -> Result<i64, String> {
        let db = self.sweeper().ok_or("the database is not there")?;
        side_question::cleanup_stale_side_questions(&db, self).map(|n| n as i64).map_err(|e| e.to_string())
    }
    fn is_streaming(&self, session_key: &str) -> bool {
        self.streaming(session_key).is_some()
    }
    fn has_limited_tools(&self, session_key: &str) -> bool {
        self.host.read(|db| chat_tools::read_chat_tools(Some(db), session_key)).flatten().is_some()
    }
    fn resolve_fork_provider(&self, topic: &Value) -> Result<String, String> {
        self.resolve(Some(topic)).map(|p| p.name().to_string())
    }
    fn fork_mode_for(&self, provider: &str) -> Option<String> {
        shared_chat_fork::fork_mode_for(Some(provider), self).map(str::to_string)
    }
    fn load_active_thread(&self, session_key: &str) -> Vec<Value> {
        CommandPorts::load_local_messages(self, session_key)
    }
    fn fork_point_index(&self, thread: &[Value]) -> Option<usize> {
        chat_fork::fork_point_index(thread, self)
    }
    fn requested_chat_tools(&self, tools: &Value) -> Result<Option<Vec<String>>, ()> {
        chat_tools::requested_chat_tools(Some(tools).filter(|t| !t.is_null()))
    }
    /// `provider.forkPoint?.(...)`: Claude Code and Codex have one.
    fn fork_point(&self, session_key: &str, at_text: Option<&str>) -> Option<Value> {
        let provider = self.session_provider(session_key).map_err(|why| self.host.fail(why)).ok()?;
        match provider.name() {
            "claude-code" => {
                let Some(engine) = self.claude_engine() else {
                    self.host.not_wired("server-claude-code::ClaudeCodeProvider::fork_point");
                    return None;
                };
                engine.fork_point(session_key, at_text).map(|(id, at, text)| json!({ "ref": id, "at": at, "text": text }))
            }
            "codex" => {
                let root = codex::session::sessions_root(|k| std::env::var(k).ok());
                let found = tokio::runtime::Handle::current().block_on(codex::fork::fork_point(&self.host.ctx.db, &root, session_key));
                found.map_err(|e| self.host.fail(e)).ok().flatten().map(|(id, at)| json!({ "ref": id, "at": at }))
            }
            _ => None,
        }
    }
    fn cli_fork_blocker(&self, thread: &[Value], point: usize, last: Option<&Value>) -> Option<String> {
        let last = last.map(|l| chat_fork::TranscriptPoint { uuid: l["uuid"].as_str().unwrap_or_default().into(), text: l["text"].as_str().unwrap_or_default().into() });
        chat_fork::cli_fork_blocker(thread, point, Some(last.as_ref())).map(str::to_string)
    }
    fn copy_thread_for_fork(&self, thread: &[Value]) -> Vec<Value> {
        chat_fork::copy_thread_for_fork(thread).unwrap_or_else(|why| {
            self.host.fail(why);
            Vec::new()
        })
    }
    fn slugify(&self, name: &str) -> String {
        topics_server_chat_around::utils::slugify(name)
    }
    fn count_topic_rows(&self) -> i64 {
        self.host.read(topic_rows::count_topics).unwrap_or(0)
    }
    fn write_fork(&self, plan: &Value) {
        let plan = plan.clone();
        let Some(prompt) = self.host.prompt() else { return };
        self.host.write(move |db| {
            // `save_single_topic` has its own transaction; what follows has one of its own.
            topic_rows::save_single_topic(db, &plan["topic"])?;
            let text = |v: &Value| v.as_str().map(str::to_string);
            let key = plan["topic"]["sessionKey"].as_str().unwrap_or_default();
            let transaction = db.unchecked_transaction()?;
            let messages = objects(plan["messages"].as_array().map_or(&[][..], Vec::as_slice));
            if !messages.is_empty() {
                if let Err(error) = prompt.thread(&transaction).save_local_messages(key, &messages) {
                    eprintln!("[fork] {key}: the copy of the thread failed: {error}");
                    return Err(rusqlite::Error::ExecuteReturnedResults);
                }
            }
            let fork = &plan["fork"];
            chat_fork_store::insert_chat_fork(
                &transaction,
                &chat_fork_store::ChatForkRow {
                    session_key: key.to_string(),
                    parent_topic_id: text(&fork["parentTopicId"]).unwrap_or_default(),
                    parent_name: text(&fork["parentName"]).unwrap_or_default(),
                    fork_point_message_id: text(&fork["forkPointMessageId"]).unwrap_or_default(),
                    runtime: text(&fork["runtime"]).unwrap_or_default(),
                    parent_ref: text(&fork["parentRef"]),
                    parent_at: text(&fork["parentAt"]),
                    branch_ref: text(&fork["branchRef"]),
                    created_at: text(&fork["createdAt"]).unwrap_or_default(),
                },
            )?;
            if let Some(tools) = plan["tools"].as_array() {
                let tools: Vec<String> = tools.iter().filter_map(text).collect();
                chat_tools::insert_chat_tools(&transaction, key, &tools, fork["createdAt"].as_str().unwrap_or_default())?;
            }
            let session = &plan["claudeSession"];
            if !session.is_null() {
                transaction.execute(
                    "INSERT INTO claude_code_sessions (session_key, claude_session_id, created_at, updated_at) VALUES (?1, ?2, ?3, ?3)",
                    params![key, session["claudeSessionId"].as_str(), session["createdAt"].as_str()],
                )?;
            }
            transaction.commit()
        });
    }
}

/// Edit and regenerate: a new sibling and its reply. Without a provider
/// registry nothing is written.
impl EditPorts for Ports<'_> {
    fn get_message_by_id(&self, id: &str) -> Option<Value> {
        HistoryPorts::get_message_by_id(self, id)
    }
    fn message_session_key(&self, id: &str) -> Option<String> {
        self.host.thread(|t| t.get_message_session_key(id))?
    }
    fn subagent_by_session_key(&self, session_key: &str) -> Option<Value> {
        let sql = "SELECT id, runtime FROM subagents WHERE session_key = ? LIMIT 1";
        self.host.read(|db| db.query_row(sql, [session_key], |r| Ok(json!({ "id": r.get::<_, String>(0)?, "runtime": r.get::<_, Option<String>>(1)? }))).optional())?
    }
    fn is_adopted_subagent(&self, id: &str) -> bool {
        let sql = "SELECT 1 FROM subagents WHERE id = ? AND adopted_by IS NOT NULL";
        self.host.read(|db| db.query_row(sql, [id], |_| Ok(())).optional()).flatten().is_some()
    }
    fn author_of_request(&self, _headers: &HeaderMap) -> Value {
        let device = self.host.ctx.caller.device.as_deref();
        let person = self.host.read(|db| Ok(topics_server_shared::server::orgs::acting_person_id(db, device))).flatten();
        json!({ "authorPersonId": person, "authorDeviceId": device })
    }
    fn create_root_sibling(&self, session_key: &str, role: &str, content: &Value, author: &Value) -> String {
        if self.registry().is_none() {
            return String::new();
        }
        let (session_key, role, content) = (session_key.to_string(), role.to_string(), text_of_content(content));
        let author = author_of(author);
        let id = uuid_v4();
        let written = id.clone();
        self.host.write(move |db| {
            let transaction = db.unchecked_transaction()?;
            let (order, index): (i64, i64) = transaction.query_row(
                "SELECT (SELECT COALESCE(MAX(sort_order), -1) + 1 FROM messages WHERE session_key = ?1), \
                 (SELECT COALESCE(MAX(branch_index), -1) + 1 FROM messages WHERE session_key = ?1 AND parent_id IS NULL)",
                [&session_key],
                |r| Ok((r.get(0)?, r.get(1)?)),
            )?;
            let of_user = role == "user";
            transaction.execute(
                "INSERT INTO messages (id, session_key, role, content, partial, timestamp, sort_order, parent_id, branch_index, author_person_id, author_device_id) \
                 VALUES (?, ?, ?, ?, 0, ?, ?, NULL, ?, ?, ?)",
                params![written, session_key, role, content, now_iso(), order, index, author.person_id.filter(|_| of_user), author.device_id.filter(|_| of_user)],
            )?;
            transaction.execute(
                "INSERT OR REPLACE INTO active_branches (parent_id, session_key, active_branch_index) VALUES ('__root__', ?, ?)",
                params![session_key, index],
            )?;
            transaction.commit()
        });
        id
    }
    fn create_branch_message(&self, session_key: &str, parent_id: &str, content: &Value, author: &Value) -> String {
        if self.registry().is_none() {
            return String::new();
        }
        let (session_key, parent_id, content) = (session_key.to_string(), parent_id.to_string(), text_of_content(content));
        let author = author_of(author);
        let row = self.host.thread_write(move |t| t.create_branch_message(&session_key, &parent_id, "user", &content, &author));
        row.and_then(|r| r.get("id").and_then(Value::as_str).map(str::to_string)).unwrap_or_default()
    }
    fn is_streaming(&self, session_key: &str) -> bool {
        self.streaming(session_key).is_some()
    }
    fn is_turn_open(&self, session_key: &str) -> bool {
        self.ledger(|l| l.is_open(session_key, &[])).unwrap_or(false)
    }
    fn resolve_edit_provider(&self, topic: Option<&Value>) -> Result<String, String> {
        self.resolve(topic).map(|p| p.name().to_string())
    }
    fn has_stream_http(&self, provider: &str) -> bool {
        // The two of Bun that have `streamHTTP`; the others answer with `complete`.
        matches!(provider, "openai" | "claude")
    }
    fn load_active_thread(&self, session_key: &str) -> Vec<Value> {
        CommandPorts::load_local_messages(self, session_key)
    }
    fn told_with_mentions(&self, text: &str, topic: Option<&Value>) -> String {
        let chat = MentionChat::of(topic);
        self.host.read(|db| Ok(mention_facts::told_with_mentions(db, text, &MentionWriter::Person, &chat))).unwrap_or_else(|| text.to_string())
    }
    fn cited_files(&self, thread: &[Value]) -> String {
        let asked: Vec<&str> = thread.iter().filter(|m| m["role"] == "user").filter_map(|m| m["content"].as_str()).collect();
        mention_facts::cited_files_block(&asked, |path| crate::wire::browser_api::allowed_project_path(&self.host.app, path))
    }
    fn regeneration_prompt_block(&self, evidence: &Value) -> String {
        let calls = evidence.as_array().map_or(&[][..], Vec::as_slice);
        let result = |call: &Value| lean_tool_call::tool_call_result_text(call).map(str::to_string);
        regeneration_prompt_block(calls, EvidenceLimits::default(), &result)
    }
    fn assemble_context(&self, session_key: &str, provider: &str, user_content: &Value, message_id: &str, thread: &[Value]) -> Value {
        let content = text_of_content(user_content);
        let history = thread
            .iter()
            .map(|m| HistoryMessage {
                id: m["id"].as_str().unwrap_or_default().to_string(),
                role: m["role"].as_str().unwrap_or_default().to_string(),
                content: m["content"].as_str().unwrap_or_default().to_string(),
                partial: m["partial"] == true,
            })
            .collect();
        let args = AssembleArgs {
            session_key: session_key.to_string(),
            provider_name: provider.to_string(),
            user_message_override: Some(UserMessage { content: content.clone(), message_id: Some(message_id.to_string()) }),
            include_last_user_in_history: false,
            history_override: Some(history),
            ..AssembleArgs::default()
        };
        let envelope = self.host.prompt().and_then(|prompt| self.host.read(|db| assemble_topic_context(db, prompt.context_ports(), &args)));
        let Some(envelope) = envelope else { return json!({ "history": [], "userContent": content }) };
        let payload = adapt_envelope(&envelope, &AdaptOptions::default());
        let history: Vec<Value> = payload.history.unwrap_or_default().iter().map(|m| json!({ "role": m.role, "content": m.content })).collect();
        json!({ "history": history, "userContent": payload.user_content })
    }
    fn complete(&self, provider: &str, session_key: &str, messages: &[Value]) -> Result<String, EditFailure> {
        let provider = self.provider(provider)?;
        let messages = chat_messages(messages)?;
        let options = CompletionOptions { session_key: Some(session_key.to_string()), user_facing: Some(true), ..CompletionOptions::default() };
        let answer = within_five_minutes(provider.complete(messages, options))?.map_err(|e| EditFailure::Other(e.to_string()))?;
        match answer.error {
            Some(error) => Err(EditFailure::Other(error)),
            None => Ok(answer.content),
        }
    }
    fn open_http_stream(&self, provider: &str, _session_key: &str, messages: &[Value]) -> Result<SessionReply, EditFailure> {
        let provider = self.provider(provider)?;
        let messages = chat_messages(messages)?;
        let mut stream = within_five_minutes(provider.stream_http(messages))?
            .ok_or_else(|| EditFailure::Other("the provider has no streaming".into()))?
            .map_err(|e| EditFailure::Other(e.to_string()))?;
        if !(200..300).contains(&stream.status) {
            let mut text = Vec::new();
            while let Some(Ok(chunk)) = tokio::runtime::Handle::current().block_on(next_of(&mut stream.body)) {
                text.extend(chunk);
            }
            return Ok(SessionReply::Refused { status: stream.status, text: String::from_utf8_lossy(&text).into_owned() });
        }
        *self.reply.lock().unwrap_or_else(|p| p.into_inner()) = Some((stream, watch::channel(false).0));
        Ok(SessionReply::Ok)
    }
    fn create_branch_partial(&self, session_key: &str, parent_id: &str) -> String {
        let (session_key, parent_id) = (session_key.to_string(), parent_id.to_string());
        let row = self.host.thread_write(move |t| t.create_branch_partial_message(&session_key, &parent_id));
        row.and_then(|r| r.get("id").and_then(Value::as_str).map(str::to_string)).unwrap_or_default()
    }
    fn finish_row(&self, session_key: &str, row_id: &str, content: &str) {
        let (session_key, row_id) = (session_key.to_string(), row_id.to_string());
        let mut patch = Map::new();
        for (name, value) in [("content", json!(content)), ("partial", json!(false)), ("streamedAt", Value::Null), ("endReason", json!("done"))] {
            patch.insert(name.into(), value);
        }
        self.host.thread_write(move |t| t.update_last_message(&session_key, &patch, Some(&row_id)));
    }
    fn start_stream(&self, session_key: &str, message_id: &str, _provider: &str) {
        let Some(prompt) = self.host.prompt() else { return };
        let stop = self.reply.lock().unwrap_or_else(|p| p.into_inner()).as_ref().map(|r| r.1.clone());
        let abort = stop.map(|stop| Arc::new(move || { let _ = stop.send(true); }) as Arc<dyn Fn() + Send + Sync>);
        let (session, message) = (session_key.to_string(), message_id.to_string());
        self.host.thread(|t| {
            prompt.streams().start_stream(t, &session, &message, abort, false, false);
            Ok(())
        });
    }
    fn turn_started(&self, topic_id: &str) {
        self.attention(|store| {
            store.turn_started(&topic_subject(topic_id), None, None);
        });
    }
    fn turn_ended(&self, topic_id: &str, outcome: Value) {
        self.attention(|store| {
            store.turn_ended(&topic_subject(topic_id), TurnEnd::from_value(&outcome));
        });
    }
    fn update_unread_count(&self, topic_id: &str) {
        topics_server_chat_api::ports::TopicsPorts::update_unread_count(&super::super::topics::ports(self.host), topic_id);
    }
    fn pipe_stream(&self, session_key: &str, topic_id: Option<&str>, message_id: &str) -> Body {
        let taken = self.reply.lock().unwrap_or_else(|p| p.into_inner()).take();
        let Some((stream, stop)) = taken else { return Body::empty() };
        let piped = gateway::pipe(self.host.app.clone(), session_key.to_string(), topic_id.map(str::to_string), message_id.to_string(), stream, stop);
        piped.unwrap_or_else(|error| {
            self.host.fail(error);
            Body::empty()
        })
    }
}

fn text_of_content(content: &Value) -> String {
    content.as_str().map_or_else(|| topics_server_core::js::stringify(content), str::to_string)
}

fn author_of(author: &Value) -> Author {
    let field = |name: &str| author[name].as_str().map(str::to_string);
    Author { person_id: field("authorPersonId"), device_id: field("authorDeviceId") }
}

fn chat_messages(messages: &[Value]) -> Result<Vec<ChatMessage>, EditFailure> {
    serde_json::from_str(&Value::Array(messages.to_vec()).to_string()).map_err(|e| EditFailure::Other(e.to_string()))
}

/// Edit runs on a blocking thread; the provider is asked from there. The clock
/// is a task of the runtime, which a stop drops without a panic.
fn within_five_minutes<T>(work: impl std::future::Future<Output = T>) -> Result<T, EditFailure> {
    tokio::runtime::Handle::current().block_on(async {
        let mut limit = tokio::spawn(tokio::time::sleep(std::time::Duration::from_secs(300)));
        let out = tokio::select! {
            out = work => Ok(out),
            _ = &mut limit => Err(EditFailure::Aborted),
        };
        limit.abort();
        out
    })
}

impl Ports<'_> {
    fn registry(&self) -> Option<Arc<Registry>> {
        let found = self.host.app.services.find::<Registry>();
        if found.is_none() {
            self.host.not_wired("server-providers::Registry");
        }
        found
    }

    /// `resolveProvider(topic)` of `createTopicProviderResolver`.
    fn resolve(&self, topic: Option<&Value>) -> Result<Arc<dyn Provider>, String> {
        let registry = self.registry().ok_or("not wired: server-providers::Registry")?;
        let choice = topic.map(|t| TopicChoice {
            provider: t["provider"].as_str().map(str::to_string),
            model: t["model"].as_str().map(str::to_string),
            topics_routing: t["topicsRouting"].as_bool(),
        });
        let snapshots = self.host.app.services.find::<SnapshotManager>();
        let lookup = RegistryLookup { registry: &registry, snapshot: move || snapshots.as_ref().map_or(Value::Null, |s| s.snapshot()) };
        resolve_topic_provider(choice.as_ref(), &lookup, &ChatRouting).map_err(|e| e.to_string())
    }

    /// `providerForSessionKey`.
    fn session_provider(&self, session_key: &str) -> Result<Arc<dyn Provider>, String> {
        let topic = self.host.topic_by_session_key(session_key);
        if topic.as_ref().and_then(|t| t["id"].as_str()).is_some_and(|id| self.host.is_global_orchestrator_topic(id)) {
            if !self.host.is_eligible_orchestrator_session(session_key) {
                return Err("global coordinator topic invariant violated".into());
            }
            // The coordinator never inherits the mutable default.
            return self.registry().ok_or("not wired: server-providers::Registry")?.get(Some("codex"));
        }
        self.resolve(topic.as_ref())
    }

    fn claude_engine(&self) -> Option<topics_server_claude_code::engine::ClaudeCodeProvider> {
        self.host.app.services.find::<ClaudeCodeEngine>().and_then(|e| e.get())
    }

    fn attention(&self, work: impl FnOnce(&mut AttentionStore)) {
        match self.host.app.services.find::<Mutex<AttentionStore>>() {
            Some(store) => work(&mut store.lock().unwrap_or_else(|p| p.into_inner())),
            None => self.host.skipped("server-attention::AttentionStore"),
        }
    }

    fn provider(&self, name: &str) -> Result<Arc<dyn Provider>, EditFailure> {
        let registry = self.registry().ok_or_else(|| EditFailure::Other("not wired: server-providers::Registry".into()))?;
        registry.get(Some(name)).map_err(EditFailure::Other)
    }
}

struct ProjectIds;

impl BoardIds for ProjectIds {
    fn project_id_for_path(&self, path: &str) -> String {
        project_id_for_path(path)
    }
}

struct PaneKeys;

impl ProjectKeys for PaneKeys {
    fn project_panes_key(&self, project_dir: &str) -> String {
        project_keys::project_panes_key(project_dir)
    }
}

/// What the strip under a chat reads (`server/routes/live-work.ts`).
struct Strip<'a>(&'a Ports<'a>);

fn rows(found: Vec<subagent_store::SubagentRow>) -> Vec<Value> {
    found.into_iter().filter_map(|r| serde_json::to_value(r).ok()).collect()
}

impl Strip<'_> {
    fn subagents(&self) -> Option<Arc<Subagents>> {
        let found = self.0.host.app.services.find::<Subagents>();
        if found.is_none() {
            self.0.host.not_wired("server-subagents::Subagents");
        }
        found
    }
}

impl LiveWorkHost for Strip<'_> {
    fn live_cli_children(&self, parent_key: &str) -> Vec<Value> {
        let host = self.0.host;
        let Some(terminals) = host.app.services.find::<TerminalsHandle>() else {
            host.not_wired("server-terminals::TerminalsHandle");
            return Vec::new();
        };
        let tracker = host.app.services.find::<Tracker>();
        let children = terminals.0.list().into_iter().filter(|t| t.parent_session_key.as_deref() == Some(parent_key));
        children
            .map(|child| {
                let row = host.read(|db| Ok(subagent_store::get_subagent(db, &child.id))).flatten();
                let subagents = self.subagents();
                let phase = subagents.and_then(|s| match &row {
                    Some(row) => s
                        .runtime()
                        .cli_child_phase_now(&row.id, &row.cwd, row.claude_session_id.as_deref(), row.turns_reported)
                        .and_then(|p| serde_json::to_value(p).ok()),
                    None => s.child_phase(&child.id),
                });
                let tool = child.claude_session_id.as_deref().and_then(|id| tracker.as_ref()?.get_session(id)?.last_tool);
                let tool = tool.map(|t| json!({ "name": t["name"], "input": t["input"] }));
                let (name, created_at, reported_at) = match row {
                    Some(row) => (row.name, row.created_at, row.reported_at),
                    None => (child.name, child.created_at, None),
                };
                json!({ "id": child.id, "name": name, "createdAt": created_at, "phase": phase, "busy": child.busy, "reportedAt": reported_at, "tool": tool })
            })
            .collect()
    }
    fn running_subagents(&self, parent_key: Option<&str>) -> Vec<Value> {
        self.0.host.read(|db| Ok(rows(subagent_store::running_subagents(db, parent_key)))).unwrap_or_default()
    }
    fn ended_subagents(&self, parent_key: &str) -> Vec<Value> {
        let now = topics_server_core::js::now_ms();
        self.0.host.read(|db| Ok(rows(subagent_store::ended_subagents(db, parent_key, now)))).unwrap_or_default()
    }
    fn child_phase(&self, id: &str) -> Option<String> {
        self.subagents()?.child_phase(id)?.as_str().map(str::to_string)
    }
    fn has_unreported_turn(&self, id: &str) -> bool {
        self.0.host.read(|db| Ok(subagent_store::last_unreported_turn(db, id))).flatten().is_some()
    }
    fn subagent(&self, id: &str) -> Option<Value> {
        self.0.host.read(|db| Ok(subagent_store::get_subagent(db, id))).flatten().and_then(|r| serde_json::to_value(r).ok())
    }
    fn live_commands(&self, topic_id: &str) -> Value {
        match self.0.host.app.services.find::<Commands>() {
            Some(commands) => Value::Array(commands.live_commands_of(topic_id)),
            None => {
                self.0.host.not_wired("server-fleet::Commands::live_commands_of");
                json!([])
            }
        }
    }
    fn lean_messages(&self, session_key: &str) -> Result<Vec<Value>, Thrown> {
        Ok(self.0.host.thread(|t| t.last_answer(session_key)).map(values).unwrap_or_default())
    }
    fn hydrate_message(&self, message: &mut Value) -> Result<(), Thrown> {
        let mut row = objects(std::slice::from_ref(message));
        self.0.host.thread(|t| t.hydrate_message_bodies(&mut row, true));
        if let Some(row) = row.pop() {
            *message = Value::Object(row);
        }
        Ok(())
    }
    fn summarize_tool_input(&self, name: &str, input: &Value) -> String {
        summarize_tool_input(name, input).unwrap_or_default()
    }
    fn live_work_rows(&self, input: Value) -> Vec<Value> {
        match serde_json::from_value::<LiveWorkInput>(input) {
            Ok(input) => live_work::live_work_rows(&input, topics_server_core::js::now_ms(), live_work::ended_ttl_ms()),
            Err(error) => {
                self.0.host.fail(error);
                Vec::new()
            }
        }
    }
    fn native_child_weight(&self, child: &Value) -> Option<Value> {
        let weights = self.0.host.app.services.get::<ChildWeights>();
        tokio::task::block_in_place(|| weights.native(&self.0.host.app, &self.0.host.ctx, child))
    }
    fn cli_child_weight(&self, child: &Value) -> Option<Value> {
        let weights = self.0.host.app.services.get::<ChildWeights>();
        tokio::task::block_in_place(|| weights.cli(&self.0.host.app, &self.0.host.ctx, child))
    }
    fn subagent_plan(&self, id: &str) -> Option<Value> {
        self.0.host.read(|db| {
            Ok(db
                .query_row(
                    "SELECT estimate_first_ms, estimate_revise_at_ms, estimate_revised_ms FROM subagents WHERE id = ?",
                    [id],
                    |r| Ok((r.get::<_, Option<i64>>(0)?, r.get::<_, Option<i64>>(1)?, r.get::<_, Option<i64>>(2)?)),
                )
                .ok()
                .and_then(|(first, at, revised)| first.filter(|ms| *ms != 0).map(|first| json!({ "firstMs": first, "reviseAtMs": at, "revisedMs": revised }))))
        })?
    }
    fn topic_by_session_key(&self, session_key: &str) -> Option<Value> {
        self.0.host.topic_by_session_key(session_key)
    }
}
