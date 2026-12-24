//! Foreign functions of the tick part: the card's lifetime ceiling (tasks),
//! the block signal (capacity) and the node child test (nodes).

use serde_json::Value;

use crate::api::Task;
use crate::ports::ResolvedProject;

/// The project store and resolver that the `resolveProject` of
/// `server/boot/dispatcher.ts` reads. The host's `HostPorts::resolve_project`
/// is `tick::resolve_board_project` over one of these.
pub trait ProjectHost {
    /// `resolveProjectPath(id, buildProjectCandidates(..))`.
    fn resolve_path(&self, project_id: &str) -> Option<ResolvedProject>;
    /// `canonicalProjectFor`: the project that owns the repository, `(id, path)`.
    fn owning_project(&self, path: &str) -> Option<(String, String)>;
    fn has_git_dir(&self, path: &str) -> bool;
    fn project_id_at(&self, path: &str) -> Result<Option<String>, String>;
    fn slugify(&self, name: &str) -> String;
    fn slug_taken(&self, slug: &str) -> Result<bool, String>;
    fn create_project(&self, name: &str, slug: &str, path: &str) -> Result<String, String>;
    fn now_ms(&self) -> i64;
    fn log(&self, message: &str, error: Option<&str>);
}

pub trait TickPorts: Send + Sync {
    /// `stopCardsOverCap` of `card-spend-cap.ts`, over the launchable cards:
    /// the ids it stopped. The host binds its store, attempts and broadcast.
    fn stop_cards_over_cap(&self, cards: &[Task]) -> Vec<String>;
    /// `publishDispatchBlock(floor, daySpend, pressure)`: the thread line.
    fn publish_dispatch_block(&self, floor: Option<&str>, day_spend: Option<&str>, pressure: Option<&str>) -> Option<String>;
    /// `isNodeChildRun` of `node-child-run.ts`.
    fn is_node_child_run(&self, task: &Value) -> bool;
}

#[cfg(any(test, feature = "fake"))]
pub use fake::{FakeMachine, Readings};

/// The machine readings of the fake (`fake.other::<FakeMachine>()`), answered
/// by the `HostPorts` of `fake.rs`. Empty = no probe, as before.
#[cfg(any(test, feature = "fake"))]
mod fake {
    use std::sync::{Arc, Mutex, MutexGuard, PoisonError};

    use serde_json::Value;

    #[derive(Default)]
    pub struct Readings {
        pub floor: Option<Value>,
        pub own_load: Option<Value>,
        pub capacity: Option<Value>,
        pub checks_running: Option<u32>,
        pub unresolved_project: bool,
        pub machines: Option<Vec<Value>>,
        pub node: Option<Arc<dyn crate::ports_remote::RemoteNodePorts>>,
    }

    #[derive(Default)]
    pub struct FakeMachine(Mutex<Readings>);

    impl FakeMachine {
        pub fn readings(&self) -> MutexGuard<'_, Readings> {
            self.0.lock().unwrap_or_else(PoisonError::into_inner)
        }
    }
}

#[cfg(any(test, feature = "fake"))]
impl TickPorts for crate::fake::Fake {
    fn stop_cards_over_cap(&self, _cards: &[Task]) -> Vec<String> {
        Vec::new()
    }
    fn publish_dispatch_block(&self, floor: Option<&str>, day_spend: Option<&str>, pressure: Option<&str>) -> Option<String> {
        if let Some(note) = self.rule("publishDispatchBlock", serde_json::json!([floor, day_spend, pressure])) {
            return note.as_str().map(str::to_string);
        }
        floor.or(day_spend).or(pressure).map(str::to_string)
    }
    fn is_node_child_run(&self, task: &Value) -> bool {
        task.get("claudeTaskId").and_then(Value::as_str).is_some_and(|id| id.starts_with("node-child:"))
    }
}
