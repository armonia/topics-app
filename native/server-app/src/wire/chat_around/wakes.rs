//! The two parts of the server that start a model turn by themselves: the wake
//! of a parent chat when a sub-agent ends (`services/subagent-wake.ts`) and the
//! goal loop (`services/goal-continuation.ts`). Their hosts and their timers.

use std::collections::{BTreeMap, HashMap};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex, MutexGuard, PoisonError, Weak};
use std::time::Duration;

use axum::body::Body;
use serde_json::{json, Value};
use tokio::runtime::{Handle, RuntimeFlavor};
use tokio::task::JoinHandle;
use topics_server_agents_around::agents::subagent_exit::{self, ReportLanguage};
use topics_server_agents_around::agents::wake_window::{self, WakeEntry, WakeWindows};
use topics_server_chat::api::{insert_assistant_notice, insert_restart_notification, HeldTurns, ResumeGate};
use topics_server_chat::resume::boot_partial_sweep::restart_notification_frame;
use topics_server_chat_around::goal_continuation::{continuation_body, continuation_outcome, GoalContinuation, LoopAction, LoopCounters, Resend, TurnEnd};
use topics_server_chat_around::ports::{ExitWake, GoalHost, GoalRules, PortFuture, RouteReply, WakeHost, WakeReply};
use topics_server_chat_around::subagent_wake::{SubagentWake, SubagentWakeHub, WakeOptions, WakeRequest};
use topics_server_chat_around::utils::topics as topic_rows;
use topics_server_claude_code::api::BackgroundState;
use topics_server_core::js::{iso_time, now_ms};
use topics_server_core::rusqlite::{params, Connection, OptionalExtension};
use topics_server_fleet::api::commands::{CommandWakeState, Commands};
use topics_server_native_agent::subagent::NativeSubagents;
use topics_server_providers::registry::Registry;
use topics_server_shared::server::background_notice::rows_back;
use topics_server_shared::server::provider_hold::ProviderHolds;
use topics_server_shared::server::subagent_result;
use topics_server_shared::server::wake_adoption::{self, WakeLaunch, WakeTopic};
use topics_server_shared::services::project_pause::project_is_paused;
use topics_server_shared::shared::prompt_number::has_machine_mark;
use topics_server_subagents::Subagents;
use topics_server_system_around::integrations::goal_loop as rules;
use topics_server_tasks::side::cards::outcome_registry::CoverWindows;
use topics_server_tasks::side::cards::outcome_wake::card_outcome;
use topics_server_usage::projects::project_id_for_path;

use crate::wire::chat::ports::{MessageColumns, Role, Topics};
use crate::wire::chat::route;
use crate::wire::chat_around::card_wake::{self, CardWake};
use crate::wire::claude_code::ClaudeCodeEngine;
use crate::App;

/// The name Bun gives to every wake at `whenResumeAllowed`.
const WAKES: &str = "chat wakes (owed answers, process exits, mail, sub-agents, card outcomes, goals)";
/// A request whose wake refused it as a duplicate never settles: the oldest go.
const MAX_CALLBACKS: usize = 5_000;
/// `OPEN_TTL_MS` of `lib/card-outcome-registry.ts`.
const OPEN_CARD_TTL_MS: i64 = 24 * 60 * 60 * 1000;

fn lock<T>(mutex: &Mutex<T>) -> MutexGuard<'_, T> {
    mutex.lock().unwrap_or_else(PoisonError::into_inner)
}

/// A port of these traits is synchronous and its callee may block on the runtime.
fn blocking<T>(work: impl FnOnce() -> T) -> T {
    match Handle::try_current() {
        Ok(handle) if handle.runtime_flavor() == RuntimeFlavor::MultiThread => tokio::task::block_in_place(work),
        _ => work(),
    }
}

/// A read of the database, `None` (and a line in the log) when it cannot be made.
fn read<T: Send + 'static>(app: &App, what: &str, work: impl FnOnce(&Connection) -> topics_server_core::rusqlite::Result<T> + Send + 'static) -> Option<T> {
    blocking(|| app.ctx.db.read_blocking(work)).map_err(|e| eprintln!("[wake] {what}: {e}")).ok()
}

/// The turn in flight: the entry of the stream, or a row still being written.
/// Bun re-adopts the turns that survive a restart before any wake goes out; this
/// server does not, so a half-written row the boot kept counts as a turn.
fn busy(app: &App, session_key: &str) -> bool {
    let streaming = app
        .services
        .find::<topics_server_prompt::service::PromptService>()
        .is_none_or(|p| p.streams().is_streaming(session_key).is_some());
    if streaming {
        return true;
    }
    let key = session_key.to_string();
    read(app, "open row", move |db| Ok(db.query_row("SELECT 1 FROM messages WHERE session_key = ? AND partial = 1 LIMIT 1", [key], |_| Ok(())).optional()?.is_some()))
        .unwrap_or(true)
}

fn folder_of_topic(app: &App, topic_id: &str) -> Option<String> {
    let id = topic_id.to_string();
    read(app, "project of a chat", move |db| Ok(db.query_row("SELECT project_path FROM topics WHERE id = ?", [id], |r| r.get::<_, Option<String>>(0)).optional()?))
        .flatten()
        .flatten()
        .filter(|p| !p.is_empty())
}

/// The paused project of a chat (`turnGate` of an automation); fails open.
fn paused_project_of_topic(app: &App, topic_id: &str) -> Option<String> {
    let project = project_id_for_path(&folder_of_topic(app, topic_id)?);
    let asked = project.clone();
    let paused = read(app, "project pause", move |db| Ok(project_is_paused(db, Some(&asked), now_ms())))?;
    paused.then_some(project)
}

