//! `lib/turn-deadline.ts`: a turn's cap counts silence, not duration, and stops
//! while a person is asked something.

use std::sync::{Arc, Mutex};
use std::time::Duration;

use tokio::time::Instant;

use super::Plugs;

/// `PROVIDER_TURN_TIMEOUT_MS`.
pub(crate) const TURN_TIMEOUT: Duration = Duration::from_secs(30 * 60);
const REARM: Duration = Duration::from_secs(60);

#[derive(Clone)]
pub(crate) struct Activity(Arc<Mutex<Instant>>);

impl Activity {
    pub fn now() -> Self {
        Self(Arc::new(Mutex::new(Instant::now())))
    }

    pub fn note(&self) {
        *self.0.lock().unwrap_or_else(|p| p.into_inner()) = Instant::now();
    }

    fn silence(&self) -> Duration {
        self.0.lock().unwrap_or_else(|p| p.into_inner()).elapsed()
    }
}

/// Resolves once `session_key` has been silent for `cap` with no one asked.
pub(crate) async fn silent(plugs: Arc<Plugs>, session_key: String, activity: Activity, cap: Duration) {
    let mut wait = cap;
    loop {
        tokio::time::sleep(wait).await;
        if plugs.is_human_hold(&session_key) {
            activity.note();
            wait = REARM;
            continue;
        }
        let silence = activity.silence();
        if silence >= cap {
            return;
        }
        wait = cap - silence;
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test(start_paused = true)]
    async fn a_busy_turn_and_an_asked_one_outlive_the_cap() {
        let plugs = Arc::new(Plugs::default());
        let asked = Arc::new(std::sync::atomic::AtomicBool::new(true));
        let seen = asked.clone();
        plugs.set_human_hold(Arc::new(move |_| seen.load(std::sync::atomic::Ordering::SeqCst)));
        let activity = Activity::now();
        let done = tokio::spawn(silent(plugs, "s".into(), activity.clone(), Duration::from_secs(10)));
        tokio::time::sleep(Duration::from_secs(100)).await;
        assert!(!done.is_finished());
        asked.store(false, std::sync::atomic::Ordering::SeqCst);
        for _ in 0..30 {
            tokio::time::sleep(Duration::from_secs(5)).await;
            activity.note();
        }
        assert!(!done.is_finished());
        tokio::time::sleep(Duration::from_secs(80)).await;
        assert!(done.is_finished());
    }
}
