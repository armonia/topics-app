//! `task-dispatcher-admission.ts`: what lets one more agent start.

use std::rc::Rc;

use crate::engine::Engine;
use serde_json::Value;
use crate::api::Task;

#[derive(Default)]
pub struct AdmissionState {}

#[allow(unused_variables)]
impl Engine {
    pub fn admission_init(self: &Rc<Self>) {}

    pub fn current_cap(self: &Rc<Self>) -> f64 {
        todo!()
    }

    pub fn in_resources_mode(self: &Rc<Self>) -> bool {
        todo!()
    }

    pub fn ramp_held(self: &Rc<Self>) -> bool {
        todo!()
    }

    pub fn note_derogation_used(self: &Rc<Self>, task_id: &str) {
        todo!()
    }

    pub fn card_weight_sample(self: &Rc<Self>, tree_gb: Option<f64>, cards: Vec<(String, String)>) {
        todo!()
    }

    pub fn card_weight_finish(self: &Rc<Self>, task_id: &str) {
        todo!()
    }

    pub fn card_price_for(self: &Rc<Self>, project_id: Option<&str>, dispatch_weight: Option<&str>) -> f64 {
        todo!()
    }

    pub fn local_turns(self: &Rc<Self>) -> usize {
        todo!()
    }

    pub fn floor_verdict(self: &Rc<Self>, cleanup_reservations: bool, project_id: Option<&str>, price_gb: Option<f64>, floor_gb: Option<f64>, native_child: bool, children_here: bool) -> Value {
        todo!()
    }

    pub fn admission_verdict_now(self: &Rc<Self>) -> Value {
        todo!()
    }

    /// `(needed, allowed)`.
    pub fn no_check_budget_decision(self: &Rc<Self>, reservation_gb: f64) -> (bool, bool) {
        todo!()
    }

    pub fn admission_preview(self: &Rc<Self>, project_id: Option<&str>) -> Option<Value> {
        todo!()
    }

    pub fn child_admission_preview(self: &Rc<Self>) -> Option<Value> {
        todo!()
    }

    pub fn light_memory_pass(self: &Rc<Self>, task: &Task) -> bool {
        todo!()
    }

    pub fn pressure_block(self: &Rc<Self>) -> Option<String> {
        todo!()
    }

    pub fn spend_caps(self: &Rc<Self>) -> Value {
        todo!()
    }

    pub fn spend_day_block(self: &Rc<Self>) -> Option<String> {
        todo!()
    }

    pub fn spend_day_stop(self: &Rc<Self>) -> Option<Value> {
        todo!()
    }

    pub fn spend_task_block(self: &Rc<Self>, spent_cents: Option<f64>) -> Option<String> {
        todo!()
    }

    pub fn note_spend_hold(self: &Rc<Self>, task: &Task, cap_cents: f64) {
        todo!()
    }

    pub fn note_pause_hold(self: &Rc<Self>, task: &Task) {
        todo!()
    }

    pub fn local_memory_seat_taken(self: &Rc<Self>) -> bool {
        todo!()
    }

    pub fn clear_no_check_reservation(self: &Rc<Self>, task_id: &str) {
        todo!()
    }

    pub fn release_inactive_no_check_reservations(self: &Rc<Self>) {
        todo!()
    }

    pub fn no_check_reservation_for(self: &Rc<Self>, task: &Task) -> Option<f64> {
        todo!()
    }

    pub fn restore_no_check_reservation(self: &Rc<Self>, task: &Task) -> bool {
        todo!()
    }

    pub fn note_no_check_exemption_start(self: &Rc<Self>, task_id: &str, attempt_id: &str, reservation_gb: f64) {
        todo!()
    }

    /// `noCheckExemptions.get(taskId)` of the ledger.
    pub fn no_check_exemption(self: &Rc<Self>, task_id: &str) -> Option<f64> {
        todo!()
    }

    pub fn release_orphan_memory_seat(self: &Rc<Self>) {
        todo!()
    }
}
