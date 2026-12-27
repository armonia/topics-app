//! `services/heat-card-gate.ts`: how long a card waits for a hot computer. The
//! heat ladder has no end of its own: a computer that never cools would hold the
//! board for ever. Past half an hour a card goes anyway, one at a time: the next
//! one waits until that one stops running.

use std::collections::{HashMap, HashSet};
use std::rc::Rc;

use crate::engine::Engine;

pub const HEAT_CARD_WAIT_MS: i64 = 30 * 60_000;

#[derive(Default)]
pub struct HeatCardGate {
    since: HashMap<String, i64>,
    /// Told to start by a person: as many as they ask.
    asked: HashSet<String>,
    /// The one card that went because it had waited long enough.
    forced: Option<String>,
    /// The block the last pass published is the heat's.
    pub holds_queue: bool,
}

impl HeatCardGate {
    /// Starts the card's wait, if it has not started.
    pub fn note(&mut self, task_id: &str, now: i64) {
        self.since.entry(task_id.to_string()).or_insert(now);
    }

    /// For a card the heat holds now: whether it may go anyway. Asking takes
    /// nothing: a card another brake keeps here must not keep the others too.
    pub fn lets(&mut self, task_id: &str, now: i64, running: impl Fn(&str) -> bool) -> bool {
        if self.has(task_id) {
            return true;
        }
        self.note(task_id, now);
        let waited = self.since.get(task_id).is_some_and(|since| now - since >= HEAT_CARD_WAIT_MS);
        waited && !self.forced.as_deref().is_some_and(running)
    }

    /// The card did start: if it went on its wait, it holds the one seat.
    pub fn took(&mut self, task_id: &str) {
        if !self.asked.contains(task_id) && self.since.remove(task_id).is_some() {
            self.forced = Some(task_id.to_string());
        }
    }

    /// Whether the card was let through by a person or has taken the seat.
    pub fn has(&self, task_id: &str) -> bool {
        self.asked.contains(task_id) || self.forced.as_deref() == Some(task_id)
    }

    pub fn allow(&mut self, task_id: &str) {
        self.asked.insert(task_id.to_string());
    }

    pub fn revoke(&mut self, task_id: &str) {
        self.asked.remove(task_id);
    }

    /// The computer cooled: the next wait starts from zero.
    pub fn cooled(&mut self) {
        self.since.clear();
        self.forced = None;
    }
}

impl Engine {
    /// May this card, held by the heat, go anyway?
    pub(crate) fn heat_lets(self: &Rc<Self>, task_id: &str) -> bool {
        let running = |id: &str| {
            let status = || self.ports.get(id, None).ok().flatten().and_then(|f| f["task"]["status"].as_str().map(str::to_string));
            self.core.in_flight.borrow().contains_key(id) || status().as_deref() == Some("in_progress")
        };
        self.core.heat_gate.borrow_mut().lets(task_id, self.clock(), running)
    }

    /// A card let through the heat must not wait for it again at its first turn.
    pub(crate) fn release_heat_card(self: &Rc<Self>, task_id: &str, session_key: &str) {
        if self.core.heat_gate.borrow().has(task_id) {
            self.ports.release_place(session_key);
        }
    }

    /// Held because the computer is hot: this card alone passes, for one round.
    pub(crate) async fn start_despite_heat(self: &Rc<Self>, project_id: &str, task_id: &str) -> bool {
        self.core.heat_gate.borrow_mut().allow(task_id);
        self.tick(project_id).await;
        self.core.heat_gate.borrow_mut().revoke(task_id);
        let Some(task) = self.ports.get(task_id, Some(project_id)).ok().flatten().and_then(|f| f.get("task").cloned()) else { return false };
        if task["status"] != "in_progress" {
            return false;
        }
        // Its first turn would otherwise wait at the turn ceiling for the same heat.
        if let Some(topic) = task["assignedTopicId"].as_str() {
            self.ports.release_place(&format!("topic:{}", topic.chars().take(8).collect::<String>()));
        }
        true
    }
}

#[cfg(test)]
mod tests {
    use std::sync::{Arc, Mutex};

    use serde_json::{json, Value};

    use super::*;
    use crate::fake::{with_engine, Fake, FakeRules};

    const HOT: &str = "the computer is hot";

    /// A hot computer; the sessions whose place was given are in the list.
    fn hot() -> (Arc<Fake>, Arc<Mutex<Vec<Value>>>) {
        let (fake, released) = (Fake::new(), Arc::new(Mutex::new(Vec::new())));
        let list = released.clone();
        *fake.other::<FakeRules>().0.lock().unwrap() = Some(Arc::new(move |name: &str, args: Value| match name {
            "machineHot" => Some(json!(HOT)),
            "releasePlace" => {
                list.lock().unwrap().push(args[0].clone());
                None
            }
            _ => None,
        }));
        (fake, released)
    }

    async fn settle() {
        for _ in 0..50 {
            tokio::task::yield_now().await;
        }
    }

    #[test]
    fn a_hot_computer_holds_the_cards_and_a_person_starts_the_one_they_ask() {
        let (fake, _) = hot();
        with_engine(fake, |engine, fake| async move {
            fake.add_card("hot1", "p", json!({}));
            fake.add_card("hot2", "p", json!({}));
            engine.tick("p").await;
            settle().await;
            assert_eq!((&fake.card("hot1")["status"], &fake.card("hot2")["status"]), (&json!("todo"), &json!("todo")));
            assert!(engine.start_anyway("p", "hot2").await.ok);
            settle().await;
            assert_eq!((&fake.card("hot1")["status"], &fake.card("hot2")["status"]), (&json!("todo"), &json!("in_progress")));
        });
    }

    #[test]
    fn a_computer_that_stays_hot_lets_one_card_go_after_half_an_hour() {
        let (fake, released) = hot();
        with_engine(fake, |engine, fake| async move {
            fake.add_card("hot1", "p", json!({}));
            fake.add_card("hot2", "p", json!({}));
            engine.tick("p").await;
            settle().await;
            assert_eq!(fake.state().turns.len(), 0);
            fake.state().clock_offset_ms += HEAT_CARD_WAIT_MS;
            engine.tick("p").await;
            settle().await;
            let status = |id: &str| fake.card(id)["status"].clone();
            assert_eq!((status("hot1"), status("hot2")), (json!("in_progress"), json!("todo")));
            // Its first turn does not wait at the ceiling for the same heat.
            assert_eq!(released.lock().unwrap().len(), 1);
        });
    }

    #[test]
    fn asking_takes_no_seat_and_cooling_starts_the_wait_again() {
        let mut gate = HeatCardGate::default();
        let nobody = |_: &str| false;
        assert!(!gate.lets("a", 0, nobody));
        assert!(!gate.lets("b", 0, nobody));
        assert!(gate.lets("a", HEAT_CARD_WAIT_MS, nobody) && gate.lets("b", HEAT_CARD_WAIT_MS, nobody));
        gate.took("a");
        assert!(gate.has("a") && !gate.lets("b", HEAT_CARD_WAIT_MS, |id| id == "a"));
        assert!(gate.lets("b", HEAT_CARD_WAIT_MS, nobody));
        gate.cooled();
        assert!(!gate.has("a") && !gate.lets("a", HEAT_CARD_WAIT_MS, nobody));
    }
}
