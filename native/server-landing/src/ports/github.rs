//! What the GitHub and queue modules need from the pull request reader
//! (`ci-evidence.ts`), the card service and the chat: other cards own them.

use serde::{Deserialize, Serialize};
use serde_json::Value;

use super::Got;

fn nullable<'de, D: serde::Deserializer<'de>, T: Default + Deserialize<'de>>(
    input: D,
) -> Result<T, D::Error> {
    Ok(Option::<T>::deserialize(input)?.unwrap_or_default())
}

#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(default)]
pub struct GithubStep {
    #[serde(deserialize_with = "nullable")]
    pub name: String,
    #[serde(deserialize_with = "nullable")]
    pub status: String,
    pub conclusion: Option<String>,
}

#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(default)]
pub struct GithubJob {
    pub id: u64,
    #[serde(deserialize_with = "nullable")]
    pub name: String,
    #[serde(deserialize_with = "nullable")]
    pub status: String,
    pub conclusion: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub html_url: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub steps: Option<Vec<GithubStep>>,
}

/// Is `main` behind GitHub's merge queue. `Unknown` is never `Off`.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum QueueMode {
    On,
    Off,
    Unknown,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "UPPERCASE")]
pub enum PullState {
    Open,
    Merged,
    Closed,
}

/// The latest pull request of a branch and what the queue did with it.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct QueuedPullRequest {
    pub number: u64,
    pub state: PullState,
    pub merge_commit: Option<String>,
    pub head_ref_oid: Option<String>,
    /// Auto-merge on, or already in the queue.
    pub armed: bool,
    /// The last thing that happened to it is a removal from the queue.
    pub dequeued: bool,
    /// Removals since the last push of the head.
    #[serde(default)]
    pub dequeues: usize,
    /// The base is the default branch; `None` when the answer did not say.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub into_default: Option<bool>,
    /// Name of the base branch, when the answer said it.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub base: Option<String>,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RequeueFacts {
    pub id: String,
    pub head_ref_oid: Option<String>,
    /// `MERGEABLE`, `CONFLICTING` or `UNKNOWN`.
    pub mergeable: String,
    /// Required checks concluded red on the head.
    pub required_red: Vec<String>,
}

/// The completed `merge_group` runs of a pull request's latest group.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct MergeGroupRun {
    pub url: String,
    pub sha: String,
    pub jobs: Vec<GithubJob>,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct OpenPull {
    pub number: u64,
    #[serde(default)]
    pub head_ref_oid: Option<String>,
    #[serde(default)]
    pub base_ref_oid: Option<String>,
}

#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PullStatus {
    pub is_draft: bool,
    pub merged: bool,
    pub merge_commit: Option<String>,
    #[serde(default)]
    pub checks_pending: bool,
    #[serde(default)]
    pub checks_green: bool,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Pushed {
    Pushed,
    NonFastForward,
}

/// The part of `githubPort()` (`ci-evidence.ts`) that lands and publishes.
pub trait GithubPulls: Send + Sync {
    /// `owner/name` of the checkout's origin.
    fn repo(&self, cwd: &str) -> Got<String>;
    fn push(&self, cwd: &str, sha: &str, branch: &str, lease: Option<&str>) -> Got<Pushed>;
    fn remote_head(&self, cwd: &str, branch: &str) -> Got<Option<String>>;
    /// Is `sha` an ancestor of `of` in this checkout.
    fn contains(&self, cwd: &str, sha: &str, of: &str) -> Got<bool>;
    fn open_pull_request(&self, cwd: &str, repo: &str, branch: &str) -> Got<Option<OpenPull>>;
    /// Opens a draft, or gives back the one already open. The answer is its number.
    fn draft_pull_request(
        &self,
        cwd: &str,
        repo: &str,
        branch: &str,
        title: &str,
        body: &str,
    ) -> Got<u64>;
    fn mark_ready(&self, cwd: &str, repo: &str, pr: u64) -> Got<()>;
    /// `queue`: the method and the message are the queue's.
    fn enable_auto_merge(
        &self,
        cwd: &str,
        repo: &str,
        pr: u64,
        subject: &str,
        queue: bool,
    ) -> Got<()>;
    fn disable_auto_merge(&self, cwd: &str, repo: &str, pr: u64) -> Got<()>;
    fn pull_request_state(&self, cwd: &str, repo: &str, pr: u64) -> Got<PullStatus>;
}

