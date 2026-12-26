//! `task-dispatcher-hold.ts`: holds that come from the provider, not from the
//! machine: plan windows, walls, held launches, and which start errors no retry
//! fixes.

use std::cell::{Cell, RefCell};
use std::rc::Rc;

use indexmap::IndexMap;
use serde_json::{json, Value};

use crate::api::Task;
use crate::engine::Engine;
use crate::ports::{PortError, PortResult};
use crate::support::{CHIP_QUEUED, PLAN_SPENT_NOTE};
use crate::types::{text, PlanWait, TaskExt};

/// How long `task_plan_wait` reuses a board's routing switch and the "a runtime is free" answer.
pub const HOLD_READ_TTL_MS: i64 = 5_000;
/// `BOARD_HOLD_KEY` of `lib/provider-hold.ts`.
const BOARD_HOLD_KEY: &str = "claude-board";
/// `shared/provider-hold.ts`.
const PLAN_CLIENT_MARGIN_AT: u32 = 70;
const PLAN_PRIORITY_CARD_MIN: f64 = 3.0;

#[derive(Default)]
pub struct HoldState {
    routing_memo: RefCell<IndexMap<String, (i64, Option<bool>)>>,
    live_chat: Cell<Option<(i64, bool)>>,
    free_runtime: Cell<Option<(i64, bool)>>,
}

fn fresh(memo_at: i64, now: i64) -> bool {
    now >= memo_at && now - memo_at < HOLD_READ_TTL_MS
}

fn ms(value: &Value, key: &str) -> i64 {
    value.get(key).and_then(Value::as_f64).unwrap_or(0.0) as i64
}

impl Engine {
    fn board_routing(self: &Rc<Self>, project_id: &str) -> Option<bool> {
        let now = self.clock();
        if let Some(&(at, value)) = self.hold.routing_memo.borrow().get(project_id) {
            if fresh(at, now) {
                return value;
            }
        }
        // No board row: the task decides.
        let value = self.ports.get_board_settings(project_id).ok().and_then(|s| s.get("dispatchTopicsRouting").and_then(Value::as_bool));
        let mut memo = self.hold.routing_memo.borrow_mut();
        if memo.len() >= 200 {
            memo.clear();
        }
        memo.insert(project_id.to_string(), (now, value));
        value
    }

    fn client_chat_live(self: &Rc<Self>) -> bool {
        let now = self.clock();
        if let Some((at, value)) = self.hold.live_chat.get() {
            if fresh(at, now) {
                return value;
            }
        }
        let value = self.ports.live_client_turn();
        self.hold.live_chat.set(Some((now, value)));
        value
    }

    fn runtime_is_free(self: &Rc<Self>) -> bool {
        let now = self.clock();
        if let Some((at, value)) = self.hold.free_runtime.get() {
            if fresh(at, now) {
                return value;
            }
        }
        let Some(value) = self.ports.automatic_model_available() else { return false };
        self.hold.free_runtime.set(Some((now, value)));
        value
    }

    fn switch_of(self: &Rc<Self>, task: &Task, selected: Option<&str>) -> bool {
        let switch = task.get("topicsRouting").and_then(Value::as_bool).or_else(|| self.board_routing(task.project_id()));
        self.ports.effective_topics_routing(switch, selected, "task", task.get("createdAt").and_then(Value::as_str))
    }

