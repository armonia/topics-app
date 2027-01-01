//! The attention state at every start, and the waits of a chat that live outside
//! its CLI (`server/boot/reattach.ts`, `server/attention/boot-reader.ts` and the
//! external waits of `server/boot/tracker.ts`).
//!
//! In the registry, for the neighbours: `Mutex<ExternalWaits>` (the last reading
//! per session).
//!
//! Bun rereads the waits when a frame says one moved. The frames of this process
//! cannot be listened to, so the database is read on a short beat instead.

use std::cell::{OnceCell, RefCell};
use std::collections::HashSet;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use serde_json::{json, Value};
use topics_server_attention::api::{
    chat_background_changed, read_external_waits, topic_id_of_subject, topic_subject, with_command_task, with_external_waits,
    with_subagent_task, AttentionStore, DbBootReader, ExternalWaits, TaskMap,
};
use topics_server_attention::ports::{BootSources, CardTasks, ExternalWaitsHost, SessionSubjects};
use topics_server_chat::turn::shared_message_blob::decode_col;
use topics_server_chat::resume::question_outlives_asker::{tool_call_waiting_on_rows, AskRow};
use topics_server_chat_around::ask_answer_routing::recent_active_rows;
use topics_server_chat_around::ports::RowCodec;
use topics_server_claude_code::api::ClaudeCode;
use topics_server_claude_code::bridge::client::AiBridgeClient;
use topics_server_core::js;
use topics_server_core::rusqlite::types::ValueRef;
use topics_server_core::rusqlite::{Connection, OptionalExtension};
use topics_server_fleet::api::commands::Commands;
use topics_server_prompt::service::PromptService;
use topics_server_shared::server::subagent_store::{parent_has_pending_results, running_subagents};
use topics_server_tasks::pure::board_questions::{is_thread_speech, parse_question_block, question_asks_human};

use tokio::sync::Notify;

use super::notices::{locked, open_connection, run_decide_reminder};
use super::Questions;
use crate::wire::claude_code::ClaudeCodeEngine;
use crate::wire::tasks::Board;
use crate::App;

/// How often the database is asked what the external waits are now.
const WAITS_EVERY: Duration = Duration::from_secs(2);
/// `COALESCE_MS` of `external-waits.ts`.
const COALESCE_MS: u64 = 200;
/// The rows a plan panel is looked for in (`recentActiveRows`).
const RECENT_ROWS: usize = 20;

struct Codec;

impl RowCodec for Codec {
    fn decompress(&self, blob: &[u8]) -> Result<String, String> {
        decode_col(ValueRef::Blob(blob)).map(Option::unwrap_or_default)
    }
    fn machine_row_kinds(&self) -> Vec<String> {
        Vec::new()
    }
}

/// What the recomposition and the waits read, over one connection of their own.
/// Every method blocks: call them off the async threads.
pub(super) struct Sources<'a> {
    app: &'a Arc<App>,
    db: &'a Connection,
    runtime: tokio::runtime::Handle,
    /// The CLIs the daemon still holds, asked once. `None`: nobody can say.
    children: OnceCell<Option<HashSet<String>>>,
}

impl<'a> Sources<'a> {
    pub(super) fn new(app: &'a Arc<App>, db: &'a Connection, runtime: tokio::runtime::Handle) -> Self {
        Self { app, db, runtime, children: OnceCell::new() }
    }

    fn children(&self) -> Option<&HashSet<String>> {
        self.children
            .get_or_init(|| {
                // No daemon client: this process starts no CLI that could outlive it.
                let Some(broker) = self.app.services.find::<AiBridgeClient>() else { return Some(HashSet::new()) };
                match self.runtime.block_on(broker.list_sessions()) {
                    Ok(list) => Some(list.into_iter().filter(|s| s.alive).map(|s| s.id).collect()),
                    Err(error) => {
                        eprintln!("[attention] the CLIs still alive are unknown, no background work is ended: {error:?}");
                        None
                    }
                }
            })
            .as_ref()
    }

    pub(super) fn card(&self, task_id: &str) -> Result<Option<(Value, Vec<Value>)>, String> {
        let board = self.app.services.find::<Board>().ok_or("not wired: server-tasks::TaskService::get")?;
        let got = board.read(|svc| svc.get(task_id, None)).map_err(|e| e.message)?;
        got.map(|got| {
            let task = serde_json::to_value(&got.task).map_err(|e| e.to_string())?;
            let comments = got.comments.iter().filter_map(|c| serde_json::to_value(c).ok()).collect();
            Ok((task, comments))
        })
        .transpose()
    }
}