fn hold(app: &App, project_id: &str, key: &str, run: impl FnOnce() + Send + 'static) {
    match app.services.find::<HeldTurns>() {
        Some(held) => held.hold_until_resumed(project_id, key, move || {
            run();
            Ok(())
        }),
        None => eprintln!("[wake] not wired: server-chat::HeldTurns, {key} is not resumed with its project"),
    }
}

fn command_wake(app: &App, session_key: &str) -> CommandWakeState {
    match app.services.find::<Commands>() {
        Some(commands) => blocking(|| commands.command_wake_state(session_key, None)),
        None => CommandWakeState::None,
    }
}

fn subagent_wake_state(app: &App, session_key: &str) -> &'static str {
    match app.services.find::<Subagents>() {
        Some(subagents) => blocking(|| subagents.runtime().wake_state(session_key)),
        None => "none",
    }
}

/// `backgroundState` of the CLI process of the chat, `None` without one.
pub(crate) fn engine_background(app: &App, session_key: &str) -> Option<&'static str> {
    let engine = app.services.find::<ClaudeCodeEngine>()?.get()?;
    if !engine.owns_session(session_key) {
        return None;
    }
    use topics_server_claude_code::api::ClaudeCode;
    Some(match engine.background_state(session_key) {
        BackgroundState::Running => "running",
        BackgroundState::WakeQueued => "wake-queued",
        BackgroundState::None => "none",
    })
}

/// `prWait` of `goal-continuation.ts`: `wait_for_pr` and `wait_for_local` are
/// database rows, not work of a process.
pub(crate) fn server_waits(app: &App, session_key: &str) -> &'static str {
    let key = session_key.to_string();
    let states = read(app, "waits of a chat", move |db| {
        let of = |table: &str| topics_server_attention::api::wait_state(db, table, &key, now_ms());
        Ok([of("pr_waits")?, of("local_waits")?])
    });
    let has = |state: &str| states.as_ref().is_some_and(|s| s.contains(&state));
    if has("running") {
        "running"
    } else if has("wake-queued") {
        "wake-queued"
    } else {
        "none"
    }
}

/// `sessionAwaitsCardOutcome`. Bun keeps the cards in memory, noted by the
/// card-outcome wake, and forgets them at a restart. Here the board is read: a
/// card this chat opened, without an outcome, touched within a day, or one still
/// running whatever its age (`hasOpenCardOf`).
pub(crate) fn awaits_card(app: &App, session_key: &str) -> bool {
    let key = session_key.to_string();
    let since = iso_time(now_ms() - OPEN_CARD_TTL_MS);
    read(app, "cards of a chat", move |db| {
        let mut statement = db.prepare(
            "SELECT k.status, k.dispatch_state FROM tasks k JOIN topics t ON t.id = k.created_by_topic_id
             WHERE t.session_key = ?1 AND k.status != 'backlog' AND k.archived = 0 AND k.updated_at > ?2",
        )?;
        // The opener is the chat the card outcome wakes. A card the chat works
        // itself owes it no wake.
        let open = db.query_row(
            "SELECT 1 FROM tasks k JOIN topics t ON t.id = COALESCE(k.origin_topic_id, k.created_by_topic_id)
             WHERE t.session_key = ?1 AND k.status IN ('todo', 'in_progress') AND k.archived = 0
               AND COALESCE(k.dispatch_state, '') <> 'failed' AND COALESCE(k.assigned_topic_id, '') <> t.id
             LIMIT 1",
            params![key],
            |_| Ok(()),
        ).optional()?;
        if open.is_some() {
            return Ok(true);
        }
        let rows = statement.query_map(params![key, since], |r| Ok((r.get::<_, String>(0)?, r.get::<_, Option<String>>(1)?)))?;
        for row in rows {
            let (status, dispatch) = row?;
            if card_outcome(&status, dispatch.as_deref()).is_none() {
                return Ok(true);
            }
        }
        Ok(false)
    })
    .unwrap_or(false)
}

// ---- the sub-agent wake ----

/// What the wakes of the process keep: the writers of the results asked for and
/// the worker's runtime.
#[derive(Default)]
pub(super) struct Wakes {
    callbacks: Mutex<BTreeMap<u64, ExitWake>>,
    next: AtomicU64,
    /// Set by `start`; also orders a request against the start.
    running: Mutex<Option<(Arc<SubagentWake>, Handle)>>,
}

/// Is a result woken for, or written as a row at once? Without the provider
/// holds the wake could start a turn on a held provider, so it stays off.
pub(super) fn can_wake(app: &App) -> bool {
    let on = app.services.find::<ProviderHolds>().is_some() && app.services.find::<SubagentWakeHub>().is_some();
    if !on {
        static SAID: std::sync::Once = std::sync::Once::new();
        SAID.call_once(|| eprintln!("[subagent-wake] not wired: server-shared::ProviderHolds is in no registry, a result is written and its parent is not woken"));
    }
    on
}

pub(super) fn request_wake(app: &App, request: ExitWake) {
    let (Some(wakes), Some(hub)) = (app.services.find::<Wakes>(), app.services.find::<SubagentWakeHub>()) else { return };
    let id = wakes.next.fetch_add(1, Ordering::Relaxed) + 1;
    // Asked before the locks below: it reads the child's own waits.
    let held = child(app, request.result["agentId"].as_str().unwrap_or_default(), NativeSubagents::waits_on_its_own);
    let asked = WakeRequest { id, parent_session_key: request.parent_session_key.clone(), result: request.result.clone(), row_written: request.row_written, held };
    {
        let mut callbacks = lock(&wakes.callbacks);
        callbacks.insert(id, request);
        while callbacks.len() > MAX_CALLBACKS {
            callbacks.pop_first();
        }
    }
    // `request` asks the host for a key only; no row is written under the lock.
    let running = lock(&wakes.running);
    if let (Some(parent), Some((wake, runtime))) = (hub.request(asked), running.as_ref()) {
        spawn_worker(runtime, wake.clone(), parent);
    }
}