    /// Why this card waits for its provider. The memo belongs to whichever
    /// provider the card would run on, never to the whole machine.
    pub fn task_plan_wait(self: &Rc<Self>, task: &Task, model: Option<&str>, starting: bool, quiet: bool) -> Option<PlanWait> {
        let now = self.clock();
        let claude_hold = self.ports.provider_hold(now, None).or_else(|| self.ports.provider_hold(now, Some(BOARD_HOLD_KEY)));
        let codex_hold = self.ports.provider_hold(now, Some("codex"));
        // The early stop, unless a person lifted it for this window.
        let mut window = if starting { self.ports.claude_early_stop(now, None) } else { None };
        // The tighter margin, only for a card about to start: with a client's
        // chat turn live nothing new starts; otherwise only client and urgent cards do.
        let mut margin_for_chat: Option<bool> = None;
        if starting && window.is_none() {
            if let Some(strict) = self.ports.claude_early_stop(now, Some(f64::from(PLAN_CLIENT_MARGIN_AT))) {
                let chat_live = self.client_chat_live();
                let exempt = !chat_live && (task.priority() >= PLAN_PRIORITY_CARD_MIN || self.ports.is_client_project(task.project_id()));
                if chat_live || !exempt {
                    window = Some(strict);
                    margin_for_chat = Some(chat_live);
                }
            }
        }
        let near_limit = window.is_some();
        if claude_hold.is_none() && codex_hold.is_none() && !near_limit {
            return None;
        }
        let mut topic_id = task.assigned_topic_id().map(str::to_string);
        if topic_id.is_none() && task.get("reuseBlockerContext").and_then(Value::as_bool) == Some(true) {
            if let Some(blocker) = text(task, "blockedByTaskId") {
                topic_id = self
                    .ports
                    .queue_cards(&[blocker.to_string()])
                    .ok()
                    .and_then(|cards| cards.first().and_then(|c| c.assigned_topic_id().map(str::to_string)));
            }
        }
        let session = topic_id.as_deref().and_then(|id| self.ports.topic_model_selection(id));
        let mut provider = session.as_ref().and_then(|s| text(s, "provider")).map(str::to_string);
        if provider.is_none() {
            let selected = model.or_else(|| task.model());
            let selection = self.ports.task_model_selection(selected);
            // Same switch the launch reads: the task's, then the board's, then the legacy prefix.
            let topics_routing = self.switch_of(task, selected);
            // The switch does not narrow the Automatic ballot, so a free runtime elsewhere is a way out.
            if topic_id.is_none() && text(&selection, "model").is_none() && text(&selection, "provider").is_none() && self.runtime_is_free() {
                return None;
            }
            provider = match self.ports.resolve_task_provider(selected, Some(topics_routing)) {
                // Unavailable routing is reported by createTopic, not disguised as quota.
                Some(Err(_)) => return None,
                Some(Ok(resolved)) => Some(resolved),
                None => Some(text(&selection, "provider").unwrap_or("topics").to_string()),
            };
        }
        let provider = provider.filter(|p| !p.is_empty())?;
        let hold_key = self.ports.provider_hold_key(&provider)?;
        let hold = if hold_key == "codex" { codex_hold } else { claude_hold };
        let near_limit = hold_key == "claude" && near_limit;
        if hold.is_none() && !near_limit {
            return None;
        }
        let label = self.ports.provider_hold_label(&hold_key);
        if let Some(hold) = hold {
            return Some(self.wall_wait(&hold, &label, hold_key, quiet));
        }
        let window = window?;
        let until_ms = ms(&window, "resetsAtMs");
        let pct = (window.get("utilization").and_then(Value::as_f64).unwrap_or(0.0) + 0.5).floor() as i64;
        let at = self.ports.hold_until_label(until_ms, self.clock());
        if !quiet && self.core.shared.borrow().plan_window_announced != until_ms {
            self.core.shared.borrow_mut().plan_window_announced = until_ms;
            self.log(&format!("{label} dispatch waiting: five-hour window at {pct}%, resumes at {at}"));
        }
        let reason = match margin_for_chat {
            Some(chat_live) => {
                let why = if chat_live {
                    "c'e' una chat cliente in corso e il margine e' suo" // allow-italian: task queue reason
                } else {
                    "parte solo il lavoro dei clienti e le card urgenti" // allow-italian: task queue reason
                };
                format!("{label}: finestra di 5 ore al {pct}% (soglia {PLAN_CLIENT_MARGIN_AT}%): {why}. Attesa del reset delle {at}.") // allow-italian: task queue reason
            }
            None => format!("{label}: finestra di 5 ore al {pct}%. Nuovi task in attesa del reset delle {at}."), // allow-italian: task queue reason
        };
        Some(PlanWait { until_ms: Some(until_ms), reason, asks_a_person: false, slot: None, provider: hold_key, brake: true })
    }

