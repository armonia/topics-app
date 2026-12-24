//! What the node routes need from the rest of the server. Whoever wires the crate
//! implements [`Host`]; a neighbour that is not there yet answers [`NotWired`],
//! which the routes turn into a 501 that names it. Never a made-up answer.
//!
//! The methods that take a `&Connection` are called inside a `Db::write` closure:
//! they must write through that connection, not open a write of their own.

use std::path::Path;

use rusqlite::Connection;
use serde_json::{Map, Value};
use topics_server_core::Db;

use crate::Env;

/// The missing neighbour, as `crate::function`.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct NotWired(pub &'static str);

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum CardError {
    NotWired(NotWired),
    /// Bun's `TaskServiceError`.
    Task { code: String, message: String },
}

impl From<NotWired> for CardError {
    fn from(missing: NotWired) -> Self {
        CardError::NotWired(missing)
    }
}

/// What `svc.create` is given for a mirrored card. The card is born in `todo`,
/// on this machine (`machine_id` explicitly null).
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct NewCard {
    pub project_id: String,
    pub text: String,
    pub description: Option<String>,
    pub model: Option<String>,
    pub idempotency_key: String,
    pub base_branch: Option<String>,
}

/// The board route's answer to a delete.
#[derive(Debug, Clone, PartialEq)]
pub struct BoardReply {
    pub status: u16,
    pub body: Value,
}

impl BoardReply {
    pub fn ok(&self) -> bool {
        (200..300).contains(&self.status)
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SettingError {
    pub field: String,
    pub message: String,
    pub code: Option<String>,
}

/// A refusal of the primary role: status, headers, body as written.
pub type Refused = (u16, Vec<(&'static str, &'static str)>, String);

/// A first value of a request header, by lowercase name.
pub type Headers<'a> = &'a dyn Fn(&str) -> Option<String>;

pub trait Host: Send + Sync {
    fn db(&self) -> &Db;
    fn env(&self) -> &Env;
    /// The directory Bun runs in: a relative attachment path is relative to it.
    fn root(&self) -> &Path;
    /// `broadcastToAll`.
    fn broadcast(&self, frame: Value);

    /// `guardNodesCall` (primary role). Only asked when the call declares a
    /// primary epoch: without the header the guard does nothing.
    fn guard_nodes_call(&self, headers: Headers, device: Option<&str>) -> Result<Option<Refused>, NotWired>;

    // ---- board ----
    /// Asked before anything destructive: can a card be created here at all?
    fn board_ready(&self) -> Result<(), NotWired>;
    /// `svc.create`: the created task as the board sends it.
    fn create_card(&self, db: &Connection, card: &NewCard) -> Result<Value, CardError>;
    /// `svc.addComment` with `author: "system"`, `kind: "service"`.
    fn add_service_comment(&self, db: &Connection, task_id: &str, project_id: &str, content: &str) -> Result<(), CardError>;
    /// The board's own `DELETE` of a card (`createDelegatedBoardDelete`):
    /// stop the agent, then archive. `None`: no route answered.
    fn delete_card(&self, project_id: &str, task_id: &str) -> Result<Option<BoardReply>, NotWired>;
    /// `dispatcher.onEnterTodo`.
    fn on_enter_todo(&self, project_id: &str, task_id: &str) -> Result<(), NotWired>;

    // ---- machine, providers, notifications, processes ----
    /// `availableTaskModels(snapshot)`.
    fn task_models(&self) -> Result<Vec<String>, NotWired>;
    /// `isStaleMirroredModel`.
    fn is_stale_model(&self, model: &str) -> Result<bool, NotWired>;
    /// `machineStore.upsertLocal().id`.
    fn local_machine_id(&self) -> Result<String, NotWired>;
    /// The names among `names` that this machine's secret store holds.
    fn secrets_present(&self, names: &[String]) -> Result<Vec<String>, NotWired>;
    /// `recordNotificationRow`.
    fn notify(&self, notification: Value) -> Result<(), NotWired>;
    /// `sweepRunLeftovers(worktreePath)`, not waited for.
    fn sweep_run_leftovers(&self, worktree: &str) -> Result<(), NotWired>;

    // ---- worktrees of this machine ----
    /// Can the cleanup preview be built here?
    fn worktrees_ready(&self) -> Result<(), NotWired>;
    /// The cleanup preview as `toPlanPayload` shapes it; `None`: it could not be built.
    fn worktree_plan(&self, weigh: bool) -> Result<Option<Value>, NotWired>;
    /// One cleanup pass, now.
    fn worktree_gc(&self) -> Result<Result<Value, String>, NotWired>;
    /// The worktree root this machine resolves, and the free GB on its volume.
    fn worktree_root(&self) -> Result<(String, Option<f64>), NotWired>;
    /// `getAppSettings()`.
    fn settings(&self) -> Result<Map<String, Value>, NotWired>;
    /// The `PUT /api/app-settings` validation: the patch to store and the errors.
    fn validate_settings(&self, body: Map<String, Value>) -> Result<(Map<String, Value>, Vec<SettingError>), NotWired>;
    /// `updateAppSettings(patch)`.
    fn apply_settings(&self, patch: Map<String, Value>) -> Result<(), NotWired>;
}
