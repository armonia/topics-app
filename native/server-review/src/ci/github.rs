//! The GitHub shapes the CI readers look at, and the port of every git and gh
//! call the group makes.

use async_trait::async_trait;
use serde::{Deserialize, Serialize};
use serde_json::Value;

use super::js;
use crate::ports::ci::Got;

/// A listed workflow run. A field GitHub did not send is empty.
#[derive(Clone, Debug, Default, PartialEq, Serialize)]
pub struct GithubRun {
    pub id: i64,
    pub head_sha: String,
    pub event: String,
    pub path: String,
    pub status: String,
    pub conclusion: Option<String>,
    pub html_url: String,
    /// `NaN` when it is absent or not a number.
    #[serde(skip_serializing_if = "is_nan")]
    pub run_attempt: f64,
}

fn is_nan(n: &f64) -> bool {
    n.is_nan()
}

#[derive(Clone, Debug, Default, PartialEq, Serialize)]
pub struct GithubStep {
    pub name: String,
    pub status: String,
    pub conclusion: Option<String>,
}

#[derive(Clone, Debug, Default, PartialEq, Serialize)]
pub struct GithubJob {
    pub id: i64,
    pub name: String,
    pub status: String,
    pub conclusion: Option<String>,
    pub steps: Vec<GithubStep>,
}

fn text(value: &Value, field: &str) -> String {
    value.get(field).and_then(Value::as_str).unwrap_or_default().to_string()
}

fn filled(value: &Value, field: &str) -> Option<String> {
    value.get(field).and_then(Value::as_str).map(str::to_string)
}

fn int(value: &Value, field: &str) -> i64 {
    value.get(field).and_then(Value::as_f64).unwrap_or_default() as i64
}

fn list<T: for<'a> From<&'a Value>>(value: &Value, field: &str) -> Vec<T> {
    value.get(field).and_then(Value::as_array).map(|items| items.iter().map(T::from).collect()).unwrap_or_default()
}

impl From<&Value> for GithubRun {
    fn from(v: &Value) -> Self {
        Self {
            id: int(v, "id"),
            head_sha: text(v, "head_sha"),
            event: text(v, "event"),
            path: text(v, "path"),
            status: text(v, "status"),
            conclusion: filled(v, "conclusion"),
            html_url: text(v, "html_url"),
            run_attempt: js::number_of(v.get("run_attempt")),
        }
    }
}

impl From<&Value> for GithubStep {
    fn from(v: &Value) -> Self {
        Self { name: text(v, "name"), status: text(v, "status"), conclusion: filled(v, "conclusion") }
    }
}

impl From<&Value> for GithubJob {
    fn from(v: &Value) -> Self {
        Self { id: int(v, "id"), name: text(v, "name"), status: text(v, "status"), conclusion: filled(v, "conclusion"), steps: list(v, "steps") }
    }
}

#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct PullRequestRef {
    pub number: i64,
    pub url: String,
    /// The commit it points at, when the lookup asked for it.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub head_ref_oid: Option<String>,
    /// The tip of its base branch, when the lookup asked for it.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub base_ref_oid: Option<String>,
}

#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct OpenPullRequest {
    #[serde(flatten)]
    pub pr: PullRequestRef,
    pub head_ref_name: String,
    pub title: String,
    pub is_draft: Option<bool>,
}

#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PullRequestState {
    pub is_draft: bool,
    pub merged: bool,
    pub merge_commit: Option<String>,
    /// Some check has not concluded yet.
    pub checks_pending: bool,
    /// Every counted check passed and there is at least one.
    pub checks_green: bool,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
pub enum Pushed {
    #[serde(rename = "pushed")]
    Done,
    #[serde(rename = "non-fast-forward")]
    NonFastForward,
}

/// Every git and gh call of the CI wait and of the land. A call never panics and
/// never hangs: it answers its error.
///
/// The questions about the merge queue live with the land, built on [`super::spawn::Gh`].
#[async_trait]
pub trait GithubPort: Send + Sync {
    async fn own_commits(&self, cwd: &str, sha: &str, base: &str) -> Got<i64>;
    async fn branch(&self, cwd: &str) -> Got<String>;
    async fn repo(&self, cwd: &str) -> Got<String>;
    async fn push(&self, cwd: &str, sha: &str, branch: &str, lease: Option<&str>) -> Got<Pushed>;
    async fn remote_head(&self, cwd: &str, branch: &str) -> Got<Option<String>>;
    async fn in_reflog(&self, cwd: &str, branch: &str, sha: &str) -> Got<bool>;
    /// `sha` is an ancestor of `of` in this checkout. A failed read is an error, never `false`.
    async fn contains(&self, cwd: &str, sha: &str, of: &str) -> Got<bool>;
    async fn open_pull_request(&self, cwd: &str, repo: &str, branch: &str) -> Got<Option<PullRequestRef>>;
    async fn draft_pull_request(&self, cwd: &str, repo: &str, branch: &str, title: &str, body: &str) -> Got<PullRequestRef>;
    async fn close_pull_request(&self, cwd: &str, repo: &str, pr: i64, comment: &str) -> Got<()>;
    /// Moves the request for new reference screenshots from the card's earlier
    /// pull requests to `pr`. `true` = carried.
    async fn carry_screenshot_label(&self, _cwd: &str, _repo: &str, _tag: &str, _pr: i64) -> Got<bool> {
        Ok(false)
    }
    async fn set_pull_request_title(&self, cwd: &str, repo: &str, pr: i64, title: &str) -> Got<()>;
    async fn mark_ready(&self, cwd: &str, repo: &str, pr: i64) -> Got<()>;
    /// GitHub's auto-merge, with a merge commit; behind a queue its method and words are the queue's.
    async fn enable_auto_merge(&self, cwd: &str, repo: &str, pr: i64, subject: &str, queue: bool) -> Got<()>;
    async fn disable_auto_merge(&self, cwd: &str, repo: &str, pr: i64) -> Got<()>;
    async fn pull_request_state(&self, cwd: &str, repo: &str, pr: i64) -> Got<PullRequestState>;
    /// `true` = deleted, `false` = it was already gone.
    async fn delete_remote_branch(&self, cwd: &str, branch: &str) -> Got<bool>;
    async fn runs(&self, repo: &str, sha: &str) -> Got<Vec<GithubRun>>;
    async fn jobs(&self, repo: &str, run_id: i64) -> Got<Vec<GithubJob>>;
    async fn merge_state(&self, repo: &str, pr: i64) -> Got<String>;
    async fn rerun(&self, repo: &str, run_id: i64) -> Got<()>;
    async fn open_pull_requests(&self, cwd: &str, repo: &str) -> Got<Vec<OpenPullRequest>>;
    async fn branch_runs(&self, repo: &str, branch: &str) -> Got<Vec<GithubRun>>;
    /// Many cancellations as one bulk operation; one answer per id.
    async fn cancel_runs(&self, repo: &str, run_ids: &[i64]) -> Vec<Got<()>>;
    /// The log of one job; an error when it cannot be read.
    async fn failed_log(&self, repo: &str, job_id: i64) -> Got<String>;
}
