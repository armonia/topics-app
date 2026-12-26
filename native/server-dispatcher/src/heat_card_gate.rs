//! HOW LONG A CARD WAITS FOR A HOT COMPUTER (`server/services/heat-card-gate.ts`).
//! The heat ladder has no end of its own: past half an hour a card goes anyway,
//! one at a time, the next one waiting until that one stops running.

use std::collections::{HashMap, HashSet};
use std::rc::Rc;


use crate::engine::Engine;

pub const HEAT_CARD_WAIT_MS: i64 = 30 * 60_000;

#[derive(Debug, Default)]
pub struct HeatCardGate {
    since: HashMap<String, i64>,
    /// Told to start by a person: as many as they ask.
    asked: HashSet<String>,
    /// The one card that went because it had waited long enough.
    forced: Option<String>,
}

impl HeatCardGate {
    /// Starts the card's wait, if it has not started.
    pub fn note(&mut self, task_id: &str, now: i64) {
        self.since.entry(task_id.to_string()).or_insert(now);
    }

    pub fn forced(&self) -> Option<&str> {
        self.forced.as_deref()
    }

    /// For a card the heat holds now: whether it may go anyway. Asking takes
    /// nothing: a card another brake keeps here must not keep the others too.
    pub fn lets(&mut self, task_id: &str, now: i64, forced_running: bool) -> bool {
        if self.has(task_id) {
            return true;
        }
        let since = *self.since.entry(task_id.to_string()).or_insert(now);
        now - since >= HEAT_CARD_WAIT_MS && (self.forced.is_none() || !forced_running)
    }

    /// The card did start: if it went on its wait, it holds the one seat.
    pub fn took(&mut self, task_id: &str) {
        if !self.asked.contains(task_id) && self.since.remove(task_id).is_some() {
            self.forced = Some(task_id.to_string());
        }
    }

    /// Let through by a person, or holding the seat.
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
    /// Whether this block is the heat's.
    pub(crate) fn heat_held(self: &Rc<Self>, block: Option<&str>) -> bool {
        block.is_some() && self.ports.machine_hot().as_deref() == block
    }

    pub(crate) fn heat_lets(self: &Rc<Self>, task_id: &str) -> bool {
        let forced = self.core.shared.borrow().heat_gate.forced().map(str::to_string);
        let running = forced.is_some_and(|id| {
            self.core.in_flight.borrow().contains_key(&id)
                || self.ports.get(&id, None).ok().flatten().is_some_and(|f| f["task"]["status"] == "in_progress")
        });
        let now = self.clock();
        self.core.shared.borrow_mut().heat_gate.lets(task_id, now, running)
    }

    /// A card that passed the heat starts its turn without waiting at the ceiling.
    pub(crate) fn release_heat_place(self: &Rc<Self>, task_id: &str, session_key: &str) {
        let let_through = self.core.shared.borrow().heat_gate.has(task_id);
        if let_through {
            self.ports.release_turn_place(session_key);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_card_waits_half_an_hour_then_goes_one_at_a_time() {
        let mut gate = HeatCardGate::default();
        assert!(!gate.lets("a", 0, false));
        gate.note("b", 0);
        assert!(gate.lets("a", HEAT_CARD_WAIT_MS, false));
        gate.took("a");
        assert!(gate.has("a"));
        assert!(!gate.lets("b", HEAT_CARD_WAIT_MS, true), "the seat is taken while the forced card runs");
        assert!(gate.lets("b", HEAT_CARD_WAIT_MS, false));
        gate.cooled();
        assert!(!gate.lets("a", HEAT_CARD_WAIT_MS, false), "the wait starts from zero");
    }

    #[test]
    fn a_person_lets_a_card_through_without_taking_the_seat() {
        let mut gate = HeatCardGate::default();
        gate.allow("a");
        assert!(gate.lets("a", 0, false));
        gate.took("a");
        assert_eq!(gate.forced(), None);
        gate.revoke("a");
        assert!(!gate.has("a"));
    }
}