/// `waitOnPerson.reason` of a card as the service answers it.
pub(super) fn wait_of(card: Option<&(Value, Vec<Value>)>) -> Option<String> {
    card.and_then(|(task, _)| task["waitOnPerson"]["reason"].as_str().map(str::to_string))
}

/// The question a review asks in its thread, and whether the agent's last word asks a person.
pub(super) fn words_of(card: Option<&(Value, Vec<Value>)>) -> (Value, bool) {
    use topics_server_attention::ports::QuestionRules;
    let comments = card.map(|(_, comments)| comments.as_slice()).unwrap_or_default();
    let question = Questions.pending_question_comment(comments).unwrap_or(Value::Null);
    let last = comments.iter().rev().find(|c| is_thread_speech(c["kind"].as_str()));
    let asks = last.and_then(|c| c["content"].as_str()).is_some_and(|content| match parse_question_block(content) {
        Some(parsed) => question_asks_human(Some(&parsed.options)),
        None => content.contains("```question"),
    });
    (question, asks)
}

impl CardTasks for Sources<'_> {
    fn wait_on_person(&self, task_id: &str) -> Result<Option<String>, String> {
        Ok(wait_of(self.card(task_id)?.as_ref()))
    }

    fn review_words(&self, task_id: &str) -> Result<(Value, bool), String> {
        Ok(words_of(self.card(task_id)?.as_ref()))
    }

    fn board_muted(&self, board_id: &str) -> bool {
        super::notices::board_muted(self.db, board_id)
    }
}

impl BootSources for Sources<'_> {
    fn topic(&self, topic_id: &str) -> Option<(Option<String>, bool)> {
        self.db
            .query_row("SELECT session_key, archived FROM topics WHERE id = ?", [topic_id], |r| {
                Ok((r.get::<_, Option<String>>(0)?, r.get::<_, Option<i64>>(1)?.unwrap_or(0) != 0))
            })
            .optional()
            .map_err(|e| eprintln!("[attention] topic: {e}"))
            .ok()
            .flatten()
    }

    fn cli_has_work(&self, session_key: &str) -> bool {
        let engine = self.app.services.find::<ClaudeCodeEngine>().and_then(|e| e.get());
        if engine.is_some_and(|e| e.has_background_work(session_key)) {
            return true;
        }
        // A child that outlived the restart is not adopted by this process: what
        // it runs cannot be asked, so a live one keeps its tasks.
        self.children().is_none_or(|alive| alive.contains(session_key))
    }

    fn command_owes_wake(&self, session_key: &str) -> bool {
        self.app.services.find::<Commands>().is_some_and(|c| c.command_wake_state(session_key, None).as_str() != "none")
    }

    fn subagent_owes_wake(&self, session_key: &str) -> bool {
        !running_subagents(self.db, Some(session_key)).is_empty() || parent_has_pending_results(self.db, session_key)
    }

    fn plan_waiting(&self, session_key: &str, tool_call_id: &str) -> bool {
        let Some(prompt) = self.app.services.find::<PromptService>() else { return false };
        let ids: Vec<String> = match prompt.thread(self.db).load_thread_skeleton(session_key, false) {
            Ok(skeleton) => skeleton.iter().filter_map(|m| m.get("id").and_then(Value::as_str).map(str::to_string)).collect(),
            Err(error) => {
                eprintln!("[attention] thread: {error}");
                return false;
            }
        };
        let rows = recent_active_rows(self.db, &Codec, &ids, RECENT_ROWS).unwrap_or_default();
        let rows: Vec<AskRow> = rows.into_iter().map(|r| AskRow { id: r.id.unwrap_or_default(), tool_calls: r.tool_calls, blocks: r.blocks }).collect();
        tool_call_waiting_on_rows(&rows, tool_call_id)
    }

    fn dispatched_subjects(&self) -> Vec<String> {
        // Read from the cards: the dispatcher starts after this and has not taken its agents back yet.
        let sql = format!("SELECT DISTINCT topic_id FROM ({CHATS_AT_WORK}) WHERE topic_id IS NOT NULL");
        let read = self.db.prepare(&sql).and_then(|mut s| s.query_map([], |r| r.get::<_, String>(0))?.collect::<Result<Vec<_>, _>>());
        read.map_err(|e| eprintln!("[attention] agents at work: {e}")).unwrap_or_default().iter().map(|id| topic_subject(id)).collect()
    }
}