/// `isPlainBranchName` (`branch-on-origin.ts`) and `repoFromRemote` (`ci-evidence.ts`).
pub trait GitNames: Send + Sync {
    /// Safe to hand to git as an argument.
    fn is_plain_branch_name(&self, name: &str) -> bool;
    fn repo_from_remote(&self, url: &str) -> Option<String>;
}

/// The persisted answers about the merge queue: `readJsonStateFile` and
/// `writeFileAtomic` on `<state dir>/.state/merge-queue.json`.
pub trait QueueStateFile: Send + Sync {
    fn read(&self) -> Result<Option<Value>, String>;
    fn write(&self, json: &str) -> Result<(), String>;
}

/// A card as the card service answers it (`Task` of Bun, camelCase).
#[derive(Clone, Debug, PartialEq)]
pub struct Card(pub Value);

impl Card {
    /// A text field, `None` when it is missing or null.
    pub fn text(&self, field: &str) -> Option<&str> {
        self.0.get(field).and_then(Value::as_str)
    }

    /// The id, empty when the service sent none.
    pub fn id(&self) -> &str {
        self.text("id").unwrap_or("")
    }

    pub fn project_id(&self) -> &str {
        self.text("projectId").unwrap_or("")
    }

    /// `if (card.<field>)` of JavaScript.
    pub fn truthy(&self, field: &str) -> bool {
        match self.0.get(field) {
            None | Some(Value::Null) => false,
            Some(Value::Bool(b)) => *b,
            Some(Value::Number(n)) => n.as_f64().is_some_and(|n| n != 0.0),
            Some(Value::String(s)) => !s.is_empty(),
            Some(_) => true,
        }
    }
}

/// `svc.addComment` of the card service.
#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CardNote<'a> {
    pub task_id: &'a str,
    pub author: &'a str,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub kind: Option<&'a str>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub project_id: Option<&'a str>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub origin: Option<&'a str>,
    pub content: &'a str,
}

/// The card service. `tasks` and its comments are written there, never here.
pub trait Cards: Send + Sync {
    /// `svc.get(id, { projectId })?.task`.
    fn card(&self, task_id: &str, project_id: Option<&str>) -> Option<Card>;
    fn add_comment(&self, comment: &CardNote<'_>) -> Result<(), String>;
    /// `broadcastToAll({ type: "task:updated", projectId, task })`.
    fn publish(&self, project_id: &str, card: &Card);
}

/// What the approval's queue gate asks around it.
pub trait ApprovalBoard: Send + Sync {
    /// `landedOnMain` of `routes/tasks-ci-phase.ts`.
    fn landed_on_main(&self, card: &Card) -> bool;
    fn repo_path(&self, project_id: &str) -> Option<String>;
    /// `recordPathEvent(db, taskId, "approved_over_red")` of `landing-path.ts`.
    fn mark_approved_over_red(&self, task_id: &str);
}

/// What a person's ok in a chat asks around it.
pub trait ChatBoards: Send + Sync {
    /// The full id a short reference means, or the reference itself (`resolveTaskIdRef`).
    fn full_id(&self, reference: &str, board: Option<&str>) -> String;
    fn board_of_session(&self, session_key: &str) -> Option<String>;
}

/// The two writes that give a stuck land back to a person (`tasks.ts`).
pub trait LandIntent: Send + Sync {
    /// `svc.setLandIntent({ taskId, who: null })`.
    fn clear_land_intent(&self, task_id: &str) -> Result<(), String>;
    /// `svc.update(...)` by the system with `humanAsk`; the card as it is now.
    fn ask_person(&self, project_id: &str, task_id: &str, human_ask: &str) -> Result<Card, String>;
}
