//! `task-dispatcher-fallback.ts`: a card whose engine has a spent plan moves to
//! the first engine with quota; it goes back when the original one returns and
//! it has not started. Only a long wait moves it (Claude's early stop moves it
//! whatever its length), a free model is never a target, and a low weekly quota
//! is kept for client and urgent cards.

use std::cell::RefCell;
use std::rc::Rc;

use indexmap::IndexMap;
use serde_json::{json, Value};

use crate::api::Task;
use crate::engine::Engine;
use crate::launch::put;
use crate::support::utf16_prefix;
use crate::types::{text, PlanWait, TaskExt};

pub const FALLBACK_MIN_WAIT_MS: i64 = 6 * 3_600_000;
pub const RESERVE_REMAINING_PCT: i64 = 30;
/// Urgent on the board's 0-4 scale.
pub const RESERVE_PRIORITY: f64 = 4.0;
/// `FALLBACK_ENGINES`: the built-in order.
const FALLBACK_ENGINES: [&str; 3] = ["claude", "codex", "jcode"];
/// `BOARD_HOLD_KEY` of `lib/provider-hold.ts`.
const BOARD_HOLD_KEY: &str = "claude-board";

#[derive(Default)]
pub struct FallbackState {
    /// Card id to the model it had before the move; read from the store on first use.
    moved: RefCell<Option<IndexMap<String, Value>>>,
}

fn label_of(engine: &str) -> Option<&'static str> {
    match engine {
        "claude" => Some("Claude"),
        "codex" => Some("Codex"),
        _ => None,
    }
}

fn set(task: &mut Task, key: &str, value: Value) {
    if let Some(map) = task.as_object_mut() {
        map.insert(key.into(), value);
    }
}

impl Engine {
    /// Merges the store's rows over memory: the rows are the truth.
    fn load_moves(self: &Rc<Self>) {
        // A store that cannot be read loses the way back, never the card.
        let rows = self.ports.fallback_moves_list().unwrap_or_default();
        self.fallback.moved.borrow_mut().get_or_insert_with(IndexMap::new).extend(rows);
    }

    fn moved_entry(self: &Rc<Self>, task_id: &str) -> Option<Value> {
        if self.fallback.moved.borrow().is_none() {
            self.load_moves();
        }
        self.fallback.moved.borrow().as_ref().and_then(|m| m.get(task_id).cloned())
    }

    fn forget_move(self: &Rc<Self>, task_id: &str) {
        if let Some(moved) = self.fallback.moved.borrow_mut().as_mut() {
            moved.shift_remove(task_id);
        }
        // A stale row is dropped on the next pass.
        let _ = self.ports.fallback_move_delete(task_id);
    }

    /// The board's order restricted to known engines, else the built-in one.
    fn fallback_order_for(self: &Rc<Self>, task: &Task) -> Vec<String> {
        let own: Vec<String> = self.ports.fallback_order(task).unwrap_or_default().into_iter().filter(|e| FALLBACK_ENGINES.contains(&e.as_str())).collect();
        if own.is_empty() {
            FALLBACK_ENGINES.iter().map(|e| e.to_string()).collect()
        } else {
            own
        }
    }

    fn engine_held_until(self: &Rc<Self>, engine: &str) -> Option<i64> {
        let now = self.clock();
        let until = |hold: Value| hold.get("untilMs").and_then(Value::as_f64).map(|u| u as i64);
        match engine {
            "codex" => self.ports.provider_hold(now, Some("codex")).and_then(until),
            "claude" => match self.ports.provider_hold(now, None).or_else(|| self.ports.provider_hold(now, Some(BOARD_HOLD_KEY))) {
                Some(hold) => until(hold),
                None => self.ports.claude_early_stop(now, None).and_then(|w| w.get("resetsAtMs").and_then(Value::as_f64)).map(|u| u as i64),
            },
            _ => None,
        }
    }

    fn weekly_window(self: &Rc<Self>) -> Option<Value> {
        self.ports.plan_usage(self.clock()).and_then(|u| u.get("sevenDay").cloned()).filter(|w| !w.is_null())
    }

    /// The model a card moves to on each engine, and how the thread names it.
    fn engine_model(self: &Rc<Self>, engine: &str) -> (String, &'static str) {
        match engine {
            "claude" => (self.ports.newest_claude_sonnet(), "Claude Sonnet"),
            "codex" => ("codex".into(), "Codex"),
            _ => ("jcode".into(), "jcode"),
        }
    }

