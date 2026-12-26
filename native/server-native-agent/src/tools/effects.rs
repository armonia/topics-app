//! `turn-effects.ts`: the server-wide state a detached turn changes from its own
//! process, applied here from its journal. After a restart the whole journal is
//! read again, so an old event must never overwrite a newer one.

use std::collections::HashMap;
use std::sync::{Arc, Mutex, PoisonError};

use serde::Serialize;
use serde_json::Value;

use super::ToolDeps;
use crate::ports::NativeCommand;

/// A control line the server sends to the host on stdin.
#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(tag = "t", rename_all = "lowercase")]
pub enum HostControl {
    Abort { cause: String },
    Freeze { pid: u32 },
    Thaw {
        pid: u32,
        #[serde(rename = "frozenMs")]
        frozen_ms: u64,
    },
    /// A message the person wrote meanwhile (`lib/turn-steer.ts`), as its JSON.
    Steer { item: Value },
}

type Forget = Box<dyn FnOnce() + Send>;

pub struct TurnEffects {
    deps: ToolDeps,
    session_key: String,
    control: Arc<dyn Fn(HostControl) + Send + Sync>,
    commands: Mutex<HashMap<u32, Forget>>,
}

/// `applyTurnEffects`.
pub fn apply_turn_effects(deps: &ToolDeps, session_key: &str, control: impl Fn(HostControl) + Send + Sync + 'static) -> TurnEffects {
    TurnEffects { deps: deps.clone(), session_key: session_key.into(), control: Arc::new(control), commands: Mutex::new(HashMap::new()) }
}

impl TurnEffects {
    /// One journal line. Events without the fields they need are ignored.
    pub fn apply(&self, event: &Value) {
        let at = event.get("at").and_then(Value::as_i64);
        let pid = event.get("pid").and_then(Value::as_u64).and_then(|p| u32::try_from(p).ok());
        let memo = &self.deps.memo;
        match (event.get("e").and_then(Value::as_str).unwrap_or_default(), at, pid) {
            ("hold", Some(at), _) => {
                let now = topics_server_core::js::now_ms();
                let active = memo.provider_hold(now);
                if let Some(hold) = event.get("hold").filter(|h| h.is_object()) {
                    // Dated at the event, not at the reading: a replayed [set, lift] ends lifted.
                    let text = |k: &str| hold.get(k).and_then(Value::as_str).unwrap_or_default();
                    if let Some(until) = hold.get("untilMs").and_then(Value::as_i64).filter(|u| *u > now) {
                        memo.set_provider_hold(until, text("window"), text("reason"), at.min(now));
                    }
                } else if let (Some(active), Some(lifted)) = (active, event.get("lifted").filter(|l| l.is_object())) {
                    if lifted.get("window").and_then(Value::as_str) == Some(&active.window) && active.since_ms <= at {
                        memo.clear_provider_hold();
                    }
                }
            }
            ("plan_usage", Some(at), _) => {
                if memo.plan_usage_observed_at().is_some_and(|seen| seen > at) {
                    return;
                }
                memo.record_plan_usage(event.get("u").cloned().unwrap_or(Value::Null), at);
            }
            ("api_ok", Some(at), _) => {
                // An outage hold set after this answer is about a later failure.
                let active = memo.provider_hold(topics_server_core::js::now_ms());
                if active.is_some_and(|h| h.window == "api-down" && h.since_ms > at) || at <= memo.last_api_answer_ms() {
                    return;
                }
                memo.lift_api_down_hold(at);
            }
            ("cmd_start", Some(at), Some(pid)) => {
                self.forget(pid);
                let (freeze, thaw) = (self.control.clone(), self.control.clone());
                let forget = self.deps.commands.register(NativeCommand {
                    session_key: self.session_key.clone(),
                    pid,
                    command: event.get("command").and_then(Value::as_str).unwrap_or_default().into(),
                    started_at: at,
                    on_freeze: Box::new(move || freeze(HostControl::Freeze { pid })),
                    on_thaw: Box::new(move |frozen_ms| thaw(HostControl::Thaw { pid, frozen_ms })),
                });
                self.lock().insert(pid, forget);
            }
            ("cmd_end", _, Some(pid)) => self.forget(pid),
            _ => {}
        }
    }

    fn lock(&self) -> std::sync::MutexGuard<'_, HashMap<u32, Forget>> {
        self.commands.lock().unwrap_or_else(PoisonError::into_inner)
    }

    fn forget(&self, pid: u32) {
        let forget = self.lock().remove(&pid);
        if let Some(forget) = forget {
            forget();
        }
    }

    /// The host is gone and its pids may be reused: its commands are forgotten.
    pub fn close(&self) {
        let all: Vec<Forget> = self.lock().drain().map(|(_, forget)| forget).collect();
        all.into_iter().for_each(|forget| forget());
    }
}
