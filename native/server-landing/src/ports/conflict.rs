//! What the conflict step (`crate::conflict`) needs beyond the doors of the flow.

use serde_json::Value;

use super::{GithubPulls, Got, Runner};

/// A line the conflict step leaves on a card's step log (`step-owners.ts`).
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum StepMark<'a> {
    /// A row as it is: the rounds, the branches ordered, the deliveries settled.
    Log {
        step: &'a str,
        quote: &'a str,
        owner: Option<&'a str>,
    },
    /// This delivered commit conflicts and is a person's, written once.
    ConflictForPerson(Option<&'a str>),
    /// The automatic land leaves this delivered commit to a person, written once.
    PersonLook(Option<&'a str>),
    /// `conflict = ai_ask`: a person is asked before what comes back lands.
    ConflictByAi,
    /// The review given to the old commit moves to this one.
    ReviewOk(&'a str),
}

/// The pull requests of a redone base.
pub trait ConflictPulls: GithubPulls {
    fn close_pull_request(&self, cwd: &str, repo: &str, pr: u64, comment: &str) -> Got<()>;
}

pub trait ConflictHost: Send + Sync {
    /// Git with the identity of the server: the cure makes commits.
    fn runner(&self) -> &dyn Runner;
    /// The files a `merge-tree --name-only` lists after its tree.
    fn conflicted_files(&self, stdout: &str) -> Vec<String>;
    /// The folder of the throwaway checkouts of a realign.
    fn realign_dir(&self) -> Result<String, String>;
    /// Runs the script that owns the list of the migrations; `false` = it failed.
    fn regenerate_manifest(&self, cwd: &str) -> bool;
    /// Moves the card's live local worktree to a branch of this name; `false` = it has none.
    fn switch_branch(&self, task_id: &str, branch: &str) -> Result<bool, String>;
    /// The card's runs happen on another machine, each on a branch of its own.
    fn on_node(&self, card: &Value) -> bool;
    fn set_delivery_branch(&self, task_id: &str, branch: &str) -> Result<(), String>;
    /// `false` when a mark written once was already there.
    fn mark(&self, task_id: &str, mark: StepMark<'_>) -> Result<bool, String>;
    fn pulls(&self) -> Result<Box<dyn ConflictPulls + '_>, String>;
    /// The red rounds of the thread are spent (`bouncesSinceHuman`), so a send-back was refused for them.
    fn red_rounds_spent(&self, comments: &[Value]) -> bool;
}
