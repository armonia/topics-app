//! What this crate needs from parts of the server owned by other cards. The
//! director wires these; tests use [`crate::fake::FakePorts`].
//!
//! One trait per area of the crate, so that each lists only what that area
//! calls. [`Ports`] is all of them together.

use std::collections::HashMap;

use serde_json::Value;
use topics_server_core::rusqlite::Connection;

use crate::side::runs::auto_plan::CodingModel;

/// Clock and ids, injected as Bun's `ServiceOpts` injects them.
pub trait Clock: Sync {
    /// `new Date().toISOString()`.
    fn now(&self) -> String {
        topics_server_core::js::iso_time(topics_server_core::js::now_ms())
    }
    /// `crypto.randomUUID()`.
    fn uuid(&self) -> String;
}

// ---------------------------------------------------------------------------
// Reading cards (service/query.rs).
// ---------------------------------------------------------------------------
pub trait QueryPorts: Clock {
}

// ---------------------------------------------------------------------------
// Comments (service/comments.rs).
// ---------------------------------------------------------------------------
pub trait CommentPorts: Clock {
}

// ---------------------------------------------------------------------------
// Creating and editing cards (service/write.rs).
// ---------------------------------------------------------------------------
pub trait WritePorts: Clock {
}

// ---------------------------------------------------------------------------
// Status changes (service/status.rs).
// ---------------------------------------------------------------------------
pub trait StatusPorts: Clock {
}

// ---------------------------------------------------------------------------
// Sessions and worktrees of a card (service/worktree.rs).
// ---------------------------------------------------------------------------
pub trait WorktreePorts: Clock {
}

// ---------------------------------------------------------------------------
// Card news, approvals, pull requests, spend caps and the other services
// around one card (side/cards/).
// ---------------------------------------------------------------------------
pub trait CardPorts: Clock {
}

// ---------------------------------------------------------------------------
// Attempts, models, diffs, browser tabs and intake of a run (side/runs/).
// ---------------------------------------------------------------------------
pub trait RunPorts: Clock {
    /// `Date.now()`.
    fn now_ms(&self) -> i64 {
        topics_server_core::js::now_ms()
    }

    // git (worktree card: `run-git.ts`, `own-commits.ts`).
    /// `git -C <cwd> <args>` without a shell, with the read deadline of Bun.
    fn run_git(&self, cwd: &str, args: &[&str], stdin: Option<&str>) -> GitRun;
    fn list_own_commits(&self, repo: &str, branch: &str, main_ref: &str) -> Option<Vec<String>>;
    fn other_local_branches(&self, repo: &str, branch: &str, main_ref: &str) -> Option<Vec<String>>;

    // Other cards' pure rules.
    /// MIME type of a previewable path (`shared/preview-kind.ts`).
    fn preview_mime(&self, path: &str) -> Option<String>;
    /// `shared/task-tab-context.ts`.
    fn workspace_twin_context_id(&self, context_id: &str) -> String;
    fn task_tab_context_id_of(&self, context_id: &str) -> String;
    /// `isProviderError` of `lib/commit-message.ts`.
    fn is_provider_error(&self, text: &str) -> bool;
    /// `askImagePath` of `shared/ask-images.ts`.
    fn ask_image_path(&self, image: &str) -> String;

    // Providers.
    /// The live `ProvidersSnapshot`, `Null` when there is none.
    fn provider_snapshot(&self) -> Value;
    /// `readCodexModels()`.
    fn codex_models(&self) -> Vec<CodingModel>;
    fn is_provider_held(&self, provider: &str) -> bool;
    fn provider_hold_key(&self, provider: &str) -> String;
    fn claude_early_stop(&self) -> bool;
    /// `claudeModelGenerations(models)`: for each id it can read, whether it is current.
    fn claude_model_generations(&self, models: &[String]) -> HashMap<String, bool>;
    /// `familyOf` of `providers/claude-models.ts`.
    fn claude_family(&self, model: &str) -> Option<String>;
    /// One completion on a runtime. `Err` when it is disconnected or fails.
    fn complete(&self, request: &Completion) -> Result<String, String>;
    /// `askLocalFilesVerdict` with the judge already chosen (review card).
    fn local_files_verdict(&self, text: &str, description: Option<&str>, judge: &Completion) -> Option<bool>;

    // Sessions and board (other cards).
    /// `markSystemChat` of `lib/wake-adoption.ts`.
    fn mark_system_chat(&self, db: &Connection, topic_id: &str, kind: &str);
    /// The listener told when an attempt ends.
    fn attempt_finished(&self, attempt: &Value);
    /// `boardTaskForSession` of `services/agent-census.ts`.
    fn board_task_for_session(&self, db: &Connection, session_key: &str) -> Option<BoardOwner>;
    /// `lib/ask-user-bridge.ts`.
    fn has_pending_ask(&self, session_key: &str) -> bool;
    fn cancel_ask(&self, session_key: &str, reason: &str);
    /// Writes `{taskId, projectId, content, options, sessionKey?, media?}` in the
    /// thread and returns the comment id.
    fn ask_comment(&self, comment: Value) -> Option<String>;
    fn ask_deliver(&self, session_key: &str, answers: Value) -> Result<bool, String>;
    /// `broadcastToAll`.
    fn broadcast(&self, frame: Value);
    fn destroy_browser_context(&self, context_id: &str);
    fn log(&self, message: &str);
}

pub struct GitRun {
    pub code: i32,
    pub stdout: String,
}

pub struct Completion {
    pub provider: String,
    pub model: String,
    pub prompt: String,
    pub reasoning_effort: Option<String>,
    pub purpose: &'static str,
    pub timeout_ms: Option<u64>,
    pub isolated: bool,
}

pub struct BoardOwner {
    pub task_id: String,
    pub project_id: String,
    pub is_child: bool,
}

// ---------------------------------------------------------------------------
// All of them.
// ---------------------------------------------------------------------------
pub trait Ports: QueryPorts + CommentPorts + WritePorts + StatusPorts + WorktreePorts + CardPorts + RunPorts {}

impl<T: QueryPorts + CommentPorts + WritePorts + StatusPorts + WorktreePorts + CardPorts + RunPorts> Ports for T {}
