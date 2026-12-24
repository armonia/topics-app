//! Foreign functions used by the launch part: `providers/stop-reason.ts`,
//! `shared/task-coding-models.ts`, `lib/human-hold.ts` and the dependencies of
//! `DispatcherDeps` that `ports.rs` does not declare.

use serde_json::Value;

use crate::ports::{PortFuture, PortResult};

pub trait LaunchPorts: Send + Sync {
    /// `classifyTurnError(err)`: a `TurnEndInfo`.
    fn classify_turn_error(&self, message: &str) -> Value;
    fn reused_session_routing(&self, value: Option<&str>, session: &Value, stored: Option<bool>) -> bool;
    /// `reusedSessionRouteConflict`: `switch-on`, `switch-off`, `engine`, `direct`.
    fn reused_session_route_conflict(&self, value: Option<&str>, session: Option<&Value>, stored: Option<bool>) -> Option<String>;
    fn task_model_matches_session(&self, value: Option<&str>, session: Option<&Value>, stored: Option<bool>) -> bool;
    /// `deps.topicModelSelection` is there.
    fn has_topic_model_selection(&self) -> bool;
    /// `deps.abortTurn` is there.
    fn has_abort_turn(&self) -> bool;
    /// `isHumanHold(sessionKey)`: a person is being asked right now.
    fn is_human_hold(&self, session_key: &str) -> bool;
    /// `deps.resumeProbe` is there.
    fn has_resume_probe(&self) -> bool;
    /// `ResumeFacts` as JSON; `None` = the checks could not run.
    fn resume_probe(&self, project_store_id: &str, worktree_id: &str, branch: &str, base_branch: &str) -> PortFuture<PortResult<Option<Value>>>;
    /// `deps.reviveWorktree` is there.
    fn has_revive_worktree(&self) -> bool;
}

#[cfg(any(test, feature = "fake"))]
mod fake_impl {
    use super::*;
    use crate::fake::Fake;

    impl LaunchPorts for Fake {
        fn classify_turn_error(&self, message: &str) -> Value {
            if let Some(end) = self.script("classify").get(message) {
                return end.clone();
            }
            serde_json::json!({ "end": "error", "cause": "provider-error", "detail": message })
        }
        fn reused_session_routing(&self, _value: Option<&str>, session: &Value, stored: Option<bool>) -> bool {
            if let Some(routing) = self.script("reuse").get("routing").and_then(Value::as_bool) {
                return routing;
            }
            stored.or_else(|| session.get("topicsRouting").and_then(Value::as_bool)).unwrap_or(false)
        }
        fn reused_session_route_conflict(&self, _value: Option<&str>, _session: Option<&Value>, _stored: Option<bool>) -> Option<String> {
            self.script("reuse").get("conflict").and_then(Value::as_str).map(str::to_string)
        }
        fn task_model_matches_session(&self, _value: Option<&str>, session: Option<&Value>, _stored: Option<bool>) -> bool {
            self.script("reuse").get("matches").and_then(Value::as_bool).unwrap_or(session.is_some())
        }
        fn has_topic_model_selection(&self) -> bool {
            !self.script("topicModels").is_null()
        }
        fn has_abort_turn(&self) -> bool {
            !self.script("abortTurn").is_null()
        }
        fn is_human_hold(&self, _session_key: &str) -> bool {
            false
        }
        fn has_resume_probe(&self) -> bool {
            !self.script("probe").is_null()
        }
        fn resume_probe(&self, project_store_id: &str, worktree_id: &str, branch: &str, base_branch: &str) -> PortFuture<PortResult<Option<Value>>> {
            self.note("resumeProbe", serde_json::json!({ "projectStoreId": project_store_id, "worktreeId": worktree_id, "branch": branch, "baseBranch": base_branch }));
            let facts = self.script("probe");
            crate::fake::later(match facts.get("throw") {
                Some(fail) => Err(crate::fake::thrown(fail)),
                None => Ok(Some(facts).filter(Value::is_object)),
            })
        }
        fn has_revive_worktree(&self) -> bool {
            !self.script("revive").is_null()
        }
    }
}
