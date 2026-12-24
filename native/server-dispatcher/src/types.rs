//! Shapes shared by the parts of the dispatcher (`task-dispatcher-context.ts`).
//! Values owned by another slice (card, settings, usage, turn end) stay JSON.

use serde_json::Value;

/// `TurnEndInfo` of `providers/stop-reason.ts`, as JSON (`{ "end": "end_turn", ... }`).
pub type TurnEndInfo = Value;

/// `SessionUsage` of `transcript-usage.ts`, as JSON.
pub type SessionUsage = Value;

/// JS truthiness of a string field: absent, not a string or empty is `None`.
pub fn text<'a>(value: &'a Value, key: &str) -> Option<&'a str> {
    value.get(key).and_then(Value::as_str).filter(|s| !s.is_empty())
}

/// The card fields the dispatcher reads most.
pub trait TaskExt {
    fn id(&self) -> &str;
    fn project_id(&self) -> &str;
    fn status(&self) -> &str;
    /// The string as written; `None` for `null` or absent.
    fn dispatch_state(&self) -> Option<&str>;
    fn dispatch_error(&self) -> Option<&str>;
    /// `None` also for the empty string, as `!task.assignedTopicId` reads it.
    fn assigned_topic_id(&self) -> Option<&str>;
    fn model(&self) -> Option<&str>;
    fn priority(&self) -> f64;
}

impl TaskExt for Value {
    fn id(&self) -> &str {
        self.get("id").and_then(Value::as_str).unwrap_or("")
    }
    fn project_id(&self) -> &str {
        self.get("projectId").and_then(Value::as_str).unwrap_or("")
    }
    fn status(&self) -> &str {
        self.get("status").and_then(Value::as_str).unwrap_or("")
    }
    fn dispatch_state(&self) -> Option<&str> {
        self.get("dispatchState").and_then(Value::as_str)
    }
    fn dispatch_error(&self) -> Option<&str> {
        self.get("dispatchError").and_then(Value::as_str)
    }
    fn assigned_topic_id(&self) -> Option<&str> {
        text(self, "assignedTopicId")
    }
    fn model(&self) -> Option<&str> {
        self.get("model").and_then(Value::as_str)
    }
    fn priority(&self) -> f64 {
        self.get("priority").and_then(Value::as_f64).unwrap_or(0.0)
    }
}

/// One in-flight run: a turn being set up, running, or winding down.
#[derive(Debug, Clone, Default)]
pub struct RunSlot {
    /// The owner's proof: a buried run that settles late must not touch the new one.
    pub run_id: u64,
    /// Empty during setup (worktree/topic creation): nothing to probe yet.
    pub session_key: String,
    /// When the session was bound: the liveness grace counts from here.
    pub session_at: i64,
    /// Consecutive sweeps that found the process dead.
    pub dead_sweeps: u32,
    /// Set only on a remote slot: the run this card is riding on a node.
    pub node: Option<Value>,
}

/// The token ledger of a card: one row per session, the base is what the table had before.
#[derive(Debug, Clone, Default)]
pub struct TaskLedger {
    pub base: f64,
    pub base_cache_read: f64,
    pub base_cents: f64,
    /// `SessionLedger` of the spend-cap part, by session key.
    pub sessions: indexmap::IndexMap<String, Value>,
}

/// The first signs an agent leaves on a card: what closes the triage chip.
#[derive(Debug, Clone, PartialEq)]
pub struct FrameMark {
    pub text: String,
    pub priority_auto: bool,
    pub marks: i64,
}

/// A turn in flight as the live ticker sees it.
#[derive(Debug, Clone)]
pub struct LiveTurn {
    pub project_id: String,
    pub session_key: String,
    pub turn_started_at: i64,
    pub base_ms: f64,
    pub base_tokens: f64,
    pub usage0: Option<SessionUsage>,
    pub model: Option<String>,
    pub triage: bool,
    pub frame: Option<FrameMark>,
}

/// What `task_plan_wait` answers when a provider keeps a card waiting.
#[derive(Debug, Clone, PartialEq)]
pub struct PlanWait {
    pub until_ms: Option<i64>,
    pub reason: String,
    pub asks_a_person: bool,
    pub slot: Option<String>,
    /// `claude` or `codex`.
    pub provider: String,
    /// The early stop or the client margin, not a wall.
    pub brake: bool,
}

#[derive(Debug, Clone, Default)]
pub struct ResumeOpts {
    pub continuation: bool,
    pub comment_ids: Option<Vec<String>>,
    /// `origin.kind === "person"`.
    pub from_person: bool,
}

/// One message waiting for the turn in flight to end.
#[derive(Debug, Clone, PartialEq)]
pub struct Pending {
    pub text: String,
    /// When it was written (ms).
    pub at: i64,
    pub comment_ids: Vec<String>,
}
