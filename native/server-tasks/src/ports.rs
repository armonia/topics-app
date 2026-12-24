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
    /// A frame for every connected client.
    fn broadcast(&self, frame: serde_json::Value);
    fn record_activity(&self, entry: serde_json::Value);
    /// Inserts one `messages` row (the chat slice is the writer of that table).
    fn insert_chat_message(&self, row: serde_json::Value) -> Result<(), String>;
    /// `machineStore.upsertLocal().id`; `None` without a store.
    fn local_machine_id(&self) -> Result<Option<String>, String>;
    fn machine_base_url(&self, machine_id: &str) -> Result<Option<String>, String>;
    /// `effectiveSlots(machine, running)` of the overflow.
    fn machine_seats(&self, machine: &serde_json::Value, running: i64) -> i64;
    /// `MODEL_SKIP_MS` of the overflow.
    fn model_skip_ms(&self) -> i64;
    /// The internal `DELETE` on the tasks router, marked with the stop cause `superseded`.
    fn delegated_delete(&self, path: &str) -> serde_json::Value;
    /// The launches of a card, oldest first: `{ error, summary }`.
    fn attempts_of(&self, task_id: &str) -> Result<Vec<serde_json::Value>, String>;
    fn is_chat_busy(&self, session_key: &str) -> bool;
    fn session_key_of_topic(&self, topic_id: &str) -> Option<String>;
    /// `"wake"`, `"wait"` or `"row"`.
    fn can_wake(&self, session_key: &str, task_id: &str) -> String;
    fn paused_project(&self, session_key: &str) -> Option<String>;
    /// The holder calls `CardOutcomeWake::resume(session_key)` when the project resumes.
    fn hold_until_resumed(&self, project_id: &str, session_key: &str);
    /// `POST /api/chat`: the status answered, `None` when the call failed.
    fn post_chat(&self, body: serde_json::Value) -> Option<u16>;
    /// `owner/name` of the repository at `cwd`.
    fn github_repo(&self, cwd: &str) -> Result<String, String>;
    fn run_command(&self, argv: &[String], cwd: &str) -> crate::side::cards::pull_request::Ran;
    /// Repository slug, ejection evidence and `decideEjection` of the landing slice.
    fn queue_ejection(&self, request: serde_json::Value) -> serde_json::Value;
    fn enqueue_pull_request(&self, number: i64, head: &str) -> Result<String, String>;
    /// `{ repoPath, branch }` of a card's delivery.
    fn delivery_ref(&self, task_id: &str) -> Option<(String, String)>;
    fn publish_mode_of(&self, repo_path: &str) -> Option<String>;
    fn published_by_origin(&self, card: &serde_json::Value) -> bool;
    /// `publishDeliveryBranch`: `{ refusal, prUrl }`.
    fn publish_delivery_branch(&self, request: serde_json::Value) -> serde_json::Value;
    /// The transcript file of a session (`resolveTopicCwd` and `claudeTranscriptPath`).
    fn transcript_file(&self, session_key: &str, claude_session_id: &str) -> Option<String>;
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
