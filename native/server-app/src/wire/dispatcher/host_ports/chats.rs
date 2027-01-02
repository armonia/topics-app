//! The chats of the cards: created, read and judged.

use std::sync::{LazyLock, Mutex, PoisonError};

use serde_json::{json, Value};
use topics_server_capacity::overflow::card_rules::{OverflowCard, RepoPlace};
use topics_server_capacity::overflow::Overflow;
use topics_server_capacity::ports as capacity;
use topics_server_chat::checks::permission_policy::child_policy_pin;
use topics_server_chat::checks::session_control_core::{create_detached_topic, DetachedTopicOptions};
use topics_server_chat::external::bridge_topic_map::BridgeTopicMap;
use topics_server_chat::external::client_chat::{any_live_client_chat, ChatFacts};
use topics_server_chat::ports::{ClientHub, SessionControlHost};
use topics_server_chat::turn::shared_message_blob::decode_col;
use topics_server_chat_around::utils::topics as topic_rows;
use topics_server_core::rusqlite::{params, OptionalExtension};
use topics_server_dispatcher::ports::{CreatedTopic, PortError, PortResult};
use topics_server_metering::api::{DispatchUsageReader, HubBudget, SessionUsage, TranscriptUsageReader};
use topics_server_prompt::service::PromptService;
use topics_server_prompt::thread::LoadOpts;
use topics_server_providers::registry::small::NATIVE_USAGE;
use topics_server_shared::server::delegated_agent_start::{append_delegated_run_audit, delegated_policy_for_task, Appended, AuditEntry};
use topics_server_shared::server::project_identity::canonical_project_identity;
use topics_server_tasks::pure::board_base::project_id_for_path;
use topics_server_tasks::pure::board_parking::TURN_ERROR_PREFIX;
use topics_server_tasks::pure::task_coding_models as models;

use super::super::DispatcherHost;
use crate::wire::attention::bridge_topic_map;
use crate::wire::fleet::machines::repository_key_of_folder;
use crate::wire::project_reads::Ids;
use super::{machine, not_wired, wait};

/// Messages of the chat looked at for what the agent read, from the last: a turn is one or a few.
const READ_TAIL_MESSAGES: usize = 20;

pub(super) fn provider_error(error: models::ProviderError) -> PortError {
    let code = matches!(error, models::ProviderError::Pending { .. }).then(|| models::ProviderError::PENDING_CODE.to_string());
    PortError { message: error.message().to_string(), code, name: None }
}

/// The two rules the text test of a card never reads.
struct Unused;

impl capacity::TaskModels for Unused {
    fn selection(&self, _value: Option<&str>) -> capacity::ModelSelection {
        unreachable!("the mac-only text test does not read capacity::task_model_selection")
    }
    fn is_claude_provider(&self, _provider: &str) -> bool {
        unreachable!("the mac-only text test does not read capacity::claude_coding_providers")
    }
}

impl capacity::NodeCapabilities for Unused {
    fn missing(&self, _capabilities: Option<&capacity::MachineCapabilities>, _requires: &[String]) -> Vec<String> {
        unreachable!("the mac-only text test does not read capacity::missing_capabilities")
    }
    fn os_of_platform(&self, _platform: Option<&str>) -> Option<String> {
        unreachable!("the mac-only text test does not read capacity::os_of_platform")
    }
}

struct Attachments;

impl capacity::CitedAttachments for Attachments {
    fn cited_card_attachments(&self, text: &str) -> Option<String> {
        topics_server_agents_around::api::cited_card_attachments(text)
    }
}

/// Was the card sent back by the red on main after its land.
pub(super) fn reopened_by_main_red(app: &crate::App, comments: &[Value]) -> bool {
    use topics_server_shared::services::red_bounce::{reopened_by_main_red, RedBounceComment};
    let Some(board) = app.services.find::<crate::wire::shared::SharedPorts>() else {
        not_wired("server-app::wire::shared::SharedPorts");
        return false;
    };
    let rows: Vec<RedBounceComment> = comments.iter().filter_map(|c| serde_json::from_value(c.clone()).ok()).collect();
    reopened_by_main_red(&*board, &rows)
}

pub(super) fn mac_only_paths(text: Option<&str>, description: Option<&str>) -> bool {
    let card = OverflowCard { text: text.map(str::to_string), description: description.map(str::to_string), ..Default::default() };
    let rules = Overflow { models: &Unused, nodes: &Unused, attachments: &Attachments, disk_floor_gb: 0.0 };
    rules.names_mac_only_paths(&card, RepoPlace::default())
}

