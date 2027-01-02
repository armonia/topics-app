//! Foreign functions used by the resume part: `providers/stop-reason.ts`,
//! `lib/human-hold.ts`, `services/dispatch-block-signal.ts` and the attempt
//! store (`deps.attempts`, shared with the fan-out: wire both to the same one).
//! `HostPorts::{has_live_session, reattach, live_worktree, run_turn}` carry the rest.

use serde_json::Value;

use crate::ports::PortResult;

pub trait ResumePorts: Send + Sync {
    /// `classifyTurnError(err)`: the `TurnEndInfo` of a turn that threw.
    fn resume_classify_turn_error(&self, message: &str) -> Value;
    /// `isHumanHold(sessionKey)`.
    fn resume_is_human_hold(&self, session_key: &str) -> bool;
    /// `deps.abortTurn` is there. `false` fails a delegated resume closed.
    fn resume_can_abort_turn(&self) -> bool {
        false
    }
    /// `deps.reattach` is there.
    fn resume_has_reattach(&self) -> bool {
        true
    }
    /// `heldResumeBlock(taskId, rowReason) !== null`.
    fn resume_held_block(&self, task_id: &str, row_reason: Option<&str>) -> bool;
    /// `daySpendSentence(dayBlock)`.
    fn resume_day_spend_sentence(&self, day_block: &str) -> String;
    /// `cloudPaceReleaseMs()`: `TOPICS_CLOUD_PACE_RELEASE_MINUTES`, 10 minutes by default.
    fn resume_cloud_pace_release_ms(&self) -> i64 {
        10 * 60_000
    }
    /// `deps.attempts?.list(taskId) ?? []`: rows with `id`, `state`, `topicId`.
    fn resume_attempts(&self, task_id: &str) -> PortResult<Vec<Value>>;
    /// `deps.attempts.finish(id, patch)`.
    fn resume_finish_attempt(&self, attempt_id: &str, patch: Value) -> PortResult<()>;
}

/// The fake's own data: `fake.other::<FakeResume>()`.
#[cfg(any(test, feature = "fake"))]
#[derive(Default)]
pub struct FakeResume {
    /// Sessions whose turn lives in a process that survives the engine.
    /// Sessions cut on a question their person has not answered.
    pub open_questions: std::sync::Mutex<std::collections::BTreeSet<String>>,
    pub live_sessions: std::sync::Mutex<std::collections::BTreeSet<String>>,
    /// Sessions whose process is gone.
    pub dead_sessions: std::sync::Mutex<std::collections::BTreeSet<String>>,
    /// Sessions adopted by `reattach`, in order.
    pub reattached: std::sync::Mutex<Vec<String>>,
    pub attempts: std::sync::Mutex<std::collections::BTreeMap<String, Vec<Value>>>,
    pub finished_attempts: std::sync::Mutex<Vec<(String, Value)>>,
}

#[cfg(any(test, feature = "fake"))]
impl ResumePorts for crate::fake::Fake {
    fn resume_classify_turn_error(&self, message: &str) -> Value {
        serde_json::json!({ "end": "error", "cause": "provider-error", "detail": message })
    }
    fn resume_is_human_hold(&self, _session_key: &str) -> bool {
        false
    }
    fn resume_can_abort_turn(&self) -> bool {
        !self.script("abortTurn").is_null()
    }
    fn resume_held_block(&self, task_id: &str, row_reason: Option<&str>) -> bool {
        let state = self.state();
        let held = state.held_resume_blocks.get(task_id);
        row_reason.is_some() && held.and_then(|b| b.get("reason")).and_then(Value::as_str) == row_reason
    }
    fn resume_day_spend_sentence(&self, day_block: &str) -> String {
        format!("Tetto di consumo giornaliero raggiunto ({day_block}).") // allow-italian: fake of the card sentence
    }
    fn resume_attempts(&self, task_id: &str) -> PortResult<Vec<Value>> {
        let data = self.other::<FakeResume>();
        let rows = data.attempts.lock().unwrap_or_else(std::sync::PoisonError::into_inner);
        Ok(rows.get(task_id).cloned().unwrap_or_default())
    }
    fn resume_finish_attempt(&self, attempt_id: &str, patch: Value) -> PortResult<()> {
        let data = self.other::<FakeResume>();
        data.finished_attempts.lock().unwrap_or_else(std::sync::PoisonError::into_inner).push((attempt_id.to_string(), patch));
        Ok(())
    }
}