    fn wall_wait(self: &Rc<Self>, hold: &Value, label: &str, hold_key: String, quiet: bool) -> PlanWait {
        let reason_of_hold = hold.get("reason").and_then(Value::as_str).unwrap_or("");
        let since = ms(hold, "sinceMs");
        let announce = !quiet && self.core.shared.borrow().hold_announced != since;
        let wait = |until_ms, reason, asks_a_person, slot| PlanWait { until_ms, reason, asks_a_person, slot, provider: hold_key.clone(), brake: false };
        // An API outage is no window: its end is pushed on by every retry, so it names none.
        if hold.get("window").and_then(Value::as_str) == Some("api-down") {
            if announce {
                self.core.shared.borrow_mut().hold_announced = since;
                self.log(&format!("{label} dispatch waiting: {reason_of_hold}, resumes when the API answers again"));
            }
            return wait(None, format!("{label}: {reason_of_hold}. Riparte appena l'API torna a rispondere."), false, None); // allow-italian: task queue reason
        }
        // A wall of days is not a window rotating: the plan is spent, and only a person moves the cards.
        let now = self.clock();
        let until_ms = ms(hold, "untilMs");
        let asks_a_person = self.ports.hold_asks_a_person(hold, now);
        let ends_at = self.ports.hold_until_label(until_ms, now);
        let days = (((until_ms - self.clock()) as f64 / 86_400_000.0).ceil() as i64).max(1);
        if announce {
            self.core.shared.borrow_mut().hold_announced = since;
            if asks_a_person {
                self.log(&format!("{label} dispatch waiting: {reason_of_hold}, and the wall is {days} days away (until {ends_at}): this is a spent plan, not a window reset"));
            } else {
                self.log(&format!("{label} dispatch waiting: {reason_of_hold}, resumes at {ends_at}"));
            }
        }
        if asks_a_person {
            // The note owns one slot in the thread: the sentence changes day by day, the condition does not.
            let reason = format!("{label}: {reason_of_hold}. L'attesa arriva al {ends_at}, fra {days} giorni: non e' il reset di una finestra, e' il piano esaurito. {PLAN_SPENT_NOTE}"); // allow-italian: task queue reason
            return wait(Some(until_ms), reason, true, Some(format!("{label}: ")));
        }
        wait(Some(until_ms), format!("{label}: {reason_of_hold}. Ripresa dopo il reset delle {ends_at}."), false, None) // allow-italian: task queue reason
    }

    pub fn mark_plan_wait(self: &Rc<Self>, task: &Task, reason: &str) -> PortResult<()> {
        if task.dispatch_state() == Some(CHIP_QUEUED) && task.dispatch_error() == Some(reason) {
            return Ok(());
        }
        let updated = self.ports.set_dispatch_state(json!({ "taskId": task.id(), "state": CHIP_QUEUED, "error": reason }))?;
        self.emit(&updated);
        Ok(())
    }

    /// The bare `queued` chip, written only when the row does not carry it
    /// already: the holds run at every poll. Returns whether it wrote and sent.
    pub fn queue_chip(self: &Rc<Self>, task: &Task, error: Option<&str>) -> bool {
        if task.dispatch_state() == Some(CHIP_QUEUED) && task.dispatch_error() == error {
            return false;
        }
        match self.ports.set_dispatch_state(json!({ "taskId": task.id(), "state": CHIP_QUEUED, "error": error })) {
            Ok(updated) => {
                self.emit(&updated);
                true
            }
            Err(_) => false,
        }
    }

    /// A hold may arrive while the async model picker runs, before any resource exists.
    pub fn defer_held_launch(self: &Rc<Self>, task: &Task, model: Option<&str>) -> PortResult<bool> {
        let Some(wait) = self.task_plan_wait(task, model, true, false) else { return Ok(false) };
        let queued = self.release_and_emit(json!({ "taskId": task.id(), "requeue": true, "rollbackAttempt": true, "reason": wait.reason }), true)?;
        self.mark_plan_wait(&queued, &wait.reason)?;
        Ok(true)
    }

    pub fn pending_provider_reason(self: &Rc<Self>, error: &PortError) -> Option<String> {
        (error.code.as_deref() == Some("task_provider_pending")).then(|| error.message.clone())
    }

    /// A provider and model this machine cannot run: retrying repeats the error forever.
    fn hard_routing_block(self: &Rc<Self>, error: &PortError) -> Option<String> {
        // No agent for the model on this machine: the origin reads the phrase to move the card.
        let unavailable = self.ports.is_model_unavailable(&error.message, error.code.as_deref());
        (unavailable || error.code.as_deref() == Some("task_model_unavailable")).then(|| error.message.clone())
    }

    /// A failure requeuing cannot fix, as the reason the card parks with. A git
    /// operation that failed is not one: it can be flaky and keeps the retry.
    pub fn permanent_setup_block(self: &Rc<Self>, error: &PortError) -> Option<String> {
        if error.name.as_deref() == Some("WorktreeRefusalError") {
            return Some(format!("{}. Disattiva 'worktree isolato' nelle impostazioni del board per eseguire in-place.", error.message)); // allow-italian: park reason
        }
        self.hard_routing_block(error)
    }

    /// Whether the card runs on the native engine, with the switch the launch reads.
    pub fn native_engine(self: &Rc<Self>, task: &Task, selected: Option<&str>) -> bool {
        self.switch_of(task, selected.or_else(|| task.model()))
    }

