//! The checks of a pull request's head commit, read one by one and judged.
//!
//! GitHub's rollup alone turns FAILURE while other checks are still running, and
//! counts a cancelled optional check like a failed required one.

use std::collections::HashMap;

use serde::Serialize;
use serde_json::{json, Value};
use topics_server_core::js::stringify;

use super::etag::{conditional_api, list_field};
use super::js;
use super::spawn::Spawn;
use crate::ports::ci::Got;

const NAMES_PER_GROUP: usize = 10;
/// Pages of 100 read before giving up on a list.
const MAX_PAGES: usize = 10;

#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize)]
pub struct ChecksVerdict {
    /// PENDING while anything is to come, then SUCCESS, FAILURE or CANCELLED; the rollup when no check is visible.
    pub checks: Option<String>,
    /// The checks that are not green, by outcome and required or not.
    pub notes: String,
}

/// The lists as GitHub answers them.
#[derive(Clone, Debug, Default, PartialEq)]
pub struct HeadChecks {
    pub check_runs: Vec<Value>,
    pub statuses: Vec<Value>,
    pub workflow_runs: Vec<Value>,
    /// Names the base branch requires, in the order read.
    pub required: Vec<String>,
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum Outcome {
    Green,
    Running,
    Failed,
    Cancelled,
}

struct Reader<'a> {
    spawn: &'a dyn Spawn,
    cwd: &'a str,
}

impl Reader<'_> {
    /// One REST GET; a failed one is an error, so a half-read commit is never judged.
    async fn get(&self, path: &str) -> Got<String> {
        let r = conditional_api(path, self.cwd, self.spawn).await;
        if r.code != 0 {
            let said = if r.err.is_empty() { &r.out } else { &r.err };
            return Err(format!("gh api {path} exited {}: {}", r.code, js::cut(js::trim(said), 200)));
        }
        Ok(r.out)
    }

    async fn json(&self, path: &str) -> Got<Value> {
        serde_json::from_str(&self.get(path).await?).map_err(|e| e.to_string())
    }

    async fn list(&self, path: &str, field: &str) -> Got<Vec<Value>> {
        let mut all = Vec::new();
        let joint = if path.contains('?') { '&' } else { '?' };
        for page in 1..=MAX_PAGES {
            let items = list_field(&self.get(&format!("{path}{joint}per_page=100&page={page}")).await?, field)?;
            let last = items.len() < 100;
            all.extend(items);
            if last {
                return Ok(all);
            }
        }
        Err(format!("gh api {path}: more than {} items", MAX_PAGES * 100))
    }

    /// Required names from the branch rulesets and from classic branch protection.
    async fn required(&self, repo: &str, base: &str) -> Got<Vec<String>> {
        let branch = js::encode_component(base);
        let rules = self.json(&format!("repos/{repo}/rules/branches/{branch}")).await?;
        let rules = rules.as_array().ok_or("the branch rules are not a list")?;
        let mut names: Vec<String> = Vec::new();
        let mut add = |name: &Value| {
            let name = js::show(Some(name));
            if !names.contains(&name) {
                names.push(name);
            }
        };
        for rule in rules.iter().filter(|r| r["type"] == "required_status_checks") {
            rule["parameters"]["required_status_checks"].as_array().into_iter().flatten().for_each(|c| add(&c["context"]));
        }
        match self.json(&format!("repos/{repo}/branches/{branch}")).await {
            Ok(classic) => classic["protection"]["required_status_checks"]["contexts"].as_array().into_iter().flatten().for_each(&mut add),
            // A base branch deleted after the merge has no protection left to read.
            Err(e) if e.contains("HTTP 404") => {}
            Err(e) => return Err(e),
        }
        Ok(names)
    }
}

pub async fn read_head_checks(repo: &str, number: i64, spawn: &dyn Spawn, cwd: &str) -> Got<HeadChecks> {
    let reader = Reader { spawn, cwd };
    let pull = reader.json(&format!("repos/{repo}/pulls/{number}")).await?;
    let (Some(sha), Some(base)) = (pull["head"]["sha"].as_str(), pull["base"]["ref"].as_str()) else { return Err("the pull request has no head or no base".into()) };
    let commit = format!("repos/{repo}/commits/{sha}");
    Ok(HeadChecks {
        check_runs: reader.list(&format!("{commit}/check-runs"), "check_runs").await?,
        statuses: reader.list(&format!("{commit}/status"), "statuses").await?,
        workflow_runs: reader.list(&format!("repos/{repo}/actions/runs?head_sha={sha}"), "workflow_runs").await?,
        required: reader.required(repo, base).await?,
    })
}

