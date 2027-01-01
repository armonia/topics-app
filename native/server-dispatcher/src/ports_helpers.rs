//! What the self-contained helpers need from the card store, the host and the
//! slices of other owners. Only the functions they use.

use std::future::Future;
use std::pin::Pin;

use serde::{Deserialize, Serialize};
use serde_json::Value;

use crate::api::Task;

pub type BoxFut<'a, T> = Pin<Box<dyn Future<Output = T> + Send + 'a>>;

/// The clock, language and prompt functions the support helpers read.
pub trait SupportHost: Send + Sync {
    /// `deviceTimeZone()`, `dayOf(now)`, `clockHM(now)`.
    fn user_clock(&self, now_ms: i64) -> (String, String, String);
    /// `resolveOutputLanguage()`.
    fn output_language(&self) -> String;
    /// `languageDirective(lang)`; `None` = the global preference.
    fn language_directive(&self, lang: Option<&str>) -> String;
}

/// `shared/free-models.ts` and `taskModelValue`.
pub trait FreeRules: Send + Sync {
    fn is_free_auto_selection(&self, value: Option<&str>) -> bool;
    fn is_free_task_model(&self, value: Option<&str>) -> bool;
    fn count_free_gate_rejections(&self, comments: &[Value]) -> u32;
    /// `freeRouteVerdict`: `(free, reason)`.
    fn free_route_verdict(&self, project_id: &str, board_path: Option<&str>, text: &str, description: Option<&str>, gate_rejections: u32) -> (bool, String);
    fn task_model_value(&self, provider: &str, model: &str) -> String;
    /// `Err` when the runtime cannot run that value right now.
    fn resolve_provider(&self, value: &str) -> Result<(), String>;
}

/// What the delegated deadline needs while a turn runs.
pub trait DelegatedHost: Send + Sync {
    /// `Date.now()` as the caller's clock gives it.
    fn clock(&self) -> i64;
    /// A person is being asked on this session right now.
    fn is_human_hold(&self, session_key: &str) -> bool;
    /// `false` = this dispatcher has no way to abort a turn.
    fn can_abort_turn(&self) -> bool;
    fn abort_turn(&self, session_key: String, cause: &'static str) -> BoxFut<'static, ()>;
}

/// The two caps and the spend of the last 24 hours.
pub trait SpendStore: Send + Sync {
    /// `(per_task_cents, per_day_cents)`.
    fn get_spend_caps(&self) -> Result<(f64, f64), String>;
    fn spent_24h_cents(&self) -> Result<f64, String>;
    fn clears_at_ms(&self, cap_cents: f64) -> Result<Option<i64>, String>;
    /// The tokens behind that spend, said when the rate is missing.
    fn tokens_24h(&self) -> Option<f64>;
    /// Points of an account's week per dollar of list price; `None` = not measured.
    fn points_per_usd(&self) -> Option<f64>;
    fn log(&self, message: &str);
}

/// Token counts handed to the price list, already split in disjoint shares.
#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CostParts {
    pub model: String,
    pub fresh_input_tokens: f64,
    pub output_tokens: f64,
    pub cache_creation_tokens: f64,
    #[serde(rename = "cacheCreation1hTokens")]
    pub cache_creation_1h_tokens: f64,
    pub cache_read_tokens: f64,
}

/// `usage/pricing.ts` and `shared/token-cost.ts`.
pub trait Pricing: Send + Sync {
    /// `modelPrice(model)` is defined.
    fn has_price(&self, model: &str) -> bool;
    /// `calculateCostWithCache`, in dollars.
    fn cost_with_cache(&self, parts: &CostParts) -> f64;
    /// `costTokens`.
    fn cost_tokens(&self, billable: f64, cache_read: f64) -> f64;
}

/// Exit code and output of a git command; `code` -1 = it could not run.
#[derive(Debug, Clone)]
pub struct GitOutput {
    pub code: i32,
    pub out: String,
}