    pub fn defer_pending_provider(self: &Rc<Self>, task_id: &str, reason: &str) -> PortResult<()> {
        let queued = self.release_and_emit(json!({ "taskId": task_id, "requeue": true, "rollbackAttempt": true, "reason": reason }), true)?;
        self.mark_plan_wait(&queued, reason)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::fake::{with_engine, Fake};

    fn card() -> Value {
        json!({ "id": "c1", "projectId": "p", "priority": 1, "model": "claude:opus", "createdAt": "2026-01-01T00:00:00.000Z" })
    }

    #[test]
    fn no_hold_no_wait() {
        with_engine(Fake::new(), |engine, _| async move {
            assert_eq!(engine.task_plan_wait(&card(), None, true, false), None);
        });
    }

    #[test]
    fn a_wall_names_its_reset_and_a_codex_wall_does_not_hold_claude() {
        with_engine(Fake::new(), |engine, fake| async move {
            let now = engine.clock();
            fake.set_hold("codex", json!({ "untilMs": now + 60_000, "sinceMs": now, "reason": "limite", "window": "five-hour" }));
            assert_eq!(engine.task_plan_wait(&card(), None, false, false), None);
            fake.set_hold("claude", json!({ "untilMs": now + 60_000, "sinceMs": now, "reason": "limite", "window": "five-hour" }));
            let wait = engine.task_plan_wait(&card(), None, false, false).expect("held");
            assert_eq!(wait.until_ms, Some(now + 60_000));
            assert!(wait.reason.starts_with("Claude: limite. Ripresa dopo il reset delle "));
            assert!(!wait.asks_a_person && !wait.brake);
        });
    }

    #[test]
    fn a_wall_of_days_asks_a_person_and_an_outage_names_no_end() {
        with_engine(Fake::new(), |engine, fake| async move {
            let now = engine.clock();
            fake.set_hold("claude", json!({ "untilMs": now + 3 * 86_400_000_i64, "sinceMs": now, "reason": "piano", "window": "weekly" }));
            let wait = engine.task_plan_wait(&card(), None, false, false).expect("held");
            assert!(wait.asks_a_person);
            assert_eq!(wait.slot.as_deref(), Some("Claude: "));
            assert!(wait.reason.contains("fra 3 giorni") && wait.reason.ends_with(PLAN_SPENT_NOTE));
            fake.set_hold("claude", json!({ "untilMs": now + 60_000, "sinceMs": now + 1, "reason": "API giu", "window": "api-down" }));
            let outage = engine.task_plan_wait(&card(), None, false, false).expect("held");
            assert_eq!(outage.until_ms, None);
            assert_eq!(outage.reason, "Claude: API giu. Riparte appena l'API torna a rispondere.");
        });
    }

    #[test]
    fn the_client_margin_spares_urgent_cards_unless_a_client_chat_is_live() {
        with_engine(Fake::new(), |engine, fake| async move {
            let now = engine.clock();
            fake.set_window(75.0, now + 1_000);
            assert!(engine.task_plan_wait(&card(), None, true, false).is_some_and(|w| w.brake && w.reason.contains("al 75% (soglia 70%)")));
            let mut urgent = card();
            urgent["priority"] = json!(3);
            assert_eq!(engine.task_plan_wait(&urgent, None, true, false), None);
            // The chat answer is reused for five seconds.
            fake.set_client_chat(true);
            assert_eq!(engine.task_plan_wait(&urgent, None, true, false), None);
            fake.advance(HOLD_READ_TTL_MS);
            fake.set_window(75.0, now + 100_000);
            assert!(engine.task_plan_wait(&urgent, None, true, false).is_some_and(|w| w.reason.contains("chat cliente")));
        });
    }

    #[test]
    fn errors_no_retry_fixes_park_the_card_with_their_reason() {
        with_engine(Fake::new(), |engine, _| async move {
            let refused = PortError { message: "not a repo".into(), name: Some("WorktreeRefusalError".into()), code: None };
            assert!(engine.permanent_setup_block(&refused).is_some_and(|r| r.starts_with("not a repo. Disattiva")));
            let model = PortError { message: "gone".into(), code: Some("task_model_unavailable".into()), name: None };
            assert_eq!(engine.permanent_setup_block(&model).as_deref(), Some("gone"));
            assert_eq!(engine.permanent_setup_block(&PortError::new("git failed")), None);
            let pending = PortError { message: "catalog".into(), code: Some("task_provider_pending".into()), name: None };
            assert_eq!(engine.pending_provider_reason(&pending).as_deref(), Some("catalog"));
        });
    }
}
