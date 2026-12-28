//! The judge of a headless turn gone silent (`watchHeadlessBody` of
//! `server/boot/headless-turns.ts`): past the idle time a cheap model reads the
//! end of the chat, and only its "stuck" ends the turn. A wait that is ours, a
//! person's or of a running tool is never put to it.

use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex, Weak};
use std::time::Duration;

use serde_json::{json, Value};
use tokio::runtime::Handle;
use topics_server_chat::api::{foreground_tool_hold, Tick, TurnBodyFlushers, TurnDeadline as Clock};
use topics_server_chat::ports::StallWatch;
use topics_server_chat::resume::stale_stream_sweep::FOREGROUND_TOOL_HOLD_MS;
use topics_server_chat::turn::headless_turns::{rearm_message, stall_transcript_tail};
use topics_server_chat_around::ports::{DeadlineWatch, StallWatch as Questions, TurnDeadline, TurnDeadlines};
use topics_server_chat_around::stall_detector::{arm_stall_detector, StallDetector};
use topics_server_chat_around::stall_judge::{judge_stall, StallVerdict};
use topics_server_core::js::now_ms;
use topics_server_core::off_the_loop;
use topics_server_prompt::service::PromptService;
use topics_server_prompt::LoadOpts;
use topics_server_providers::api::{ChatMessage, ChatRole, CompletionOptions};
use topics_server_providers::host::Plugs;
use topics_server_providers::registry::Registry;
use topics_server_shared::server::swap_freeze_hold::SwapFreezeHold;
use topics_server_subagents::Subagents;

use super::state::{lock, TurnEnds};
use crate::wire::claude_code::ClaudeCodeEngine;
use crate::wire::review::ChecksGate;
use crate::App;

const JUDGE_MODEL: &str = "claude-haiku-4-5";

/// `isChecksHold`: the session is silent because its delivery waits for our checks.
pub(super) fn is_checks_hold(app: &App, session_key: &str) -> bool {
    let Some(gate) = app.services.find::<ChecksGate>() else { return false };
    let running = |task: &str| gate.is_running(task);
    app.ctx.db.read_blocking(|db| Ok(topics_server_review::checks::api::is_checks_hold(db, Some(&running), session_key))).unwrap_or(false)
}

/// `armTurnDeadline` on the clock of the server.
struct Timers(Handle);

struct Timer {
    clock: Arc<Mutex<Clock>>,
    task: tokio::task::AbortHandle,
}

impl TurnDeadlines for Timers {
    fn arm(&self, ms: u64, watch: Arc<dyn DeadlineWatch>) -> Box<dyn TurnDeadline> {
        let (clock, first) = Clock::arm(ms as i64, None, now_ms());
        let clock = Arc::new(Mutex::new(clock));
        let ticking = clock.clone();
        let task = self.0.spawn(async move {
            let mut wait = first;
            loop {
                tokio::time::sleep(Duration::from_millis(wait.max(1) as u64)).await;
                // The holds read the database.
                let tick = off_the_loop(|| {
                    let held = watch.is_waiting_for_human();
                    let tick = lock(&ticking).tick(now_ms(), held);
                    if held && matches!(tick, Tick::Sleep(_)) {
                        watch.on_rearm();
                    }
                    tick
                });
                match tick {
                    Tick::Sleep(ms) => wait = ms,
                    Tick::Expired => return watch.on_expired(),
                    Tick::Cleared => return,
                }
            }
        });
        Box::new(Timer { clock, task: task.abort_handle() })
    }
}

impl TurnDeadline for Timer {
    fn clear(&self) {
        lock(&self.clock).clear();
        self.task.abort();
    }

    fn note_activity(&self) {
        lock(&self.clock).note_activity(now_ms());
    }
}

/// What the detector asks about one session.
struct Session {
    app: Weak<App>,
    handle: Handle,
    key: String,
    stuck: Arc<AtomicBool>,
    last_rearm: Arc<Mutex<Option<String>>>,
}

impl Session {
    fn ask<T: Default>(&self, read: impl FnOnce(&App) -> T) -> T {
        self.app.upgrade().map(|app| read(&app)).unwrap_or_default()
    }
}

/// What the turn holds in memory goes to its row first: writes are throttled.
fn flush(app: &App, session_key: &str) {
    if let Some(flushers) = app.services.find::<TurnBodyFlushers>() {
        flushers.flush(session_key);
    }
}

impl Questions for Session {
    fn is_waiting_for_human(&self) -> bool {
        self.ask(|app| app.services.find::<Plugs>().is_some_and(|plugs| plugs.is_human_hold(&self.key)))
    }

    fn is_waiting_for_checks(&self) -> bool {
        self.ask(|app| is_checks_hold(app, &self.key))
    }