fn child(app: &App, id: &str, asked: fn(&NativeSubagents, &str) -> bool) -> bool {
    app.services.find::<NativeSubagents>().is_some_and(|natives| blocking(|| asked(&natives, id)))
}

/// What the children of this chat said while they waited for something of their own goes with the turn it opens
/// now: `{id, text}`, the text for its model. Given back with one of the two below.
pub(crate) fn take_held_results(app: &App, session_key: &str) -> Option<Value> {
    let hub = app.services.find::<SubagentWakeHub>()?;
    let carried = blocking(|| hub.carry(session_key))?;
    Some(json!({ "id": carried.id, "text": carried.text }))
}

pub(crate) fn held_results_heard(app: &App, carried: &Value) {
    if let (Some(hub), Some(id)) = (app.services.find::<SubagentWakeHub>(), carried["id"].as_u64()) {
        blocking(|| hub.carried_heard(id));
    }
}

/// The turn ended before its model read them.
pub(crate) fn held_results_lost(app: &App, carried: &Value) {
    let (Some(wakes), Some(hub), Some(id)) = (app.services.find::<Wakes>(), app.services.find::<SubagentWakeHub>(), carried["id"].as_u64()) else { return };
    let running = lock(&wakes.running);
    if let (Some(parent), Some((wake, runtime))) = (hub.carried_lost(id), running.as_ref()) {
        spawn_worker(runtime, wake.clone(), parent);
    }
}

fn spawn_worker(runtime: &Handle, wake: Arc<SubagentWake>, parent: String) {
    runtime.spawn(async move { wake.run(&parent).await });
}

struct WakeWorld {
    app: Weak<App>,
    streams: Mutex<HashMap<u64, Body>>,
    next: AtomicU64,
}

impl WakeWorld {
    fn callback(&self, request: u64) -> Result<(Arc<App>, ExitWake), String> {
        let app = self.app.upgrade().ok_or("the server is stopping")?;
        let wakes = app.services.find::<Wakes>().ok_or("the wakes are not installed")?;
        let callbacks = lock(&wakes.callbacks);
        let found = callbacks.get(&request).ok_or("the result is not held any more")?;
        let copy = ExitWake {
            parent_session_key: found.parent_session_key.clone(),
            result: found.result.clone(),
            write_row: found.write_row.clone(),
            settle: found.settle.clone(),
            row_written: found.row_written,
            note_row_written: found.note_row_written.clone(),
        };
        drop(callbacks);
        Ok((app, copy))
    }
}

impl WakeHost for WakeWorld {
    fn take_place(&self, session_key: &str) -> bool {
        let Some(app) = self.app.upgrade() else { return true };
        if let Some(ceiling) = crate::wire::turn_ceiling::door(&app).and_then(|d| d.ceiling().cloned()) {
            ceiling.use_credit(session_key);
        }
        crate::wire::turn_ceiling::has_place(&app, session_key)
    }

    fn wait_place<'a>(&'a self, session_key: &'a str) -> PortFuture<'a, ()> {
        Box::pin(async move {
            if let Some(app) = self.app.upgrade() {
                crate::wire::turn_ceiling::wait_place(&app, session_key).await;
            }
        })
    }