/// The git questions of the resume probe. The implementer takes the GitHub gate
/// for calls that reach GitHub (a refusal is `code` -1 with its message), sets
/// `GIT_TERMINAL_PROMPT=0` and bounds the run.
pub trait ResumeGit: Send + Sync {
    /// `timeout_ms` `None` = the query default.
    fn git<'a>(&'a self, cwd: &'a str, args: &'a [&'a str], timeout_ms: Option<u64>) -> BoxFut<'a, GitOutput>;
}

/// A row of the attempt history, only the fields the carry-over reads.
#[derive(Debug, Clone, Default, Deserialize, Serialize)]
#[serde(rename_all = "camelCase", default)]
pub struct Attempt {
    pub idx: i64,
    pub state: String,
    pub worktree_id: Option<String>,
    pub branch: Option<String>,
    pub topic_id: Option<String>,
}

/// Where a new attempt's worktree comes from.
pub trait CarryHost: Send + Sync {
    /// Empty when there is no attempt store.
    fn attempts(&self, task_id: &str) -> Result<Vec<Attempt>, String>;
    fn create_worktree<'a>(&'a self, project_store_id: &'a str, base_branch: Option<&'a str>, published_only: bool) -> BoxFut<'a, Result<String, String>>;
    fn worktree_branch(&self, worktree_id: &str) -> Result<Option<String>, String>;
    fn has_resume_probe(&self) -> bool;
    fn resume_probe<'a>(
        &'a self,
        project_store_id: &'a str,
        worktree_id: &'a str,
        branch: &'a str,
        base_branch: &'a str,
    ) -> BoxFut<'a, Result<Option<crate::carryover::ResumeFacts>, String>>;
    fn has_revive_worktree(&self) -> bool;
    /// `(worktree_id, merge_conflict)`.
    fn revive_worktree<'a>(&'a self, project_store_id: &'a str, branch: &'a str, base_branch: &'a str) -> BoxFut<'a, Result<(String, Vec<String>), String>>;
    fn log(&self, message: &str, error: Option<&str>);
}

/// The card store, red-bounce, overflow and machine functions an empty node run needs.
pub trait EmptyRunHost: Send + Sync {
    /// `svc.get(id)?.comments ?? []`.
    fn comments(&self, task_id: &str) -> Result<Vec<Value>, String>;
    /// `releaseAndEmit({ taskId, requeue: true, rollbackAttempt: true })`.
    fn release_and_requeue(&self, task_id: &str) -> Result<(), String>;
    fn emit(&self, task: &Task);
    /// `svc.update({ taskId, actor, by: "dispatcher", patch })`.
    fn update(&self, task_id: &str, actor: &str, patch: Value) -> Result<Task, String>;
    /// `svc.addComment({ taskId, author: "system", kind: "service", content })`.
    fn add_service_comment(&self, task_id: &str, content: &str) -> Result<(), String>;
    /// `svc.settleLanded({ taskId, by: "system", reason })`.
    fn settle_landed(&self, task_id: &str, reason: &str) -> Result<Option<Task>, String>;
    fn log(&self, message: &str, error: Option<&str>);
    fn is_thread_speech(&self, comment: &Value) -> bool;
    /// `pendingQuestionComment(comments)` found one.
    fn has_pending_question(&self, comments: &[Value]) -> bool;
    fn reopened_by_main_red(&self, comments: &[Value]) -> bool;
    fn names_mac_only_paths(&self, text: Option<&str>, description: Option<&str>) -> bool;
    /// `missingCapabilities(capabilities, reported)` is not empty; `capabilities` null = never reported.
    fn lacks_capabilities(&self, capabilities: &Value, reported: &[String]) -> bool;
    fn name_of(&self, machine_id: &str) -> Option<String>;
    /// `deliveryLanded` and `repoPathOfTask`: `None` when the dependency is absent or has no answer.
    fn has_delivery_landed(&self) -> bool;
    fn delivery_landed<'a>(&'a self, repo_path: &'a str, commit: &'a str) -> BoxFut<'a, Result<Option<bool>, String>>;
    fn repo_path_of_task(&self, task_id: &str) -> Option<String>;
    /// Absent dependency = `Ok(true)`.
    fn main_is_red<'a>(&'a self, repo_path: &'a str) -> BoxFut<'a, Result<bool, String>>;
    fn now_ms(&self) -> i64;
}
