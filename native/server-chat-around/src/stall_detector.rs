//! The passive stall watcher: expiry of the silence timer asks the judge first
//! (`server/lib/stall-detector.ts`). The timer itself is `turn-deadline.ts`,
//! owned by the chat slice and reached through [`TurnDeadlines`].

use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex, Weak};

use crate::ports::{DeadlineWatch, StallWatch, TurnDeadline, TurnDeadlines};
use crate::stall_judge::StallVerdict;

pub struct StallDetector {
    inner: Arc<Watcher>,
}

struct Watcher {
    idle_ms: u64,
    watch: Arc<dyn StallWatch>,
    deadlines: Arc<dyn TurnDeadlines>,
    current: Mutex<Option<Box<dyn TurnDeadline>>>,
    stopped: AtomicBool,
    me: Weak<Watcher>,
}

impl Watcher {
    fn start(&self) {
        if self.stopped.load(Ordering::SeqCst) {
            return;
        }
        let Some(me) = self.me.upgrade() else { return };
        let deadline = self.deadlines.arm(self.idle_ms, me);
        *self.current.lock().unwrap_or_else(|p| p.into_inner()) = Some(deadline);
    }

    fn held(&self) -> bool {
        let w = &self.watch;
        w.is_waiting_for_human()
            || w.is_waiting_for_checks()
            || w.is_frozen()
            || w.is_waiting_for_background()
            || w.is_waiting_for_subagent()
            || w.is_tool_running()
    }

    /// Who is holding, for the log.
    fn holder(&self) -> &'static str {
        let w = &self.watch;
        if w.is_waiting_for_human() {
            "human"
        } else if w.is_frozen() {
            "freeze"
        } else if w.is_waiting_for_background() {
            "background"
        } else if w.is_waiting_for_subagent() {
            "subagent"
        } else if w.is_tool_running() {
            "tool"
        } else {
            "checks"
        }
    }
}

impl DeadlineWatch for Watcher {
    fn is_waiting_for_human(&self) -> bool {
        self.held()
    }

    fn on_rearm(&self) {
        self.watch.on_rearm(self.holder());
    }

    /// Spawns on the current tokio runtime.
    fn on_expired(&self) {
        let Some(me) = self.me.upgrade() else { return };
        tokio::spawn(async move {
            if me.stopped.load(Ordering::SeqCst) {
                return;
            }
            let verdict = match me.watch.get_tail() {
                None => StallVerdict::Alive,
                Some(tail) => me.watch.judge(tail).await,
            };
            if me.stopped.load(Ordering::SeqCst) {
                return;
            }
            if verdict == StallVerdict::Stuck {
                me.stopped.store(true, Ordering::SeqCst);
                me.watch.on_stuck();
                return;
            }
            me.watch.on_rearm("alive");
            me.start();
        });
    }
}

pub fn arm_stall_detector(idle_ms: u64, watch: Arc<dyn StallWatch>, deadlines: Arc<dyn TurnDeadlines>) -> StallDetector {
    let inner = Arc::new_cyclic(|me| Watcher { idle_ms, watch, deadlines, current: Mutex::new(None), stopped: AtomicBool::new(false), me: me.clone() });
    inner.start();
    StallDetector { inner }
}

impl StallDetector {
    pub fn clear(&self) {
        self.inner.stopped.store(true, Ordering::SeqCst);
        if let Some(deadline) = self.inner.current.lock().unwrap_or_else(|p| p.into_inner()).as_ref() {
            deadline.clear();
        }
    }

    /// Forward every sign of life here.
    pub fn note_activity(&self) {
        if let Some(deadline) = self.inner.current.lock().unwrap_or_else(|p| p.into_inner()).as_ref() {
            deadline.note_activity();
        }
    }
}