    fn post_chat(&self, body: Value) -> PortFuture<'_, Result<Option<WakeReply>, String>> {
        Box::pin(async move {
            let app = self.app.upgrade().ok_or("the server is stopping")?;
            let response = route::post(&app, "/api/chat", body.to_string()).await?;
            let status = response.status().as_u16();
            if status == 409 {
                let bytes = axum::body::to_bytes(response.into_body(), 64 * 1024).await.unwrap_or_default();
                let code = serde_json::from_slice::<Value>(&bytes).ok().and_then(|b| b["code"].as_str().map(str::to_string));
                return Ok(Some(WakeReply { status, code, stream: None }));
            }
            let stream = response.status().is_success().then(|| {
                let id = self.next.fetch_add(1, Ordering::Relaxed) + 1;
                lock(&self.streams).insert(id, response.into_body());
                id
            });
            Ok(Some(WakeReply { status, code: None, stream }))
        })
    }

    fn wait_stream(&self, stream: u64, poll_ms: i64) -> PortFuture<'_, bool> {
        Box::pin(async move {
            let Some(mut body) = lock(&self.streams).remove(&stream) else { return true };
            let until = tokio::time::Instant::now() + Duration::from_millis(poll_ms.max(0) as u64);
            loop {
                // A read dropped by the clock loses nothing: the frame stays in the body.
                match tokio::time::timeout_at(until, route::next_chunk(&mut body)).await {
                    Ok(Ok(Some(_))) => {}
                    Ok(Ok(None) | Err(_)) => return true,
                    Err(_) => break,
                }
            }
            lock(&self.streams).insert(stream, body);
            false
        })
    }

    fn cancel_stream(&self, stream: u64) {
        lock(&self.streams).remove(&stream);
    }

    fn is_busy(&self, session_key: &str) -> bool {
        self.app.upgrade().is_none_or(|app| busy(&app, session_key))
    }

    fn can_wake(&self, session_key: &str, subagent_id: &str) -> String {
        let Some(app) = self.app.upgrade() else { return "wait".into() };
        let Some(holds) = app.services.find::<ProviderHolds>() else { return "wait".into() };
        let default = app.services.find::<Registry>().and_then(|r| r.default_name());
        let (key, launch) = (session_key.to_string(), WakeLaunch::Subagent { subagent_id: subagent_id.to_string() });
        struct Deps(Option<WakeTopic>, Option<String>);
        impl wake_adoption::CanWakeDeps for Deps {
            fn topic_by_session_key(&self, _: &str) -> Option<WakeTopic> {
                self.0.clone()
            }
            fn default_provider(&self) -> Option<String> {
                self.1.clone()
            }
        }
        // A chat that cannot be read waits: it is neither woken nor given up.
        read(&app, "who may be woken", move |db| {
            let topic = topic_rows::topic_by_session_key(db, &Topics, &key)?.and_then(|t| serde_json::from_value(t).ok());
            Ok(wake_adoption::launching_chat_can_wake(db, &Deps(topic, default), &holds, &key, Some(&launch)).to_string())
        })
        .unwrap_or_else(|| "wait".into())
    }

    fn child_at_work(&self, subagent_id: &str) -> bool {
        self.app.upgrade().is_some_and(|app| child(&app, subagent_id, NativeSubagents::child_at_work))
    }

    fn paused_project(&self, session_key: &str) -> Option<String> {
        let app = self.app.upgrade()?;
        let key = session_key.to_string();
        let topic = read(&app, "chat of a session", move |db| Ok(db.query_row("SELECT id FROM topics WHERE session_key = ?", [key], |r| r.get::<_, String>(0)).optional()?))??;
        paused_project_of_topic(&app, &topic)
    }

    fn hold_until_resumed(&self, project_id: &str, key: &str) {
        let Some(app) = self.app.upgrade() else { return };
        let parent = key.strip_prefix("subagent-wake:").unwrap_or(key).to_string();
        let weak = Arc::downgrade(&app);
        hold(&app, project_id, key, move || {
            let Some(wakes) = weak.upgrade().and_then(|a| a.services.find::<Wakes>()) else { return };
            let running = lock(&wakes.running);
            if let Some((wake, runtime)) = running.as_ref() {
                if let Some(parent) = wake.resume_parked(&parent) {
                    spawn_worker(runtime, wake.clone(), parent);
                }
            }
        });
    }

    fn write_row(&self, request: u64) -> Result<(), String> {
        let (_app, held) = self.callback(request)?;
        blocking(|| (held.write_row)())
    }

    fn settle(&self, request: u64) -> Result<(), String> {
        let (app, held) = self.callback(request)?;
        blocking(|| (held.settle)());
        if let Some(wakes) = app.services.find::<Wakes>() {
            lock(&wakes.callbacks).remove(&request);
        }
        Ok(())
    }

    fn note_row_written(&self, request: u64) -> Result<(), String> {
        let (_app, held) = self.callback(request)?;
        blocking(|| (held.note_row_written)());
        Ok(())
    }

    fn exit_body(&self, result: &Value) -> String {
        subagent_exit::format_sub_agent_exit_body(&json!({ "outcome": result, "childId": result["agentId"] }), ReportLanguage::En)
    }

    fn result_key(&self, result: &Value) -> String {
        let text = |name: &str| result[name].as_str().unwrap_or_default();
        subagent_result::result_key(text("agentId"), result["turn"].as_i64().unwrap_or_default(), text("status"))
    }

    fn names_noted_card(&self, session_key: &str, text: &str, max_pending_ms: i64, delivered_grace_ms: i64, now_ms: i64) -> bool {
        let Some(cards) = self.app.upgrade().and_then(|app| app.services.find::<CardWake>()) else { return false };
        cards.names_noted_card(session_key, text, CoverWindows { max_pending_ms, delivered_grace_ms }, now_ms)
    }

    fn wake_deadline(&self, entries: &[(i64, bool)], urgent_ms: i64, quiet_ms: i64, max_ms: i64) -> Option<i64> {
        let entries: Vec<WakeEntry> = entries.iter().map(|&(at, urgent)| WakeEntry { at: at as f64, urgent }).collect();
        let windows = WakeWindows { urgent_ms: urgent_ms as f64, quiet_ms: quiet_ms as f64, max_ms: max_ms as f64 };
        wake_window::wake_deadline(&entries, &windows).map(|at| at as i64)
    }

    fn calm_wake_quiet_ms(&self) -> i64 {
        wake_window::calm_wake_quiet_ms() as i64
    }

    fn calm_wake_max_ms(&self) -> i64 {
        wake_window::calm_wake_max_ms() as i64
    }

    fn now_ms(&self) -> i64 {
        now_ms()
    }

    fn sleep(&self, ms: i64) -> PortFuture<'_, ()> {
        Box::pin(tokio::time::sleep(Duration::from_millis(ms.max(0) as u64)))
    }

    fn log(&self, line: &str) {
        println!("[subagent-wake] {line}");
    }
}

// ---- the goal loop ----

struct GoalWorld {
    app: Weak<App>,
    timers: Arc<Mutex<HashMap<u64, JoinHandle<()>>>>,
    next: AtomicU64,
}

fn check_in(app: Weak<App>, session: String) -> PortFuture<'static, ()> {
    Box::pin(async move {
        if let Some(goals) = app.upgrade().and_then(|app| app.services.find::<GoalContinuation>()) {
            goals.check_in(&session).await;
        }
    })
}

