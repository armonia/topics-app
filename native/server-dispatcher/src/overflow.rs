//! `task-dispatcher-overflow.ts`: moving a held card to another machine.

use std::rc::Rc;

use crate::engine::Engine;
use std::collections::HashSet;

use serde_json::Value;
use crate::api::Task;

#[derive(Default)]
pub struct OverflowState {}

/// The overflow moves of one board round.
#[derive(Debug, Clone, Default)]
pub struct OverflowRound {
    pub no: u64,
    pub moved: u32,
    pub by_machine: indexmap::IndexMap<String, u32>,
}

#[allow(unused_variables)]
impl Engine {
    pub fn reassign_from_forbidden(self: &Rc<Self>, task: &Task, dispatch_model: Option<&str>) -> bool {
        todo!()
    }

    pub fn pinned_machine_drained(self: &Rc<Self>, task: &Task) -> bool {
        todo!()
    }

    pub fn pinned_machine_full(self: &Rc<Self>, task: &Task) -> bool {
        todo!()
    }

    pub fn is_remote_task(self: &Rc<Self>, task: &Task) -> bool {
        todo!()
    }

    pub fn begin_overflow_round(self: &Rc<Self>, project_id: &str) -> u64 {
        todo!()
    }

    pub fn overflow_origin_unresolved(self: &Rc<Self>, project_id: &str) -> bool {
        todo!()
    }

    pub fn any_overflow_seat_elsewhere(self: &Rc<Self>, local_id: Option<&str>, skip_machine_ids: Option<&[String]>) -> bool {
        todo!()
    }

    pub fn machine_load(self: &Rc<Self>, machine_id: &str) -> f64 {
        todo!()
    }

    /// `effectiveSlots(machine, load)` of `dispatch-overflow.ts`.
    pub fn effective_slots(self: &Rc<Self>, machine: &Value, load: f64) -> Value {
        todo!()
    }

    pub fn mark_memory_held(self: &Rc<Self>, task: &Task, round: u64) {
        todo!()
    }

    pub fn forget_overflow_clock(self: &Rc<Self>, task_id: &str) {
        todo!()
    }

    pub fn prune_overflow_clocks_outside(self: &Rc<Self>, ticking: &HashSet<String>) {
        todo!()
    }

    pub fn prune_overflow_clocks(self: &Rc<Self>, project_id: &str, round: u64) {
        todo!()
    }

    pub fn seat_for_card(self: &Rc<Self>, task: &Task, settings: &Value, skip: &[String]) -> bool {
        todo!()
    }

    pub fn machine_fits_elsewhere(self: &Rc<Self>, task: &Task, skip: &[String]) -> bool {
        todo!()
    }

    pub fn steal_queued(self: &Rc<Self>, task: &Task, settings: &Value, round: &mut OverflowRound) -> bool {
        todo!()
    }

    pub fn overflow_card_to_free_seat(self: &Rc<Self>, task: &Task, settings: &Value, round: &mut OverflowRound, live_branch: Option<&str>) -> bool {
        todo!()
    }

    pub fn mac_bridge_for(self: &Rc<Self>, task: &Task) -> Option<Value> {
        todo!()
    }

    /// `(root, home)`.
    pub fn repo_of(self: &Rc<Self>, task: &Task) -> (Option<String>, String) {
        todo!()
    }

    pub fn local_missing(self: &Rc<Self>, task: &Task) -> Vec<String> {
        todo!()
    }

    pub fn capability_wait(self: &Rc<Self>, task: &Task, missing: &[String]) -> String {
        todo!()
    }
}
