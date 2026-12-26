//! `server/lib/resume-gate.ts`: who may resend the cut turns, and the wakes
//! that wait for the primary lease.

use std::collections::HashSet;
use std::sync::{Mutex, MutexGuard};

use crate::ports::ResumeRole;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ResumeRefusal {
    Quiet,
    NotPrimary,
}

impl ResumeRefusal {
    fn reason(self) -> &'static str {
        match self {
            ResumeRefusal::Quiet => "quiet mode (TOPICS_QUIET=1)",
            ResumeRefusal::NotPrimary => "the primary lease is configured and this server does not hold it",
        }
    }
}

type Start = Box<dyn FnOnce() + Send>;

#[derive(Default)]
struct State {
    last: Option<ResumeRefusal>,
    waiting: Vec<(String, Start)>,
    told: HashSet<String>,
}

#[derive(Default)]
pub struct ResumeGate(Mutex<State>);

impl ResumeGate {
    fn state(&self) -> MutexGuard<'_, State> {
        self.0.lock().unwrap_or_else(std::sync::PoisonError::into_inner)
    }

    /// True when the sweep must stop before reading anything; said once per change.
    pub fn sweep_refused(&self, refusal: Option<ResumeRefusal>) -> bool {
        let mut state = self.state();
        if let Some(refusal) = refusal.filter(|r| Some(*r) != state.last) {
            eprintln!("[ripresa] cut turns are not resumed by this server: {}", refusal.reason());
        }
        state.last = refusal;
        refusal.is_some()
    }

    /// Starts now when allowed, never on a quiet copy, else once the lease is held.
    /// True when it started now.
    pub fn when_resume_allowed(&self, role: &dyn ResumeRole, what: &str, start: impl FnOnce() + Send + 'static) -> bool {
        match role.refusal() {
            None => {
                start();
                true
            }
            Some(ResumeRefusal::Quiet) => {
                role.quiet_skip(what);
                false
            }
            Some(ResumeRefusal::NotPrimary) => {
                let mut state = self.state();
                if state.told.insert(what.to_string()) {
                    eprintln!("[ripresa] {what}: waiting for this server to hold the primary lease");
                }
                state.waiting.push((what.to_string(), Box::new(start)));
                false
            }
        }
    }

    /// The lease is held: the waiting wakes start, the cut turns are swept early.
    pub fn primary_acquired(&self, role: &dyn ResumeRole) {
        if role.refusal().is_some() {
            return;
        }
        let waiting = std::mem::take(&mut self.state().waiting);
        for (what, start) in waiting {
            if std::panic::catch_unwind(std::panic::AssertUnwindSafe(start)).is_err() {
                eprintln!("[ripresa] {what} failed to start");
            }
        }
        super::resume_sweep_clock::nudge_resume_soon();
    }
}