/// The chat store as `createDetachedTopic` uses it.
struct Chats<'a> {
    host: &'a DispatcherHost,
    failed: Mutex<Option<String>>,
}

impl SessionControlHost for Chats<'_> {
    fn topic_by_id(&self, _id: &str) -> Option<Value> {
        None
    }
    fn count_topics(&self) -> i64 {
        self.host.app.ctx.db.read_blocking(topic_rows::count_topics).unwrap_or(0)
    }
    fn child_policy_pin(&self, parent_policy: Option<&str>, parent_project: Option<&str>, child_project: Option<&str>) -> Option<&'static str> {
        self.host.app.ctx.db.read_blocking(|db| Ok::<_, topics_server_core::rusqlite::Error>(child_policy_pin(db, parent_policy, parent_project, child_project))).ok().flatten()
    }
    fn live_topics(&self) -> Vec<Value> {
        Vec::new()
    }
    fn save_topic(&self, topic: &Value) -> Result<(), String> {
        let topic = topic.clone();
        let saved = wait(self.host.app.ctx.db.write(move |db| topic_rows::save_single_topic(db, &topic)))?;
        saved.map_err(|e| e.to_string())
    }
    fn slugify(&self, name: &str) -> String {
        topics_server_chat_around::utils::slugify(name)
    }
    fn broadcast(&self, frame: Value) {
        self.host.app.ctx.events.publish(frame);
    }
    fn new_id(&self) -> String {
        match self.host.card_board() {
            Ok(board) => topics_server_tasks::ports::Clock::uuid(&*board),
            Err(e) => {
                *self.failed.lock().unwrap_or_else(PoisonError::into_inner) = Some(e.message);
                String::new()
            }
        }
    }
    fn now_iso(&self) -> String {
        topics_server_core::js::iso_time(topics_server_core::js::now_ms())
    }
}

/// The part of the metering's hub the client margin reads.
struct Hub(Option<std::sync::Arc<HubBudget>>);

impl ClientHub for Hub {
    fn is_client_folder(&self, folder: Option<&str>) -> bool {
        self.0.as_ref().is_some_and(|hub| hub.is_client_folder(folder, topics_server_core::js::now_ms() as f64))
    }
    fn is_client_token(&self, token: &str) -> bool {
        self.0.as_ref().is_some_and(|hub| hub.is_client_token(Some(token), topics_server_core::js::now_ms() as f64))
    }
}

/// The channel and thread ids the bridge holds for a topic id or a session key.
fn channel_ids(reference: &str, map: &std::path::Path) -> Vec<String> {
    static MAP: LazyLock<BridgeTopicMap> = LazyLock::new(BridgeTopicMap::default);
    MAP.ids_of_topic(reference, map)
}

impl DispatcherHost {
    /// `resolveDispatchTopicIdentity`, then `createDetachedTopic` in the background.
    pub(super) fn create_dispatch_topic(&self, opts: &Value) -> PortResult<CreatedTopic> {
        use topics_server_providers::registry::Registry;
        let snapshot = self.snapshot().map(|(_, s)| s);
        let snapshot = snapshot.as_ref();
        let value = opts["model"].as_str();
        let created = opts["createdAt"].as_str();
        let model = models::task_model_selection(value).model;
        let routing = models::effective_topics_routing(opts["topicsRouting"].as_bool(), value, models::Scope::Task, created);
        let named = opts["provider"].as_str().filter(|p| !p.is_empty());
        let target = match named {
            Some(provider) => topics_server_tasks::side::runs::auto_model::automatic_task_provider(provider, model.as_deref(), snapshot)
                .map_err(|e| PortError { message: e.message, code: Some(e.code), name: None })?,
            None => models::task_provider_for_model(value, snapshot, routing).map_err(provider_error)?,
        };
        let route = models::topics_route(Some(routing), Some(&target), model.as_deref(), snapshot, models::Scope::Task, value, created);
        if route == models::TopicsRoute::Pending {
            return Err(provider_error(models::ProviderError::Pending { provider: "topics".into(), message: "Waiting for topics provider discovery.".into() }));
        }
        let engine_only = routing && target == "topics" && named.is_none();
        let executor = if route == models::TopicsRoute::Topics { "topics".to_string() } else { target.clone() };
        // Who runs it is checked: with the switch on the target does not start.
        let Some(registry) = self.app.services.find::<Registry>() else { return Err(PortError::new(not_wired("server-providers::Registry"))) };
        if !executor.is_empty() && !registry.try_get(Some(&executor)).is_some_and(|p| p.connected()) {
            return Err(PortError::new(format!("Provider \"{executor}\" non disponibile: collegalo da «Provider e chiavi», in fondo al selettore del modello, prima di avviare il task."))); // allow-italian: the park reason
        }
        let mut options: DetachedTopicOptions = serde_json::from_value(opts.clone()).map_err(|e| PortError::new(format!("dispatcher arguments: {e}")))?;
        options.model = model.filter(|m| !m.is_empty());
        options.provider = Some(target).filter(|t| !engine_only && !t.is_empty());
        options.topics_routing = Some(routing);
        options.background = true;
        let chats = Chats { host: self, failed: Mutex::default() };
        self.card_board()?;
        let topic = create_detached_topic(&options, &chats).map_err(PortError::new)?;
        if let Some(failed) = chats.failed.lock().unwrap_or_else(PoisonError::into_inner).take() {
            return Err(PortError::new(failed));
        }
        let text = |key: &str| topic[key].as_str().filter(|s| !s.is_empty()).map(str::to_string).ok_or_else(|| PortError::new(format!("created chat has no {key}")));
        Ok(CreatedTopic { topic_id: text("id")?, session_key: text("sessionKey")? })
    }

