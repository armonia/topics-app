//! The no-check exemption, kept in the attempts table so a restart finds it.

use std::sync::{Arc, Mutex};

use super::no_check::{board_has_no_local_checks, can_start_no_check_exemption, reservation_for_runtime, NoCheckLedger};
use super::{lock, num};
use crate::ports::{CapacityRules, PortError, ReservationSource, ReservedTask};

pub struct NoCheckReservations {
    /// Shared with the admission. Never held while asking the source.
    ledger: Arc<Mutex<NoCheckLedger>>,
    source: Arc<dyn ReservationSource>,
    rules: Arc<dyn CapacityRules>,
}

fn is_heavy(task: &ReservedTask) -> bool {
    task.dispatch_weight.as_deref() == Some("heavy")
}

impl NoCheckReservations {
    pub fn new(ledger: Arc<Mutex<NoCheckLedger>>, source: Arc<dyn ReservationSource>, rules: Arc<dyn CapacityRules>) -> Self {
        Self { ledger, source, rules }
    }

    fn no_local_checks(&self, project_id: &str) -> Result<bool, PortError> {
        let commands = self.source.check_commands(project_id)?;
        Ok(board_has_no_local_checks(&commands, &self.source.remote_template(), self.rules.as_ref()))
    }

    pub fn clear(&self, task_id: &str) {
        lock(&self.ledger).release(task_id);
        if !self.source.persists() {
            return;
        }
        if let Err(error) = self.source.set_reservation(task_id, None) {
            self.source.log(&format!("prenotazione senza check non azzerata per {task_id}"), &error); // allow-italian: the log line as Bun writes it
        }
    }

    /// Drops the seat of a running card that became heavy or whose board now
    /// checks here. A state that cannot be read keeps it.
    pub fn release_invalid(&self) {
        let ids = lock(&self.ledger).task_ids();
        for id in ids.iter().filter(|id| self.source.in_flight(id)) {
            let Ok(Some(task)) = self.source.task(id) else { continue };
            if is_heavy(&task) || self.no_local_checks(&task.project_id) == Ok(false) {
                self.clear(id);
            }
        }
    }

    /// Drops also the seats of cards no longer in progress, the ones only the
    /// table remembers included.
    pub fn release_inactive(&self) {
        self.release_invalid();
        let mut ids = lock(&self.ledger).task_ids();
        if self.source.persists() {
            for id in self.source.reserved_task_ids().unwrap_or_default() {
                if !ids.contains(&id) {
                    ids.push(id);
                }
            }
        }
        for id in ids.iter().filter(|id| !self.source.in_flight(id)) {
            match self.source.task(id) {
                Ok(task) if task.as_ref().is_none_or(|t| t.status != "in_progress") => self.clear(id),
                _ => {}
            }
        }
    }

    /// The GB this card may start on, or `None` when the exemption is not for it.
    pub fn reservation_for(&self, task: &ReservedTask) -> Option<f64> {
        if is_heavy(task) || lock(&self.ledger).has_any() || self.source.local_memory_seat_taken() || !self.source.persists() {
            return None;
        }
        if !self.no_local_checks(&task.project_id).unwrap_or(false) {
            return None;
        }
        let held_gb = self.source.held_memory().ok()?.and_then(|memory| memory.held_gb);
        let gb = reservation_for_runtime(self.source.is_cli_runtime());
        can_start_no_check_exemption(true, held_gb, gb).then_some(gb)
    }

    /// Takes back after a restart the seat the table remembers. False when there
    /// is none, or it no longer holds and was dropped.
    pub fn restore(&self, task: &ReservedTask) -> bool {
        if lock(&self.ledger).has(&task.id) {
            return true;
        }
        if !self.source.persists() {
            return false;
        }
        let persisted = self.source.reservation(&task.id).unwrap_or_else(|error| {
            self.source.log(&format!("prenotazione senza check non letta per {}", task.id), &error); // allow-italian: the log line as Bun writes it
            None
        });
        let Some(gb) = persisted else { return false };
        let clear = self.no_local_checks(&task.project_id).unwrap_or(false);
        if clear && !is_heavy(task) && gb.is_finite() && gb > 0.0 && lock(&self.ledger).reserve(&task.id, gb) {
            return true;
        }
        self.clear(&task.id);
        false
    }

    /// One line per attempt on the card's thread. A thread that cannot be read
    /// is an error, one that cannot be written only a log line.
    pub fn note_start(&self, task_id: &str, attempt_id: &str, reservation_gb: f64) -> Result<(), PortError> {
        let marker = format!("Partenza in esenzione senza check locali, tentativo {attempt_id}:"); // allow-italian: the comment shown on the card
        if self.source.comments(task_id)?.iter().any(|comment| comment.starts_with(&marker)) {
            return Ok(());
        }
        let estimate = if reservation_gb == reservation_for_runtime(false) { " (stima nativa)" } else { "" }; // allow-italian: the comment shown on the card
        let content = format!("{marker} prenotati {} GB{estimate}.", num::fixed(reservation_gb, 2)); // allow-italian: the comment shown on the card
        if let Err(error) = self.source.add_service_comment(task_id, &content) {
            self.source.log(&format!("riga di esenzione non scritta per {task_id}"), &error); // allow-italian: the log line as Bun writes it
        }
        Ok(())
    }
}

#[cfg(test)]
#[path = "reservations_tests.rs"]
mod tests;
