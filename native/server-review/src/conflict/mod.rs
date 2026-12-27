//! The conflict step (`server/services/conflict-step.ts`, KANBAN-RECON-07): one
//! place for what happens to a delivery that does not merge.
//!
//! - a conflict only on generated lists is cured here, with no agent turn;
//! - anything else goes back to its author, with the files and the cards that
//!   changed them, to redo the base on a branch that needs no forced push;
//! - after [`MAX_CONFLICT_ROUNDS`] the card stops and is a person's;
//! - on redelivery an earlier yes holds only when the work is the same, and the
//!   card's pull request is put on the delivered commit.
//!
//! The rounds and the branch names it orders live in `card_step_log`.

mod git;
mod settle;
mod step;
#[cfg(test)]
mod tests;

use std::path::PathBuf;
use std::sync::Arc;

use async_trait::async_trait;
use serde_json::Value;

pub use self::git::{ChangedBy, GitOut, Span, MIGRATIONS_MANIFEST};
pub use self::step::{instructions, Conflicts, Plan, SendBack};
use crate::ci::api::GithubPort;

pub const MAX_CONFLICT_ROUNDS: usize = 3;

/// What the step reads of a card.
#[derive(Clone, Debug, Default)]
pub struct ConflictCard {
    pub id: String,
    pub text: String,
    pub status: String,
    pub delivery_branch: Option<String>,
    pub delivery_commit: Option<String>,
    pub past_branches: Vec<String>,
    pub land_intent: Option<String>,
    pub land_intent_at: Option<String>,
    /// The thread, as the card service answers it.
    pub comments: Vec<Value>,
}

#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct LogRow {
    pub owner: Option<String>,
    pub quote: Option<String>,
    pub at: String,
}

/// The server behind the step: git, the card and its log.
#[async_trait]
pub trait ConflictHost: Send + Sync {
    async fn git(&self, cwd: &str, args: Vec<String>, span: Span) -> GitOut;
    fn card(&self, task_id: &str) -> Option<ConflictCard>;
    fn repo_of(&self, task_id: &str) -> Option<String>;
    /// A folder for throwaway checkouts.
    fn scratch_dir(&self) -> Result<PathBuf, String>;
    /// Rewrites the migrations list of the checkout; `false` = it failed.
    async fn regenerate(&self, cwd: &str) -> bool;
    fn normalize_patch(&self, diff: &str) -> Option<String>;
    fn log_rows(&self, task_id: &str, step: &str) -> Vec<LogRow>;
    fn log(&self, task_id: &str, step: &str, owner: Option<&str>, quote: &str);
    fn mark_for_person(&self, task_id: &str, commit: &str);
    fn review_ok(&self, task_id: &str) -> Option<String>;
    fn set_review_ok(&self, task_id: &str, commit: &str);
    /// The card that delivered this commit: id and title.
    fn card_of_commit(&self, sha: &str) -> Option<(String, String)>;
    fn set_land_intent(&self, task_id: &str, who: Option<&str>);
    /// A note of the board on the card; `replaces` = the start of the earlier one it takes the place of.
    fn say(&self, task_id: &str, content: &str, replaces: Option<&str>);
    fn set_delivery_branch(&self, task_id: &str, branch: &str);
    /// Takes the delivery snapshot again.
    fn capture(&self, task_id: &str);
    /// The card's live local worktree, moved to a branch of this name.
    async fn switch_branch(&self, task_id: &str, branch: &str);
    /// The card's runs happen on another machine, each on a branch of its own.
    fn on_node(&self, task_id: &str) -> bool;
    /// A plain comment a person wrote.
    fn is_person_word(&self, comment: &Value) -> bool;
    fn github(&self) -> Option<Arc<dyn GithubPort>>;
}