    /// `None`: unreadable. `Some(None)`: no such chat.
    pub(super) fn topic_archived(&self, topic_id: &str) -> Option<Option<bool>> {
        let read = self.app.ctx.db.read_blocking(|c| c.query_row("SELECT archived FROM topics WHERE id = ?", [topic_id], |r| r.get::<_, Option<i64>>(0)).optional());
        read.map_err(|e| eprintln!("[dispatcher] chat: {e}")).ok().map(|row| row.map(|archived| archived.unwrap_or(0) != 0))
    }

    /// `dispatchTopicBinding`.
    pub(super) fn topic_binding(&self, topic_id: &str) -> Option<Value> {
        let row = self
            .app
            .ctx
            .db
            .read_blocking(|c| {
                c.query_row("SELECT provider, model, topics_routing FROM topics WHERE id = ?", [topic_id], |r| {
                    Ok((r.get::<_, Option<String>>(0)?, r.get::<_, Option<String>>(1)?, r.get::<_, Option<i64>>(2)?))
                })
                .optional()
            })
            .ok()??;
        let (provider, model, stored) = row;
        let provider = provider.filter(|p| !p.is_empty());
        let routing = stored.map(|n| n != 0);
        let default = self.app.services.find::<topics_server_providers::registry::Registry>().and_then(|r| r.default_name());
        let on = models::effective_topics_routing(routing, None, models::Scope::TaskSession, None);
        let automatic = if on && model.as_deref().is_some_and(|m| m.starts_with("claude-")) { Some("topics".to_string()) } else { default.clone() };
        let snapshot = self.snapshot().map(|(_, s)| s);
        let routed = on
            && provider.is_none()
            && models::topics_route(Some(true), automatic.as_deref(), model.as_deref(), snapshot.as_ref(), models::Scope::TaskSession, None, None) == models::TopicsRoute::Topics;
        let provider = provider.or_else(|| if routed { Some("topics".into()) } else { default });
        Some(json!({ "model": model, "provider": provider, "topicsRouting": routing }))
    }

    /// Only a chat that never chose.
    pub(super) fn bind_routing(&self, topic_id: &str, routing: bool) {
        let id = topic_id.to_string();
        let done = wait(self.app.ctx.db.write(move |c| c.execute("UPDATE topics SET topics_routing = ? WHERE id = ? AND topics_routing IS NULL", params![i64::from(routing), id])));
        if !matches!(done, Ok(Ok(_))) {
            eprintln!("[dispatcher] routing of chat {topic_id} not written");
        }
    }

    /// The ids of the last messages of the active thread, newest first, and their text.
    fn thread_tail(&self, session_key: &str, opts: LoadOpts) -> Option<Vec<Value>> {
        let Some(prompt) = self.app.services.find::<PromptService>() else {
            not_wired("server-prompt::PromptService");
            return None;
        };
        let read = self.app.ctx.db.read_blocking(|db| Ok(prompt.thread(db).load_active_thread(session_key, opts)));
        let rows = read.ok()?.map_err(|e| eprintln!("[dispatcher] thread of {session_key}: {e}")).ok()?;
        Some(rows.into_iter().rev().map(|m| Value::Object(m.into_iter().collect())).collect())
    }