/// The judge of a finished turn: one short answer of a small model, on the provider of the chat.
pub(super) async fn ask_judge(app: &App, topic_id: &str, purpose: &str, model: impl Fn(&str) -> Option<&'static str>, prompt: &str) -> Result<String, String> {
    let registry = app.services.find::<Registry>().ok_or("not wired: server-providers::Registry")?;
    let id = topic_id.to_string();
    let pinned = read(app, "provider of a chat", move |db| Ok(db.query_row("SELECT provider FROM topics WHERE id = ?", [id], |r| r.get::<_, Option<String>>(0)).optional()?))
        .flatten()
        .flatten();
    let provider = pinned.as_deref().and_then(|name| registry.try_get(Some(name))).or_else(|| registry.try_get(None)).ok_or("no provider")?;
    let options = topics_server_providers::CompletionOptions {
        model: model(provider.name()).map(str::to_string),
        purpose: Some(purpose.into()),
        ..Default::default()
    };
    let message = topics_server_providers::ChatMessage { role: topics_server_providers::ChatRole::User, content: prompt.to_string() };
    let answer = provider.complete(vec![message], options).await.map_err(|e| e.to_string())?;
    match answer.error {
        Some(error) => Err(error),
        None => Ok(answer.content),
    }
}

/// The agent's last words, past the lines the server writes in its name.
pub(super) fn last_assistant_words(app: &App, session_key: &str) -> Result<Option<String>, String> {
    let key = session_key.to_string();
    let found = blocking(|| {
        app.ctx.db.read_blocking(move |db| {
            for row in rows_back(db, &MessageColumns, &key, None) {
                let row = row?;
                if row.role == "assistant" && !has_machine_mark(row.decoded.as_ref()) {
                    return Ok(row.content);
                }
            }
            Ok(None)
        })
    });
    found.map_err(|e| e.to_string())
}