/// The chats whose board agent is at work, each with its card.
const CHATS_AT_WORK: &str = "SELECT id AS task_id, assigned_topic_id AS topic_id FROM tasks WHERE status = 'in_progress' \
     UNION ALL SELECT t.id, a.topic_id FROM task_attempts a JOIN tasks t ON t.id = a.task_id WHERE a.state = 'running' AND t.status = 'in_progress'";

/// The card a chat's board agent works for (`taskForSession`).
pub(crate) fn card_at_work(db: &Connection, session_key: &str) -> Option<String> {
    let sql = format!("SELECT task_id FROM ({CHATS_AT_WORK}) WHERE topic_id = (SELECT id FROM topics WHERE session_key = ?) LIMIT 1");
    let found = db.query_row(&sql, [session_key], |r| r.get::<_, String>(0)).optional();
    found.map_err(|e| eprintln!("[attention] card of a session: {e}")).ok().flatten()
}

pub(super) struct Subjects<'a>(pub(super) &'a Connection);

impl SessionSubjects for Subjects<'_> {
    fn subject_for_session_key(&self, session_key: &str) -> Option<String> {
        let found = self.0.query_row("SELECT id FROM topics WHERE session_key = ?", [session_key], |r| r.get::<_, String>(0)).optional();
        found.map_err(|e| eprintln!("[attention] topic: {e}")).ok().flatten().map(|id| topic_subject(&id))
    }

    fn card_for_session(&self, session_key: &str) -> Option<String> {
        card_at_work(self.0, session_key)
    }
}

/// The task map the store holds for a subject, by task id.
fn background_of(store: &mut AttentionStore, subject: &str) -> TaskMap {
    let mut row = store.get_attention(subject);
    let mut map = TaskMap::new();
    for mut task in row["background"].as_array_mut().map(std::mem::take).unwrap_or_default() {
        if let Some(id) = task.as_object_mut().and_then(|t| t.remove("id")).and_then(|id| id.as_str().map(str::to_string)) {
            map.insert(id, task);
        }
    }
    map
}

/// `syncChatBackgroundTasks` and `announceBackgroundChanged`, for the sessions whose waits moved.
struct Host<'a> {
    app: &'a Arc<App>,
    db: &'a Connection,
    store: &'a Mutex<AttentionStore>,
    /// The sessions of the reading being applied.
    changed: RefCell<Vec<String>>,
}

impl ExternalWaitsHost for Host<'_> {
    fn checks_running(&self, task_id: &str) -> Option<bool> {
        Some(checks_running(self.app, task_id))
    }

    fn changed(&mut self, session_key: &str) {
        self.changed.borrow_mut().push(session_key.to_string());
    }

    fn persisted(&self) -> Vec<String> {
        let subjects = locked(self.store).subjects_with_external_waits();
        subjects
            .iter()
            .filter_map(|s| topic_id_of_subject(s))
            .filter_map(|id| {
                let found = self.db.query_row("SELECT session_key FROM topics WHERE id = ?", [id], |r| r.get::<_, Option<String>>(0)).optional();
                found.ok().flatten().flatten().filter(|k| !k.is_empty())
            })
            .collect()
    }
}

impl Host<'_> {
    fn apply(&self, waits: &ExternalWaits) {
        for session_key in self.changed.take() {
            let subjects = Subjects(self.db);
            let Some(subject) = subjects.subject_for_session_key(&session_key) else { continue };
            let commands = self.app.services.find::<Commands>().map_or("none", |c| c.command_wake_state(&session_key, None).as_str());
            let subagents = if !running_subagents(self.db, Some(&session_key)).is_empty() {
                "running"
            } else if parent_has_pending_results(self.db, &session_key) {
                "wake-queued"
            } else {
                "none"
            };
            let at = js::iso_time(js::now_ms());
            {
                let mut store = locked(self.store);
                let base = background_of(&mut store, &subject);
                let base = with_command_task(&base, commands, &at).tasks;
                let base = with_subagent_task(&base, subagents, &at).tasks;
                let tasks = with_external_waits(&base, &waits.of(&session_key));
                chat_background_changed(&mut store, &subjects, &session_key, &tasks);
            }
            if let Some(topic_id) = topic_id_of_subject(&subject) {
                self.app.ctx.events.publish(json!({ "type": "background:changed", "topicId": topic_id, "sessionKey": session_key }));
            }
        }
    }
}

