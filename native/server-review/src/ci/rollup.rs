//! The checks of a pull request or a commit as GitHub sums them up now.

use serde::Serialize;
use serde_json::Value;

use super::js;
use super::spawn::{argv, Spawn, CALL_TIMEOUT_MS};

/// The CURRENT checks of a card's pull request.
#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(tag = "kind", rename_all = "lowercase")]
pub enum PrChecksNow {
    Green { head: Option<String> },
    Red { head: Option<String>, name: String },
    /// No pull request, GitHub silent, checks running or cancelled: nothing to trust.
    Unknown,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(tag = "kind", rename_all = "lowercase")]
pub enum Rollup {
    Green,
    Red { name: String },
    Unknown,
}

/// Any red names itself, all done and ok is green, the rest is unknown.
pub fn judge_rollup(rollup: &[Value]) -> Rollup {
    let there = |c: &Value, field: &str| c.get(field).filter(|v| !v.is_null()).map(|v| js::show(Some(v)));
    let verdict = |c: &Value| there(c, "conclusion").or_else(|| there(c, "state")).unwrap_or_default().to_uppercase();
    if rollup.is_empty() {
        return Rollup::Unknown;
    }
    if let Some(red) = rollup.iter().find(|c| matches!(verdict(c).as_str(), "FAILURE" | "TIMED_OUT" | "STARTUP_FAILURE" | "ACTION_REQUIRED" | "ERROR")) {
        return Rollup::Red { name: there(red, "name").or_else(|| there(red, "context")).unwrap_or_else(|| "check".into()) };
    }
    let done = |c: &Value| there(c, "status").filter(|s| !s.is_empty()).is_none_or(|s| s == "COMPLETED");
    if rollup.iter().all(|c| done(c) && matches!(verdict(c).as_str(), "SUCCESS" | "NEUTRAL" | "SKIPPED")) {
        Rollup::Green
    } else {
        Rollup::Unknown
    }
}

/// Reads the pull request of `branch`; a failure to read is `Unknown`, never a verdict.
pub async fn read_pr_checks_now(cwd: &str, branch: &str, run: &dyn Spawn) -> PrChecksNow {
    let got = run.run(&argv(&["gh", "pr", "view", branch, "--json", "headRefOid,statusCheckRollup"]), cwd, CALL_TIMEOUT_MS).await;
    let Some(parsed) = (got.code == 0).then(|| serde_json::from_str::<Value>(&got.out).ok()).flatten() else { return PrChecksNow::Unknown };
    let head = parsed["headRefOid"].as_str().map(str::to_string);
    match judge_rollup(parsed["statusCheckRollup"].as_array().map(Vec::as_slice).unwrap_or_default()) {
        Rollup::Green => PrChecksNow::Green { head },
        Rollup::Red { name } => PrChecksNow::Red { head, name },
        Rollup::Unknown => PrChecksNow::Unknown,
    }
}

/// Did the latest CI run of a commit complete with success?
pub async fn commit_ci_green(run: &dyn Spawn, cwd: &str, commit: &str) -> bool {
    if cwd.is_empty() {
        return false;
    }
    let query = r#".[0] | [.status, .conclusion] | join(":")"#;
    let r = run.run(&argv(&["gh", "run", "list", "--commit", commit, "--workflow", "ci.yml", "--limit", "1", "--json", "status,conclusion", "-q", query]), cwd, CALL_TIMEOUT_MS).await;
    r.code == 0 && js::trim(&r.out) == "completed:success"
}

/// The id of the latest ci.yml run of `commit`, as `gh` prints it.
pub(super) async fn latest_run_id(run: &dyn Spawn, cwd: &str, commit: &str) -> Option<String> {
    let words = ["gh", "run", "list", "--commit", commit, "--workflow", "ci.yml", "--limit", "1", "--json", "databaseId", "-q", ".[0].databaseId"];
    let r = run.run(&argv(&words), cwd, CALL_TIMEOUT_MS).await;
    Some(js::trim(&r.out).to_string()).filter(|id| r.code == 0 && !id.is_empty())
}

/// Asks for the failed jobs of `commit` again (`rerunFailed` of the integration
/// measure). `false`: could not ask.
pub async fn rerun_failed(run: &dyn Spawn, cwd: &str, commit: &str) -> bool {
    match latest_run_id(run, cwd, commit).await {
        Some(id) => run.run(&argv(&["gh", "run", "rerun", &id, "--failed"]), cwd, CALL_TIMEOUT_MS).await.code == 0,
        None => false,
    }
}
