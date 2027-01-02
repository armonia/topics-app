//! Foreign functions used by core, runs and hold.

use serde_json::Value;

/// `lib/provider-hold.ts`, `shared/provider-hold.ts`, `shared/task-coding-models.ts`,
/// `night-mode.ts`, `node-publish-block.ts`, `dispatch-block-signal.ts`.
pub trait CorePorts: Send + Sync {
    /// `providerHold(now, key)`: `{ untilMs, sinceMs, reason, window }`; `None` key = Claude's own.
    fn provider_hold(&self, now_ms: i64, key: Option<&str>) -> Option<Value>;
    /// `claudeEarlyStop(now, at)`: `{ resetsAtMs, utilization }`.
    fn claude_early_stop(&self, now_ms: i64, at: Option<f64>) -> Option<Value>;
    fn hold_asks_a_person(&self, hold: &Value, now_ms: i64) -> bool;
    fn hold_until_label(&self, until_ms: i64, now_ms: i64) -> String;
    fn provider_hold_key(&self, provider: &str) -> Option<String>;
    fn provider_hold_label(&self, hold_key: &str) -> String;
    fn effective_topics_routing(&self, task_switch: Option<bool>, selected: Option<&str>, scope: &str, created_at: Option<&str>) -> bool;
    /// `taskModelSelection(model)`: `{ provider, model }`.
    fn task_model_selection(&self, model: Option<&str>) -> Value;
    /// `isModelUnavailable(error)` of `dispatch-overflow.ts`.
    fn is_model_unavailable(&self, message: &str, code: Option<&str>) -> bool;
    /// `decideNight(input)`; dates travel as epoch ms.
    fn decide_night(&self, input: Value) -> Value;
    fn deadline_from(&self, from_ms: i64, until_hhmm: &str) -> Option<i64>;
    fn publish_block(&self, machine_id: &str, project_id: &str, now_ms: i64);
    fn set_held_resume_block(&self, task_id: &str, block: Option<Value>);
    /// Marks these card comments as sent to the agent in a message and gives back
    /// the ones to send: not those whoever asked already read from the thread.
    fn mark_replies_sent(&self, comment_ids: &[String]) -> Vec<String>;
    fn replies_held_by_asker(&self, comment_ids: &[String]) -> Vec<String>;
}