    /// What the agent read of its card: the results that show its answers, bodies loaded for the last messages only.
    pub(super) fn task_reads(&self, session_key: &str) -> Vec<String> {
        let Some(prompt) = self.app.services.find::<PromptService>() else {
            not_wired("server-prompt::PromptService");
            return Vec::new();
        };
        let lean = LoadOpts { with_blocks: false, with_tool_calls: false, with_tool_outputs: false };
        let read = self.app.ctx.db.read_blocking(|db| {
            let thread = prompt.thread(db);
            Ok(thread.load_active_thread(session_key, lean).and_then(|mut rows| {
                let mut tail = rows.split_off(rows.len().saturating_sub(READ_TAIL_MESSAGES));
                thread.hydrate_message_bodies(&mut tail, true).map(|()| tail)
            }))
        });
        let messages = match read {
            Ok(Ok(tail)) => tail,
            Ok(Err(e)) => { eprintln!("[dispatcher] what {session_key} read of its card: {e}"); return Vec::new() }
            Err(e) => { eprintln!("[dispatcher] what {session_key} read of its card: {e}"); return Vec::new() }
        };
        let messages: Vec<Value> = messages.into_iter().map(|m| Value::Object(m.into_iter().collect())).collect();
        topics_server_core::card_questions::task_reads_of(&messages)
    }

    /// The agent's last words; a turn-error notice is skipped, not quoted.
    pub(super) fn last_agent_text(&self, session_key: &str) -> Option<(String, String)> {
        let lean = LoadOpts { with_blocks: false, with_tool_calls: false, with_tool_outputs: false };
        self.thread_tail(session_key, lean)?.iter().find_map(|m| {
            let content = m["content"].as_str().filter(|_| m["role"] == "assistant")?;
            let text = content.trim();
            (!text.is_empty() && !text.starts_with(TURN_ERROR_PREFIX)).then(|| (content.to_string(), m["id"].as_str().unwrap_or("").to_string()))
        })
    }

    pub(super) fn open_question(&self, session_key: &str) -> bool {
        use topics_server_chat::resume::question_outlives_asker::{session_has_open_question, AskRow};
        let lean = LoadOpts { with_blocks: false, with_tool_calls: false, with_tool_outputs: false };
        let Some(tail) = self.thread_tail(session_key, lean) else { return false };
        let ids: Vec<String> = tail.iter().take(20).filter_map(|m| m["id"].as_str().map(str::to_string)).collect();
        let rows = self.app.ctx.db.read_blocking(|db| {
            let mut query = db.prepare("SELECT id, tool_calls, blocks FROM messages WHERE id = ?")?;
            Ok(ids
                .iter()
                .filter_map(|id| {
                    query
                        .query_row([id], |r| {
                            Ok(AskRow { id: r.get(0)?, tool_calls: decode_col(r.get_ref(1)?).ok().flatten(), blocks: decode_col(r.get_ref(2)?).ok().flatten() })
                        })
                        .ok()
                })
                .collect::<Vec<_>>())
        });
        rows.is_ok_and(|rows| session_has_open_question(&rows))
    }

    pub(super) fn last_row_at(&self, session_key: &str) -> Option<i64> {
        let (row, streamed) = self
            .app
            .ctx
            .db
            .read_blocking(|c| {
                c.query_row("SELECT timestamp, streamed_at FROM messages WHERE session_key = ? ORDER BY sort_order DESC LIMIT 1", [session_key], |r| {
                    Ok((r.get::<_, Option<String>>(0)?, r.get::<_, Option<String>>(1)?))
                })
                .optional()
            })
            .ok()??;
        [row, streamed].into_iter().flatten().filter_map(|t| super::super::super::tasks::date_ms(&t)).map(|ms| ms.round() as i64).max()
    }

