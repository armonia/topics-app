//! `server/lib/person-key-approval.ts`: the person approves a key, or a passkey
//! of the phone, before it is installed. An approval is used once and expires.

use std::collections::HashMap;
use std::sync::{Mutex, MutexGuard};

const APPROVAL_TTL_MS: i64 = 10 * 60_000;
const ANNOUNCE_EVERY_MS: i64 = 15_000;

#[derive(Default)]
struct State {
    approved: HashMap<String, i64>,
    last_announced: i64,
}

type Listener = Box<dyn Fn(&str, Option<&str>) + Send + Sync>;

#[derive(Default)]
pub struct PersonKeyApprovals {
    state: Mutex<State>,
    listener: Mutex<Option<Listener>>,
}

impl PersonKeyApprovals {
    fn state(&self) -> MutexGuard<'_, State> {
        self.state.lock().unwrap_or_else(std::sync::PoisonError::into_inner)
    }

    pub fn approve(&self, fingerprint: &str, now: i64) {
        self.state().approved.insert(fingerprint.to_string(), now + APPROVAL_TTL_MS);
    }

    /// True once for an approved fingerprint; spends it.
    pub fn consume(&self, fingerprint: &str, now: i64) -> bool {
        self.state().approved.remove(fingerprint).is_some_and(|until| now <= until)
    }

    /// A burst of requests is one notice.
    pub fn may_announce(&self, now: i64) -> bool {
        let mut state = self.state();
        if now - state.last_announced < ANNOUNCE_EVERY_MS {
            return false;
        }
        state.last_announced = now;
        true
    }

    pub fn on_enroll_request(&self, listener: Option<Listener>) {
        *self.listener.lock().unwrap_or_else(std::sync::PoisonError::into_inner) = listener;
    }

    /// `kind` is `Some("passkey")` for a passkey of the phone.
    pub fn announce(&self, fingerprint: &str, kind: Option<&str>) {
        let listener = self.listener.lock().unwrap_or_else(std::sync::PoisonError::into_inner);
        if let Some(listener) = listener.as_ref() {
            // A dead socket never blocks a check.
            let _ = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| listener(fingerprint, kind)));
        }
    }
}