fn outcome_of(run: &Value) -> Outcome {
    if run["status"] != "completed" {
        return Outcome::Running;
    }
    match run["conclusion"].as_str() {
        Some("success" | "neutral" | "skipped") => Outcome::Green,
        Some("cancelled") => Outcome::Cancelled,
        _ => Outcome::Failed,
    }
}

/// A head commit keeps the older runs of a check: only the latest speaks.
fn latest_runs(head: &HeadChecks) -> Vec<&Value> {
    let key = |v: Option<&Value>| v.map(stringify);
    let workflows: HashMap<Option<String>, String> =
        head.workflow_runs.iter().map(|w| (key(w.get("check_suite_id")), format!("{}:{}", js::show(w.get("workflow_id")), js::show(w.get("event"))))).collect();
    let mut order: Vec<String> = Vec::new();
    let mut latest: HashMap<String, &Value> = HashMap::new();
    for c in &head.check_runs {
        let id = stringify(&json!([c["app"]["slug"], workflows.get(&key(c["check_suite"].get("id"))), c["name"]]));
        match latest.get(&id) {
            Some(seen) if js::number_of(c.get("id")) < js::number_of(seen.get("id")) => {}
            Some(_) => drop(latest.insert(id, c)),
            None => {
                order.push(id.clone());
                latest.insert(id, c);
            }
        }
    }
    order.iter().filter_map(|id| latest.get(id).copied()).collect()
}

/// The verdict is the required checks' one; with none required, every check
/// counts. `clean` strips what a name must not carry into a chat message.
pub fn judge_checks(rollup: &str, head: &HeadChecks, clean: impl Fn(&str) -> String) -> ChecksVerdict {
    let statuses = head.statuses.iter().map(|s| {
        let outcome = match s["state"].as_str() {
            Some("success") => Outcome::Green,
            Some("pending") => Outcome::Running,
            _ => Outcome::Failed,
        };
        (js::show(s.get("context")), outcome)
    });
    let mut found: Vec<(String, Outcome)> = latest_runs(head).into_iter().map(|c| (js::show(c.get("name")), outcome_of(c))).chain(statuses).collect();
    // A required check that never reported is still awaited.
    let missing: Vec<_> = head.required.iter().filter(|name| !found.iter().any(|(n, _)| n == *name)).map(|name| (name.clone(), Outcome::Running)).collect();
    found.extend(missing);
    let seen: Vec<(String, bool, Outcome)> = found.into_iter().map(|(name, outcome)| (clean(&name), head.required.contains(&name), outcome)).collect();
    let mut notes = Vec::new();
    for (outcome, how) in [(Outcome::Failed, "failed"), (Outcome::Cancelled, "cancelled"), (Outcome::Running, "still running")] {
        for required in [true, false] {
            let names: Vec<&str> = seen.iter().filter(|c| c.2 == outcome && c.1 == required).map(|c| c.0.as_str()).collect();
            if names.is_empty() {
                continue;
            }
            let more = if names.len() > NAMES_PER_GROUP { format!(" and {} more", names.len() - NAMES_PER_GROUP) } else { String::new() };
            let shown = names[..names.len().min(NAMES_PER_GROUP)].join(", ");
            notes.push(format!("{how}, {}: {shown}{more}", if required { "required" } else { "not required" }));
        }
    }
    let any_required = seen.iter().any(|c| c.1);
    let pool = |outcome: Outcome| seen.iter().any(|c| c.2 == outcome && (c.1 || !any_required));
    let checks = if seen.is_empty() {
        rollup
    } else if seen.iter().any(|c| c.2 == Outcome::Running) {
        "PENDING"
    } else if pool(Outcome::Failed) {
        "FAILURE"
    } else if pool(Outcome::Cancelled) {
        "CANCELLED"
    } else {
        "SUCCESS"
    };
    ChecksVerdict { checks: Some(checks.into()), notes: notes.join("; ") }
}