    /// The native runtime first, the transcripts as the fallback: it writes none,
    /// so for it their reader answers zero. That zero is the right anchor of a
    /// session's first turn: without a reading the turn would not be counted.
    pub(super) fn session_usage(&self, session_key: &str) -> Option<PortResult<Value>> {
        if let Some(usage) = NATIVE_USAGE.read(session_key) {
            return Some(serde_json::to_value(usage).map_err(|e| PortError::new(e.to_string())));
        }
        let transcripts = self.app.services.find::<Mutex<TranscriptUsageReader>>();
        let reader = self.app.services.find::<Mutex<DispatchUsageReader>>();
        let (Some(transcripts), Some(reader)) = (transcripts, reader) else {
            not_wired("server-metering::DispatchUsageReader");
            return None;
        };
        let workspace = Transcripts { home: self.app.ctx.home.clone(), worktrees: machine::worktrees_root(&self.prefs()) };
        let read = self.app.ctx.db.read_blocking(|db| {
            let mut reader = reader.lock().unwrap_or_else(PoisonError::into_inner);
            let mut transcripts = transcripts.lock().unwrap_or_else(PoisonError::into_inner);
            Ok(reader.try_read(db, &workspace, &mut transcripts, session_key))
        });
        let read = read.map_err(|e| PortError::new(e.to_string()));
        Some(read.and_then(|u| u.map(|u| usage_json(&u)).ok_or_else(|| PortError::new(format!("the transcript of {session_key} cannot be read")))))
    }

    pub(super) fn busy_sessions(&self) -> Vec<String> {
        use topics_server_chat::turn::turn_ledger::TurnLedger;
        let Some(ledger) = self.app.services.find::<Mutex<TurnLedger>>() else {
            not_wired("server-chat::TurnLedger");
            return Vec::new();
        };
        let snapshot = ledger.lock().unwrap_or_else(PoisonError::into_inner).snapshot();
        snapshot.open.into_iter().map(|turn| turn.session_key).collect()
    }

    fn hub(&self) -> Hub {
        let hub = self.app.services.find::<HubBudget>();
        if hub.is_none() {
            not_wired("server-metering::HubBudget");
        }
        Hub(hub)
    }

    pub(super) fn client_folder(&self, folder: Option<&str>) -> bool {
        self.hub().is_client_folder(folder)
    }

    pub(super) fn client_turn_running(&self) -> bool {
        self.client_chat_among(&self.busy_sessions())
    }

    fn client_chat_among(&self, sessions: &[String]) -> bool {
        let facts = |key: &str| {
            let read = self.app.ctx.db.read_blocking(|c| {
                c.query_row("SELECT project_path, id FROM topics WHERE session_key = ?", [key], |r| {
                    Ok(ChatFacts { session_key: key.to_string(), project_path: r.get(0)?, topic_id: r.get(1)? })
                })
                .optional()
            });
            read.ok().flatten()
        };
        let card = |key: &str| {
            let read = self.app.ctx.db.read_blocking(|c| topics_server_shared::services::agent_census::board_task_for_session(c, key));
            read.ok().flatten().is_some()
        };
        // Every chat of an always-on agent runs in that agent's home: its channel says whose it is.
        let map = bridge_topic_map(&self.app.ctx.home);
        any_live_client_chat(sessions, &facts, &card, &self.hub(), &|reference| channel_ids(reference, &map))
    }

    fn local_machine(&self) -> Option<String> {
        let Some(store) = self.app.services.find::<topics_server_fleet::machine::store::MachineStore>() else {
            not_wired("server-fleet::MachineStore");
            return None;
        };
        wait(async move { store.upsert_local().await }).ok()?.ok().and_then(|m| m.id.as_str().map(str::to_string))
    }

    /// Without this machine's id the lookup would be looser than Bun's: no policy.
    pub(super) fn delegated_policy(&self, task_id: &str) -> Option<Value> {
        let local = self.local_machine()?;
        let read = self.app.ctx.db.read_blocking(|c| delegated_policy_for_task(c, &Ids, task_id, topics_server_core::js::now_ms(), Some(&local)));
        let policy = read.map_err(|e| eprintln!("[dispatcher] delegated policy of {task_id}: {e}")).ok()??;
        // A grant made and run on this computer holds for the repository the project's folder has
        // now. The envelope a node runs under has no grantor, and was checked when it was made.
        let grant = &policy.capability;
        if grant.machine_id == local && !grant.granted_by_person_id.is_empty() && self.repository_of(&grant.project_id).as_deref() != Some(grant.repository_key.as_str()) {
            return None;
        }
        serde_json::to_value(policy).ok()
    }

    fn repository_of(&self, project_id: &str) -> Option<String> {
        let path = self.app.ctx.db.read_blocking(|c| {
            let identity = canonical_project_identity(c, &Ids, project_id);
            c.query_row("SELECT path FROM projects WHERE id = ?", [identity.store_id], |r| r.get::<_, String>(0)).optional()
        });
        let path = path.ok().flatten()?;
        wait(async move { repository_key_of_folder(&path).await }).ok()?
    }