/// `checksGate.isRunning`: a check left "running" by a server that died is not a wait.
fn checks_running(app: &App, task_id: &str) -> bool {
    app.services.find::<crate::wire::review::ChecksGate>().is_some_and(|gate| gate.is_running(task_id))
}

/// One reading of the waits, applied. `boot` also rewrites every map that still
/// holds a wait from before the restart.
fn read_waits(app: &Arc<App>, db: &Connection, boot: bool) {
    let (Some(waits), Some(store)) = (app.services.find::<Mutex<ExternalWaits>>(), app.services.find::<Mutex<AttentionStore>>()) else { return };
    let next = read_external_waits(db, js::now_ms(), &|id| checks_running(app, id));
    let mut host = Host { app, db, store: &store, changed: RefCell::default() };
    let mut waits = locked(&waits);
    if boot {
        waits.rebuild(next, &mut host);
    } else {
        waits.refresh(next, &mut host);
    }
    host.apply(&waits);
}

/// The store reads its table again, the re-read inputs from where they live,
/// ends the subjects whose process is gone and recomposes everything.
fn recompose(app: &Arc<App>, db: &Connection, runtime: tokio::runtime::Handle) {
    let Some(store) = app.services.find::<Mutex<AttentionStore>>() else { return };
    let sources = Sources::new(app, db, runtime);
    // Asked before the store is locked: the daemon can be slow to answer.
    sources.children();
    let done = locked(&store).recompose_on_boot(&DbBootReader { db, sources: &sources });
    if let Err(error) = done {
        eprintln!("[attention] boot recomposition failed: {error}");
    }
}

/// Wakes the reading of the external waits before its two seconds are up.
#[derive(Default)]
pub(super) struct WaitsNudge(pub(super) Notify);

/// An outbound frame of the hub: a wait for a mail or a local fact, or a card
/// whose wait fields moved, asks for a reading now.
pub fn external_wait_frame(app: &App, message: &Value) {
    let kind = message["type"].as_str().unwrap_or_default();
    if !(kind.starts_with("task:") || matches!(kind, "mail-wait:changed" | "local-wait:changed")) {
        return;
    }
    let (Some(waits), Some(nudge)) = (app.services.find::<Mutex<ExternalWaits>>(), app.services.find::<WaitsNudge>()) else { return };
    let due = {
        let mut waits = locked(&waits);
        let now = js::now_ms();
        waits.note_frame(message, now);
        // Taken at once: the loop below does the coalescing.
        waits.due(i64::MAX)
    };
    if due {
        nudge.0.notify_one();
    }
}

/// A wait nobody announces with a frame changed (a pull request wait).
pub fn external_waits_changed(app: &App) {
    if let Some(nudge) = app.services.find::<WaitsNudge>() {
        nudge.0.notify_one();
    }
}

pub fn install(app: &Arc<App>) {
    app.services.put(Arc::new(Mutex::new(ExternalWaits::default())));
    app.services.put(Arc::new(WaitsNudge::default()));
}

pub fn start(app: &Arc<App>) {
    let Some(db) = open_connection(app) else { return };
    // Heard from now on, applied after the recomposition: what moves meanwhile is not lost.
    let live = super::live::listen(app);
    let app = app.clone();
    let runtime = tokio::runtime::Handle::current();
    tokio::task::spawn_blocking(move || {
        recompose(&app, &db, runtime.clone());
        super::live::follow(&app, live, &runtime);
        read_waits(&app, &db, true);
        // Only now: before the reread, a question may still look open (NOTIF-ROUTE-07).
        runtime.spawn(run_decide_reminder(app.clone()));
        runtime.spawn(async move {
            let db = Arc::new(Mutex::new(db));
            let nudge = app.services.get::<WaitsNudge>();
            loop {
                tokio::select! {
                    () = tokio::time::sleep(WAITS_EVERY) => {}
                    // A burst of announcements becomes one reading.
                    () = nudge.0.notified() => tokio::time::sleep(Duration::from_millis(COALESCE_MS)).await,
                }
                let (app, db) = (app.clone(), db.clone());
                if let Err(error) = tokio::task::spawn_blocking(move || read_waits(&app, &locked(&db), false)).await {
                    eprintln!("[attention] external waits: {error}");
                }
            }
        });
    });
}
