//! Foreign functions used by the engine fallback: `lib/provider-hold.ts`,
//! `shared/free-models.ts`, the model catalog and the `task_fallback_moves`
//! store (`task-dispatcher-fallback-wiring.ts`; it has a second writer in Bun).

use serde_json::Value;

use crate::ports::PortResult;

pub trait FallbackPorts: Send + Sync {
    /// `(task_id, { from, engine, to, effort })` of every row; empty without a store.
    fn fallback_moves_list(&self) -> PortResult<Vec<(String, Value)>>;
    fn fallback_move_set(&self, task_id: &str, entry: Value) -> PortResult<()>;
    fn fallback_move_delete(&self, task_id: &str) -> PortResult<()>;
    /// `planUsage(now)`: `{ sevenDay: { utilization, resetsAtMs } }`.
    fn plan_usage(&self, now_ms: i64) -> Option<Value>;
    fn is_provider_held(&self, provider: &str, now_ms: i64) -> bool;
    fn is_free_model_id(&self, model: &str) -> bool;
    /// `newestClaudeId("sonnet")`.
    fn newest_claude_sonnet(&self) -> String;
}

#[cfg(any(test, feature = "fake"))]
pub mod fake_impl {
    use std::sync::{Mutex, PoisonError};

    use indexmap::IndexMap;

    use super::*;
    use crate::fake::Fake;

    #[derive(Default)]
    pub struct FallbackData {
        pub moves: Mutex<IndexMap<String, Value>>,
    }

    impl FallbackPorts for Fake {
        fn fallback_moves_list(&self) -> PortResult<Vec<(String, Value)>> {
            let data = self.other::<FallbackData>();
            let moves = data.moves.lock().unwrap_or_else(PoisonError::into_inner);
            Ok(moves.iter().map(|(k, v)| (k.clone(), v.clone())).collect())
        }
        fn fallback_move_set(&self, task_id: &str, entry: Value) -> PortResult<()> {
            self.note("fallbackSet", serde_json::json!([task_id, entry]));
            self.other::<FallbackData>().moves.lock().unwrap_or_else(PoisonError::into_inner).insert(task_id.into(), entry);
            Ok(())
        }
        fn fallback_move_delete(&self, task_id: &str) -> PortResult<()> {
            self.note("fallbackDelete", serde_json::json!(task_id));
            self.other::<FallbackData>().moves.lock().unwrap_or_else(PoisonError::into_inner).shift_remove(task_id);
            Ok(())
        }
        fn plan_usage(&self, _now_ms: i64) -> Option<Value> {
            Some(self.script("planUsage")).filter(|u| !u.is_null())
        }
        fn is_provider_held(&self, provider: &str, now_ms: i64) -> bool {
            let held = self.state().holds.get(provider).is_some_and(|h| h["untilMs"].as_f64().is_some_and(|u| u as i64 > now_ms));
            held
        }
        fn is_free_model_id(&self, model: &str) -> bool {
            model.starts_with("free")
        }
        fn newest_claude_sonnet(&self) -> String {
            "claude-sonnet".into()
        }
    }
}