    fn engine_routable(self: &Rc<Self>, engine: &str) -> bool {
        if engine != "jcode" {
            return true;
        }
        // A jcode that answers 402, or whose model is free, is never automatic.
        if self.ports.is_provider_held("jcode", self.clock()) || self.ports.engine_model_is_free("jcode") != Some(false) {
            return false;
        }
        matches!(self.ports.resolve_task_provider(Some("jcode"), Some(false)), Some(Ok(_)))
    }

    fn fallback_note(self: &Rc<Self>, task_id: &str, content: &str, slot: Option<&str>) {
        let mut args = json!({ "taskId": task_id, "author": "system", "content": content, "kind": "service" });
        put(&mut args, "replaces", slot);
        put(&mut args, "once", slot.map(|_| true));
        // The card may have moved.
        let _ = self.ports.add_comment(args);
    }

    /// The previous session's work: the brief the new session reads.
    fn previous_work(self: &Rc<Self>, task_id: &str) -> String {
        if !self.ports.has_attempts() {
            return String::new();
        }
        let Some(last) = self.ports.attempt_list(task_id).ok().and_then(|mut rows| rows.pop()) else { return String::new() };
        let bits: Vec<String> = [
            text(&last, "branch").map(|b| format!("ramo `{b}`")), // allow-italian: card thread text
            text(&last, "commit").map(|c| format!("ultimo commit `{}`", utf16_prefix(c, 10))), // allow-italian: card thread text
            text(&last, "summary").map(|s| format!("ultimo messaggio: {}", utf16_prefix(s, 280))), // allow-italian: card thread text
        ]
        .into_iter()
        .flatten()
        .collect();
        if bits.is_empty() {
            String::new()
        } else {
            format!(" La sessione precedente aveva fatto: {}.", bits.join("; ")) // allow-italian: card thread text
        }
    }

    /// The card's engine has a wall. `moved`: the model was switched;
    /// `reserved`: it stays and the thread says when; `None`: nothing applies.
    /// The TS also writes the new model on the caller's card: use `on_wall_mut`
    /// when the card is read again afterwards.
    pub fn on_wall(self: &Rc<Self>, task: &Task, wait: &PlanWait) -> Option<&'static str> {
        self.on_wall_mut(&mut task.clone(), wait)
    }

    pub fn on_wall_mut(self: &Rc<Self>, task: &mut Task, wait: &PlanWait) -> Option<&'static str> {
        let until_ms = wait.until_ms?;
        if !wait.brake && until_ms - self.clock() <= FALLBACK_MIN_WAIT_MS {
            return None;
        }
        if self.ports.is_free_model_id(task.model().unwrap_or("")) {
            return None;
        }
        let task_id = task.id().to_string();
        let label = label_of(&wait.provider).map_or_else(|| wait.provider.clone(), str::to_string);
        let until = self.ports.hold_until_label(until_ms, self.clock());
        let mut reserved_wake = None;
        for engine in self.fallback_order_for(task) {
            if engine == wait.provider || !self.engine_routable(&engine) || self.engine_held_until(&engine).is_some() {
                continue;
            }
            // Only Claude publishes a weekly quota.
            let week = if engine == "claude" { self.weekly_window() } else { None };
            let remaining = week.as_ref().and_then(|w| w.get("utilization").and_then(Value::as_f64)).map(|u| (100.0 - u).max(0.0));
            let client = self.ports.is_client_card(task).unwrap_or(false);
            if remaining.is_some_and(|r| r < RESERVE_REMAINING_PCT as f64) && !client && task.priority() < RESERVE_PRIORITY {
                reserved_wake = Some(week.and_then(|w| w.get("resetsAtMs").and_then(Value::as_f64)).map_or(until_ms, |u| u as i64));
                continue;
            }
            let (model, target) = self.engine_model(&engine);
            let original = task.model().map(str::to_string);
            let effort = task.get("modelEffort").cloned().unwrap_or(Value::Null);
            let session = task.assigned_topic_id().is_some();
            let switched = (|| {
                if session {
                    let reason = format!("{label} esaurito fino al {until}: nuova sessione su {target}"); // allow-italian: card thread text
                    self.release_and_emit(json!({ "taskId": task_id, "requeue": true, "rollbackAttempt": true, "reason": reason }), true)?;
                }
                // `set_model` keeps the card's own effort; a model patch would clear it.
                self.ports.set_model(json!({ "taskId": task_id, "model": model, "effort": effort }))
            })();
            match switched {
                Ok(updated) => self.emit(&updated),
                Err(err) => {
                    self.log_error(&format!("fallback of task {task_id} to {engine} failed"), &err);
                    return None;
                }
            }
            set(task, "model", model.clone().into());
            set(task, "assignedTopicId", Value::Null);
            if self.moved_entry(&task_id).is_none() {
                let entry = json!({ "from": original, "engine": wait.provider, "to": model, "effort": effort });
                if let Some(moved) = self.fallback.moved.borrow_mut().as_mut() {
                    moved.insert(task_id.clone(), entry.clone());
                }
                // Memory still holds it when the store refuses.
                let _ = self.ports.fallback_move_set(&task_id, entry);
            }
            let fresh = if session { format!(" Nuova sessione.{}", self.previous_work(&task_id)) } else { String::new() }; // allow-italian: card thread text
            self.fallback_note(&task_id, &format!("{label} esaurito fino al {until}: passo a {target}.{fresh}"), None); // allow-italian: card thread text
            return Some("moved");
        }
        let wake = reserved_wake?;
        let at = self.ports.hold_until_label(wake, self.clock());
        let note = format!("{label} esaurito fino al {until}. Il motore di ripiego ha meno del {RESERVE_REMAINING_PCT}% di quota settimanale: resta ai clienti e alle card urgenti. Questa card riparte dopo il {at}."); // allow-italian: card thread text
        self.fallback_note(&task_id, &note, Some("Fallback:"));
        Some("reserved")
    }

    /// Moved cards whose engine is back and that have not started: back to their model.
    pub fn give_back(self: &Rc<Self>, todos: &[Task]) {
        self.give_back_mut(&mut todos.to_vec());
    }

    /// `give_back`, writing the restored model on the caller's cards as the TS does.
    pub fn give_back_mut(self: &Rc<Self>, todos: &mut [Task]) {
        // Re-read: a release that follows a successor model rewrites both ends.
        self.load_moves();
        for task in todos {
            let task_id = task.id().to_string();
            let Some(entry) = self.moved_entry(&task_id) else { continue };
            if task.model() != entry.get("to").and_then(Value::as_str) {
                self.forget_move(&task_id);
                continue;
            }
            let engine = entry.get("engine").and_then(Value::as_str).unwrap_or("").to_string();
            if self.engine_held_until(&engine).is_some() {
                continue;
            }
            // The check a launch runs, against the ORIGINAL model: a lifted hold is not quota.
            let from = entry.get("from").cloned().unwrap_or(Value::Null);
            let mut probe = task.clone();
            set(&mut probe, "model", from.clone());
            set(&mut probe, "assignedTopicId", Value::Null);
            if self.task_plan_wait(&probe, from.as_str(), true, true).is_some() {
                continue;
            }
            let effort = entry.get("effort").cloned().unwrap_or(Value::Null);
            // A refusal is retried at the next tick.
            let Ok(card) = self.ports.set_model(json!({ "taskId": task_id, "model": from, "effort": effort })) else { continue };
            self.emit(&card);
            set(task, "model", from);
            self.forget_move(&task_id);
            let name = label_of(&engine).unwrap_or("undefined");
            self.fallback_note(&task_id, &format!("{name} è di nuovo disponibile: la card torna al suo modello."), None); // allow-italian: card thread text
        }
    }
}