impl GoalHost for GoalWorld {
    fn judge<'a>(&'a self, prompt: &'a str, turn: &'a TurnEnd) -> PortFuture<'a, Result<String, String>> {
        Box::pin(async move {
            let app = self.app.upgrade().ok_or("the server is stopping")?;
            ask_judge(&app, &turn.topic_id, "goal-judge", rules::goal_judge_model, prompt).await
        })
    }

    fn resend(&self, resend: Resend) -> PortFuture<'_, Result<(), String>> {
        Box::pin(async move {
            let app = self.app.upgrade().ok_or("the server is stopping")?;
            let response = route::post(&app, "/api/chat", continuation_body(&resend).to_string()).await?;
            continuation_outcome(Some(&RouteReply { status: response.status().as_u16(), code: None }))?;
            // The loop is sequential: the next round waits for this turn to end.
            route::drain(response.into_body()).await
        })
    }

    fn broadcast(&self, frame: Value) {
        if let Some(app) = self.app.upgrade() {
            app.ctx.events.publish(frame);
        }
    }

    fn append_assistant_notice<'a>(&'a self, session_key: &'a str, content: &'a str, blocks_json: &'a str) -> PortFuture<'a, Result<String, String>> {
        Box::pin(async move {
            let app = self.app.upgrade().ok_or("the server is stopping")?;
            let (session, content, blocks) = (session_key.to_string(), content.to_string(), blocks_json.to_string());
            app.ctx.db.write(move |db| insert_assistant_notice(db, &session, &content, &blocks)).await.map_err(|e| e.to_string())
        })
    }

    fn write_restart_notice<'a>(&'a self, topic_id: &'a str, session_key: &'a str, text: &'a str) -> PortFuture<'a, Result<(), String>> {
        Box::pin(async move {
            let app = self.app.upgrade().ok_or("the server is stopping")?;
            let (session, said) = (session_key.to_string(), text.to_string());
            let id = app.ctx.db.write(move |db| insert_restart_notification(db, &session, Some(&said))).await.map_err(|e| e.to_string())?;
            app.ctx.events.publish(restart_notification_frame(topic_id, session_key, &id, text, None));
            Ok(())
        })
    }

    fn is_busy(&self, session_key: &str) -> bool {
        self.app.upgrade().is_none_or(|app| busy(&app, session_key))
    }

    fn background_work(&self, session_key: &str) -> bool {
        let Some(app) = self.app.upgrade() else { return false };
        engine_background(&app, session_key).is_some_and(|s| s != "none")
            || command_wake(&app, session_key) != CommandWakeState::None
            || subagent_wake_state(&app, session_key) != "none"
            || awaits_card(&app, session_key)
            || server_waits(&app, session_key) != "none"
    }

    fn wake_queued(&self, session_key: &str) -> bool {
        let Some(app) = self.app.upgrade() else { return false };
        engine_background(&app, session_key) == Some("wake-queued")
            || command_wake(&app, session_key) == CommandWakeState::WakeQueued
            || subagent_wake_state(&app, session_key) == "wake-queued"
            || server_waits(&app, session_key) == "wake-queued"
    }

    fn declared_wait(&self, session_key: &str) -> bool {
        self.app.upgrade().is_some_and(|app| server_waits(&app, session_key) == "running")
    }

    fn gate_allows(&self, topic_id: &str) -> bool {
        self.app.upgrade().is_some_and(|app| paused_project_of_topic(&app, topic_id).is_none())
    }

    fn project_of_topic(&self, topic_id: &str) -> Option<String> {
        folder_of_topic(&*self.app.upgrade()?, topic_id).map(|folder| project_id_for_path(&folder))
    }

    fn hold_until_resumed(&self, project_id: &str, key: &str) {
        let Some(app) = self.app.upgrade() else { return };
        let (weak, held, runtime) = (Arc::downgrade(&app), key.to_string(), Handle::current());
        hold(&app, project_id, key, move || {
            runtime.spawn(async move {
                if let Some(goals) = weak.upgrade().and_then(|app| app.services.find::<GoalContinuation>()) {
                    goals.resume_held(&held).await;
                }
            });
        });
    }

    fn stopped_subagent_chat(&self, topic_id: &str) -> bool {
        let Some(app) = self.app.upgrade() else { return false };
        let id = topic_id.to_string();
        read(&app, "stopped sub-agent", move |db| Ok(wake_adoption::stopped_subagent_chat(db, &id))).unwrap_or(false)
    }

    fn topic_of_session(&self, session_key: &str) -> Option<(String, bool)> {
        let app = self.app.upgrade()?;
        let key = session_key.to_string();
        read(&app, "chat of a session", move |db| {
            Ok(db
                .query_row("SELECT id, archived FROM topics WHERE session_key = ?", [key], |r| {
                    Ok((r.get::<_, String>(0)?, r.get::<_, Option<i64>>(1)?.unwrap_or(0) != 0))
                })
                .optional()?)
        })
        .flatten()
    }

    fn last_assistant_words(&self, session_key: &str) -> Result<Option<String>, String> {
        last_assistant_words(&*self.app.upgrade().ok_or("the server is stopping")?, session_key)
    }

    fn has_open_question(&self, session_key: &str) -> bool {
        let Some(app) = self.app.upgrade() else { return false };
        let key = session_key.to_string();
        read(&app, "open question", move |db| {
            let mut statement = db.prepare("SELECT tool_calls FROM messages WHERE session_key = ? AND role = 'assistant' ORDER BY sort_order DESC LIMIT 20")?;
            let rows = statement.query_map([key], |r| Ok(topics_server_chat::turn::shared_message_blob::decode_col(r.get_ref(0)?).ok().flatten()))?;
            for row in rows {
                let calls: Vec<Value> = row?.and_then(|c| serde_json::from_str(&c).ok()).unwrap_or_default();
                if calls.iter().any(|c| c["status"] == "waiting_for_input") {
                    return Ok(true);
                }
            }
            Ok(false)
        })
        .unwrap_or(false)
    }

    fn now_ms(&self) -> i64 {
        now_ms()
    }

    fn set_timer(&self, session_key: &str, ms: i64) -> u64 {
        let id = self.next.fetch_add(1, Ordering::Relaxed) + 1;
        let (app, timers, session) = (self.app.clone(), self.timers.clone(), session_key.to_string());
        let mut held = lock(&self.timers);
        let task = tokio::spawn(async move {
            tokio::time::sleep(Duration::from_millis(ms.max(0) as u64)).await;
            // Out of the map first: clearing a fired timer must not stop its check-in.
            lock(&timers).remove(&id);
            check_in(app, session).await;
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
        println!("[goal] {line}");
    }
}

fn finished(turn: &TurnEnd) -> rules::FinishedTurn {
    rules::FinishedTurn {
        dispatched: turn.dispatched,
        end: turn.end.clone(),
        cause: turn.cause.clone(),
        discarded: turn.discarded,
        pending_ask: turn.pending_ask,
        background_work: turn.background_work,
        used_tools: turn.used_tools,
        last_assistant_text: turn.last_assistant_text.clone(),
    }
}

/// `services/goal-loop.ts`, as `server-system-around` ports it.
struct Rules;

impl GoalRules for Rules {
    fn turn_can_continue(&self, turn: &TurnEnd, goal: Option<&Value>) -> bool {
        let goal = goal.map(|g| (g["status"].as_str().unwrap_or_default(), g["loopState"].as_str().unwrap_or_default()));
        rules::turn_can_continue_goal(&finished(turn), goal)
    }

    fn tool_budget_resume_step(&self, turn: &TurnEnd, resumed_already: bool) -> String {
        rules::tool_budget_resume_step(&finished(turn), resumed_already).to_string()
    }

    fn goal_loop_step(&self, verdict: Option<&str>, counters: &LoopCounters, used_tools: bool) -> (LoopAction, LoopCounters) {
        let before = rules::LoopCounters { continuations: counters.continuations, idle_turns: counters.idle_turns, state: counters.state.clone() };
        let step = rules::goal_loop_step(verdict, &before, used_tools);
        let action = LoopAction { kind: step["action"]["kind"].as_str().unwrap_or("undecided").to_string(), attempt: step["action"]["attempt"].as_i64().unwrap_or(0) };
        let next = LoopCounters {
            continuations: step["loop"]["continuations"].as_i64().unwrap_or(counters.continuations),
            idle_turns: step["loop"]["idleTurns"].as_i64().unwrap_or(counters.idle_turns),
            state: step["loop"]["state"].as_str().unwrap_or(&counters.state).to_string(),
        };
        (action, next)
    }

    fn parse_verdict(&self, answer: &str) -> Option<String> {
        rules::parse_goal_verdict(answer).map(str::to_string)
    }

    fn judge_prompt(&self, goal: &str, steps: &[Value], last_assistant_text: &str) -> String {
        let text = |v: &Value| v.as_str().unwrap_or_default().to_string();
        let steps: Vec<(String, String)> = steps.iter().map(|s| (text(&s["content"]), text(&s["status"]))).collect();
        rules::goal_judge_prompt(goal, &steps, last_assistant_text)
    }

    fn nudge_text(&self, goal: &str, background_still_running: bool) -> String {
        rules::goal_nudge_text(goal, background_still_running)
    }

    fn stop_notice(&self, action: &LoopAction, goal: &str) -> Option<String> {
        rules::goal_stop_notice(&action.kind, goal)
    }

    fn tool_budget_resume_text(&self) -> String {
        rules::TOOL_BUDGET_RESUME_TEXT.to_string()
    }

    fn tool_budget_stop_notice(&self) -> String {
        rules::tool_budget_stop_notice(topics_server_native_agent::engine::agent_loop::max_iterations() as i64)
    }
}

// ---- install and start ----

pub(super) fn install(app: &Arc<App>) {
    card_wake::install(app);
    app.services.put(Arc::new(Wakes::default()));
    app.services.put(Arc::new(SubagentWakeHub::default()));
    let world = GoalWorld { app: Arc::downgrade(app), timers: Arc::default(), next: AtomicU64::new(0) };
    app.services.put(Arc::new(GoalContinuation::new(app.ctx.db.clone(), Arc::new(world), Arc::new(Rules))));
}

/// After the boot closed the rows of the turns that cannot have survived, and
/// after the fleet attached the primary lease: a server that waits for it wakes
/// nobody until it holds it.
pub(super) fn start(app: &Arc<App>) {
    let (weak, runtime) = (Arc::downgrade(app), Handle::current());
    app.services.get::<ResumeGate>().when_resume_allowed(&Role(app), WAKES, move || {
        let Some(app) = weak.upgrade() else { return };
        let _runtime = runtime.enter();
        begin(&app);
    });
}

fn begin(app: &Arc<App>) {
    card_wake::start(app);
    let (wakes, hub) = (app.services.get::<Wakes>(), app.services.get::<SubagentWakeHub>());
    {
        let world = WakeWorld { app: Arc::downgrade(app), streams: Mutex::default(), next: AtomicU64::new(0) };
        let mut running = lock(&wakes.running);
        let runtime = Handle::current();
        let (wake, parents) = hub.start(SubagentWake::new(Arc::new(world), WakeOptions::default()));
        for parent in parents {
            spawn_worker(&runtime, wake.clone(), parent);
        }
        *running = Some((wake, runtime));
    }
    // The sessions kept for their background work, and those a `run_command`
    // still owes a wake: their goals wait again. Deferred: every `start` first.
    let weak = Arc::downgrade(app);
    tokio::spawn(async move {
        tokio::time::sleep(Duration::from_secs(5)).await;
        let Some(app) = weak.upgrade() else { return };
        let Some(goals) = app.services.find::<GoalContinuation>() else { return };
        let mut sessions = app.services.find::<ClaudeCodeEngine>().and_then(|e| e.get()).map(|e| e.background_session_keys()).unwrap_or_default();
        if let Some(commands) = app.services.find::<Commands>() {
            for key in blocking(|| commands.sessions_awaiting_command_wake()) {
                if !sessions.contains(&key) {
                    sessions.push(key);
                }
            }
        }
        goals.resume_after_boot(&sessions).await;
    });
}

#[cfg(test)]
mod tests {
    use std::path::PathBuf;

    use topics_server_chat_around::ports::GoalHost;
    use super::*;

    struct Scratch(PathBuf);

    impl Drop for Scratch {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.0);
        }
    }

    fn built(at: &Scratch) -> Arc<App> {
        let data = at.0.join("data");
        let options = topics_server_db::OpenOptions { data_dir: data.clone(), migrations: topics_server_db::MigrationSource::Embedded, retired: false, fenced: false };
        drop(topics_server_db::Database::open(&options, &topics_server_db::SystemEnv).unwrap());
        let bun = topics_server_core::Bun::new(1, "test");
        let ctx = topics_server_core::Ctx {
            db: topics_server_core::Db::new(Some(topics_server_db::database_file_path(&data, false)), [topics_server_core::SOLE_WRITER.to_string()]),
            home: at.0.join("home"),
            data_dir: data,
            caller: topics_server_core::Caller::unknown(),
            events: topics_server_core::Events::new(bun.clone()),
            bun,
        };
        App::build(ctx, at.0.clone(), 1)
    }

    fn scratch(name: &str) -> Scratch {
        let at = Scratch(std::env::temp_dir().join(format!("topics-wakes-{name}-{}", std::process::id())));
        std::fs::create_dir_all(&at.0).unwrap();
        at
    }

    /// A lease this server holds only when told to.
    #[derive(Default)]
    struct Lease(std::sync::atomic::AtomicBool);

    impl topics_server_fleet::primary::role::LeaseView for Lease {
        fn lease_is_primary(&self) -> bool {
            self.0.load(Ordering::SeqCst)
        }
    }

    /// Two servers on one lease: the one that does not hold it resumes no turn
    /// and wakes no chat, and starts by itself the moment it holds it.
    #[tokio::test(flavor = "multi_thread")]
    async fn a_server_without_the_primary_lease_wakes_nobody_until_it_holds_it() {
        use topics_server_chat::api::ResumeRefusal;
        use topics_server_chat::ports::ResumeRole;
        use topics_server_fleet::ports::primary::Host;
        let at = scratch("lease");
        let app = built(&at);
        assert_eq!(Role(&app).refusal(), None, "no lease configured: nothing changes");
        let lease = Arc::new(Lease::default());
        app.services.get::<topics_server_fleet::primary::role::PrimaryRole>().attach_lease(Some(lease.clone()));
        assert_eq!(Role(&app).refusal(), Some(ResumeRefusal::NotPrimary));
        crate::wire::chat_around::start_wakes(&app);
        let running = || lock(&app.services.get::<Wakes>().running).is_some();
        assert!(!running(), "a server that waits for the lease started its wakes");

        lease.0.store(true, Ordering::SeqCst);
        let server = crate::wire::fleet::machines::ports::Server(Arc::downgrade(&app));
        std::thread::spawn(move || server.primary_acquired()).join().unwrap();
        assert!(running(), "the lease is held and nobody wakes");
    }

    async fn sql(app: &App, statement: &'static str) {
        app.ctx.db.write(move |db| db.execute_batch(statement)).await.unwrap();
    }

    /// The statements of the two hosts against the schema of the server.
    #[tokio::test(flavor = "multi_thread")]
    async fn the_hosts_read_the_real_tables() {
        let at = scratch("sql");
        let app = built(&at);
        sql(&app, "INSERT INTO topics (id, name, slug, session_key, created_at, updated_at) VALUES ('t', 'n', 'n', 'topic:t', 'now', 'now');
            INSERT INTO tasks (id, project_id, text, status, created_by_topic_id, created_at, updated_at) VALUES ('c', 'p', 'x', 'in_progress', 't', 'now', '9999-01-01');
            INSERT INTO messages (id, session_key, role, content, partial, timestamp, sort_order, branch_index) VALUES ('m', 'topic:t', 'assistant', 'last words', 0, 'now', 0, 0);").await;
        let world = GoalWorld { app: Arc::downgrade(&app), timers: Arc::default(), next: AtomicU64::new(0) };
        assert!(awaits_card(&app, "topic:t"));
        assert!(!busy(&app, "topic:t"));
        assert_eq!(world.topic_of_session("topic:t"), Some(("t".into(), false)));
        assert_eq!(world.last_assistant_words("topic:t"), Ok(Some("last words".into())));
        assert!(!world.has_open_question("topic:t"));
        assert!(world.gate_allows("t"));
        assert!(!world.stopped_subagent_chat("t"));
        let id = world.append_assistant_notice("topic:t", "stopped", "[]").await.unwrap();
        assert!(!id.is_empty());
        world.write_restart_notice("t", "topic:t", "cut").await.unwrap();
        assert_eq!(world.last_assistant_words("topic:t").map(|w| w.is_some()), Ok(true));
        sql(&app, "UPDATE tasks SET status = 'done'; UPDATE messages SET partial = 1 WHERE id = 'm';").await;
        assert!(!awaits_card(&app, "topic:t"));
        assert!(busy(&app, "topic:t"));
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn a_goal_waits_with_the_chat_for_a_pull_request_or_a_local_fact() {
        let at = scratch("server-waits");
        let app = built(&at);
        assert_eq!(server_waits(&app, "topic:t"), "none");
        sql(&app, "INSERT INTO topics (id, name, slug, session_key, created_at, updated_at) VALUES ('t', 'n', 'n', 'topic:t', 'now', 'now');
            INSERT INTO local_waits (id, session_key, kind, target, expires_at, created_at) VALUES ('w', 'topic:t', 'pid', '42', '2999-01-01T00:00:00.000Z', 'now');").await;
        assert_eq!(server_waits(&app, "topic:t"), "running");
        let world = GoalWorld { app: Arc::downgrade(&app), timers: Arc::default(), next: AtomicU64::new(0) };
        assert!(world.declared_wait("topic:t") && !world.declared_wait("topic:other"));
        sql(&app, "UPDATE local_waits SET state = 'matched', wake_state = 'pending';").await;
        assert_eq!(server_waits(&app, "topic:t"), "wake-queued");
        assert!(!world.declared_wait("topic:t"), "the wait is over, its wake is on the way");
        // The message is in the chat already: only the mark of its delivery is missing.
        sql(&app, "INSERT INTO messages (id, session_key, role, content, timestamp, client_message_id) VALUES ('m', 'topic:t', 'user', 'x', 'now', 'mail-wait:w');").await;
        assert_eq!(server_waits(&app, "topic:t"), "none");
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn a_card_still_running_is_owed_to_its_chat_after_a_restart() {
        let at = scratch("open-cards");
        let app = built(&at);
        sql(&app, "INSERT INTO topics (id, name, slug, session_key, created_at, updated_at) VALUES ('t', 'n', 'n', 'topic:t', 'now', 'now');
            INSERT INTO tasks (id, project_id, text, status, origin_topic_id, created_at, updated_at) VALUES ('c', 'p', 'x', 'in_progress', 't', '2000-01-01', '2000-01-01');").await;
        assert!(awaits_card(&app, "topic:t"));
        sql(&app, "UPDATE tasks SET dispatch_state = 'failed';").await;
        assert!(!awaits_card(&app, "topic:t"));
        sql(&app, "UPDATE tasks SET dispatch_state = NULL, assigned_topic_id = 't';").await;
        assert!(!awaits_card(&app, "topic:t"));
    }

    /// A chat nobody may wake gets the result as a row and its durable copy is
    /// settled.
    #[tokio::test(flavor = "multi_thread")]
    async fn a_result_of_an_archived_chat_becomes_a_row_and_wakes_nobody() {
        let at = scratch("wake");
        let app = built(&at);
        assert!(can_wake(&app));
        sql(&app, "INSERT INTO topics (id, name, slug, session_key, archived, created_at, updated_at) VALUES ('t', 'n', 'n', 'topic:t', 1, 'now', 'now');").await;
        start(&app);
        let (said, heard) = std::sync::mpsc::channel::<&'static str>();
        let (row, settle) = (said.clone(), said);
        request_wake(
            &app,
            ExitWake {
                parent_session_key: "topic:t".into(),
                result: json!({ "agentId": "a", "name": "n", "turn": 1, "status": "failed", "text": "" }),
                write_row: Arc::new(move || row.send("row").map_err(|e| e.to_string())),
                settle: Arc::new(move || drop(settle.send("settle"))),
                row_written: false,
                note_row_written: Arc::new(|| {}),
            },
        );
        let both = tokio::task::spawn_blocking(move || [heard.recv_timeout(Duration::from_secs(20)), heard.recv_timeout(Duration::from_secs(20))]).await.unwrap();
        assert_eq!(both, [Ok("row"), Ok("settle")]);
        // The callback is dropped just after `settle` returns, on the worker's thread.
        let wakes = app.services.get::<Wakes>();
        let deadline = std::time::Instant::now() + Duration::from_secs(5);
        while !lock(&wakes.callbacks).is_empty() && std::time::Instant::now() < deadline {
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
        assert!(lock(&wakes.callbacks).is_empty());
    }
}