    fn is_frozen(&self) -> bool {
        self.ask(|app| app.services.find::<SwapFreezeHold>().is_some_and(|hold| hold.is_swap_freeze_hold(&self.key)))
    }

    /// Only the Claude Code engine reports work that can speak inside the turn.
    fn is_waiting_for_background(&self) -> bool {
        self.ask(|app| app.services.find::<ClaudeCodeEngine>().and_then(|e| e.get()).is_some_and(|engine| engine.has_task_work(&self.key)))
    }

    fn is_waiting_for_subagent(&self) -> bool {
        self.ask(|app| app.services.find::<Subagents>().is_some_and(|s| s.runtime().awaits_foreground_child(&self.key)))
    }

    fn is_tool_running(&self) -> bool {
        self.ask(|app| {
            let Some(prompt) = app.services.find::<PromptService>() else { return false };
            let Some(message_id) = prompt.streams().is_streaming(&self.key).map(|s| s.message_id.clone()) else { return false };
            flush(app, &self.key);
            let row = app.ctx.db.read_blocking(|db| Ok(prompt.thread(db).get_message_by_id(&message_id).ok().flatten())).ok().flatten();
            foreground_tool_hold(row.map(Value::Object).as_ref(), now_ms() as f64, FOREGROUND_TOOL_HOLD_MS)
        })
    }

    fn get_tail(&self) -> Option<String> {
        off_the_loop(|| {
            self.ask(|app| {
                let prompt = app.services.find::<PromptService>()?;
                let columns = LoadOpts { with_blocks: false, ..LoadOpts::default() };
                let rows = app.ctx.db.read_blocking(|db| Ok(prompt.thread(db).load_active_thread(&self.key, columns).ok())).ok().flatten()?;
                stall_transcript_tail(&rows.into_iter().map(Value::Object).collect::<Vec<_>>())
            })
        })
    }

    fn judge(&self, tail: String) -> std::pin::Pin<Box<dyn std::future::Future<Output = StallVerdict> + Send + '_>> {
        let judge = self.app.upgrade().and_then(|app| app.services.find::<Registry>()).and_then(|r| r.try_get(Some("claude-code")));
        Box::pin(async move {
            let complete = |prompt: String| async move {
                let judge = judge.ok_or_else(|| "the claude-code provider is not registered".to_string())?;
                let asked = vec![ChatMessage { role: ChatRole::User, content: prompt }];
                let options = CompletionOptions { model: Some(JUDGE_MODEL.into()), purpose: Some("stall-judge".into()), ..CompletionOptions::default() };
                judge.complete(asked, options).await.map(|said| said.content).map_err(|e| e.to_string())
            };
            judge_stall(complete, &tail).await
        })
    }

    fn on_stuck(&self) {
        self.stuck.store(true, Ordering::SeqCst);
        eprintln!("[turn] stall detector recycling {}: judge found it stuck", self.key);
        let Some(app) = self.app.upgrade() else { return };
        let key = self.key.clone();
        self.handle.spawn(async move {
            if let Err(error) = super::turns::abort_turn(&app, &key, "stall").await {
                eprintln!("[turn] {key} not aborted after a stall: {error}");
            }
            // The reader leaves a silent body on a deposited end, which a stop
            // that found no open turn does not write.
            if let Some(ends) = app.services.find::<TurnEnds>() {
                if ends.read(&key).is_none() {
                    ends.record(&key, json!({ "end": "cancelled", "cause": "stall" }));
                }
            }
        });
    }

    /// Once per change of reason: a hold of an hour would say it every minute.
    fn on_rearm(&self, reason: &str) {
        let mut last = lock(&self.last_rearm);
        if last.as_deref() != Some(reason) {
            *last = Some(reason.to_string());
            println!("{}", rearm_message(reason, &self.key));
        }
    }
}

struct Armed {
    detector: StallDetector,
    stuck: Arc<AtomicBool>,
    last_rearm: Arc<Mutex<Option<String>>>,
}

impl StallWatch for Armed {
    fn note_activity(&mut self) {
        self.detector.note_activity();
        *lock(&self.last_rearm) = None;
    }

    fn stuck(&self) -> bool {
        self.stuck.load(Ordering::SeqCst)
    }

    fn clear(&mut self) {
        self.detector.clear();
    }
}

pub(super) fn arm(app: &Arc<App>, handle: Handle, session_key: &str, idle_ms: i64) -> Box<dyn StallWatch> {
    let (stuck, last_rearm) = (Arc::<AtomicBool>::default(), Arc::<Mutex<Option<String>>>::default());
    let session = Session { app: Arc::downgrade(app), handle: handle.clone(), key: session_key.to_string(), stuck: stuck.clone(), last_rearm: last_rearm.clone() };
    let detector = arm_stall_detector(idle_ms.max(1) as u64, Arc::new(session), Arc::new(Timers(handle)));
    Box::new(Armed { detector, stuck, last_rearm })
}