#[cfg(test)]
mod tests {
    use serde_json::json;

    use super::*;
    use crate::fake::{with_engine, Fake};

    fn wall(until_ms: i64, brake: bool) -> PlanWait {
        PlanWait { until_ms: Some(until_ms), reason: String::new(), asks_a_person: false, slot: None, provider: "claude".into(), brake }
    }

    #[test]
    fn a_short_wall_and_a_free_model_never_move_a_card() {
        with_engine(Fake::new(), |engine, fake| async move {
            let now = engine.clock();
            fake.add_card("c1", "p", json!({}));
            assert_eq!(engine.on_wall(&fake.card("c1"), &wall(now + FALLBACK_MIN_WAIT_MS - 1_000, false)), None);
            fake.add_card("c2", "p", json!({ "model": "free:x" }));
            assert_eq!(engine.on_wall(&fake.card("c2"), &wall(now + 10 * FALLBACK_MIN_WAIT_MS, false)), None);
            assert!(fake.state().comments.is_empty());
        });
    }

    /// Crosses the queue part.
    #[test]
    fn a_long_wall_moves_the_card_and_it_goes_back_when_the_wall_is_gone() {
        with_engine(Fake::new(), |engine, fake| async move {
            let now = engine.clock();
            fake.add_card("c1", "p", json!({ "model": "claude:opus" }));
            let mut card = fake.card("c1");
            assert_eq!(engine.on_wall_mut(&mut card, &wall(now + 10 * FALLBACK_MIN_WAIT_MS, false)), Some("moved"));
            assert_eq!(fake.card("c1")["model"], "codex");
            let mut todos = [card];
            engine.give_back_mut(&mut todos);
            assert_eq!(todos[0]["model"], "claude:opus");
        });
    }
}