    pub(super) fn delegated_phase(&self, input: Value) -> PortResult<Value> {
        let entry: AuditEntry = serde_json::from_value(input).map_err(|e| PortError::new(format!("dispatcher arguments: {e}")))?;
        let local = self.local_machine().ok_or_else(|| PortError::new(not_wired("server-fleet::MachineStore")))?;
        let done = wait(self.app.ctx.db.write(move |c| append_delegated_run_audit(c, &Ids, &entry, Some(&local))))
            .map_err(PortError::new)?
            .map_err(|e| PortError::new(e.to_string()))?;
        Ok(match done {
            Appended::Done(done) => json!(done),
            Appended::Deadline(at) => json!(at),
        })
    }
}

/// `SessionUsage` as the dispatcher reads it.
fn usage_json(usage: &SessionUsage) -> Value {
    let mut out = json!({
        "inputTokens": usage.input_tokens,
        "outputTokens": usage.output_tokens,
        "cacheWriteTokens": usage.cache_write_tokens,
        "cacheWrite1hTokens": usage.cache_write1h_tokens,
        "cacheReadTokens": usage.cache_read_tokens,
        "billableTokens": usage.billable_tokens,
    });
    if let Some(cost) = usage.cost_usd {
        out["costUsd"] = json!(cost);
    }
    out
}

/// What the usage reader asks: only where a transcript is.
struct Transcripts {
    home: std::path::PathBuf,
    worktrees: std::path::PathBuf,
}

impl topics_server_metering::money::ports::Workspace for Transcripts {
    fn project_id_for_path(&self, path: &str) -> String {
        project_id_for_path(path)
    }
    fn board_project_for_session(&self, db: &topics_server_core::rusqlite::Connection, session_key: &str) -> topics_server_core::rusqlite::Result<Option<String>> {
        Ok(topics_server_shared::services::agent_census::board_task_for_session(db, session_key)?.map(|t| t.project_id))
    }
    fn channel_only_people(&self, _db: &topics_server_core::rusqlite::Connection) -> topics_server_core::rusqlite::Result<std::collections::HashSet<String>> {
        Ok(Default::default())
    }
    fn is_channel_icon(&self, _icon: &str) -> bool {
        false
    }
    fn find_claude_transcript(&self, cwd: &str, claude_session_id: &str) -> Option<std::path::PathBuf> {
        topics_server_chat::api::find_claude_transcript(&self.home, cwd, claude_session_id)
    }
    fn claude_transcript_path(&self, cwd: &str, claude_session_id: &str) -> std::path::PathBuf {
        topics_server_chat::api::claude_transcript_path(&self.home, cwd, claude_session_id)
    }
    fn newest_claude_opus(&self) -> String {
        String::new()
    }
    fn worktrees_root(&self) -> std::path::PathBuf {
        self.worktrees.clone()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// @covers KANBAN-CLOUD-PACE-01
    #[tokio::test(flavor = "multi_thread")]
    async fn a_client_is_recognised_by_the_channel_of_an_always_on_agents_chat() {
        let app = crate::wire::nodes::test_app("client-channel");
        let chats = "INSERT INTO topics (id, name, slug, session_key, project_path, created_at, updated_at) VALUES
            ('t-client', 'A', 'a', 'topic:client', '/home/agent', '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z'),
            ('t-own', 'B', 'b', 'topic:own', '/home/agent', '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z')";
        app.ctx.db.write(|db| db.execute(chats, [])).await.unwrap();
        let map = bridge_topic_map(&app.ctx.home);
        std::fs::create_dir_all(map.parent().unwrap()).unwrap();
        std::fs::write(&map, r#"{"discord:2222222222222222222:":{"id":"t-client"},"discord:1111111111111111111:":{"id":"t-own"}}"#).unwrap();
        let client = topics_server_metering::money::hub_budget::HubProject {
            name: "acme".into(),
            match_list: vec!["acme".into(), "2222222222222222222".into()],
            budget_pct: 10.0,
            claude_pct: 0.0,
            budget_source: "default".into(),
            client: true,
        };
        app.services.get::<HubBudget>().set_snapshot(Some(vec![client]), topics_server_core::js::now_ms() as f64);
        let host = DispatcherHost { app };
        assert!(host.client_chat_among(&["topic:own".into(), "topic:client".into()]));
        assert!(!host.client_chat_among(&["topic:own".into()]));
    }
}
