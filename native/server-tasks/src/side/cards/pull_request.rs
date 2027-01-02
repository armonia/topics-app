//! `server/services/card-pull-request.ts`: what GitHub says of the pull request
//! of a card's branch.

use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use topics_server_core::other_base::other_base_reason;
use std::path::Path;
use topics_server_core::work_branch;

use super::text;
use crate::ports::CardPorts;

/// The result of one command (`spawnCapped`).
#[derive(Debug, Clone, Default)]
pub struct Ran {
    pub code: i64,
    pub out: String,
    pub err: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct QueueEjection {
    pub reason: String,
    pub at: Option<String>,
    pub failed_checks: bool,
    pub earlier_failed_checks: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CardPullRequest {
    pub number: Option<i64>,
    /// `OPEN`, `CLOSED` or `MERGED`.
    pub state: String,
    pub merged_at: Option<String>,
    pub in_merge_queue: bool,
    pub merge_commit: Option<String>,
    pub into_default: Option<bool>,
    /// Name of the base branch, when the answer said it.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub base: Option<String>,
    pub head_ref_oid: Option<String>,
    pub ejected: Option<QueueEjection>,
}

/// `/failed[\s_-]*checks?/i`.
fn failed_checks(reason: &str) -> bool {
    let lower = reason.to_lowercase();
    lower.match_indices("failed").any(|(i, m)| lower[i + m.len()..].trim_start_matches(|c| text::is_js_space(c) || c == '_' || c == '-').starts_with("check"))
}

const REMOVED: &str = "RemovedFromMergeQueueEvent";

fn ejection_of(nodes: &[Value]) -> Option<QueueEjection> {
    let (last, before) = nodes.split_last()?;
    if last["__typename"] != REMOVED {
        return None;
    }
    let mut earlier = 0;
    for node in before {
        if node["__typename"] == "PullRequestCommit" || node["__typename"] == "HeadRefForcePushedEvent" {
            earlier = 0;
        } else if node["__typename"] == REMOVED && failed_checks(node["reason"].as_str().unwrap_or_default()) {
            earlier += 1;
        }
    }
    let reason = last["reason"].as_str().unwrap_or_default();
    Some(QueueEjection {
        reason: reason.into(),
        at: last["createdAt"].as_str().map(str::to_string),
        failed_checks: failed_checks(reason),
        earlier_failed_checks: earlier,
    })
}

fn filled(v: &Value) -> Option<String> {
    v.as_str().map(text::trim).filter(|s| !s.is_empty()).map(str::to_string)
}

pub fn parse_card_pull_request(raw: &Value, default_branch: Option<&str>) -> Option<CardPullRequest> {
    let state = match raw["state"].as_str()? {
        s @ ("MERGED" | "CLOSED") => s,
        _ => "OPEN",
    };
    let queued = !raw["mergeQueueEntry"].is_null();
    let base = raw["baseRefName"].as_str().filter(|s| !s.is_empty());
    Some(CardPullRequest {
        number: raw["number"].as_i64(),
        state: state.into(),
        merged_at: raw["mergedAt"].as_str().map(str::to_string),
        in_merge_queue: state == "OPEN" && queued,
        merge_commit: filled(&raw["mergeCommit"]["oid"]),
        into_default: base.zip(default_branch.filter(|d| !d.is_empty())).map(|(b, d)| b == d),
        base: base.map(str::to_string),
        head_ref_oid: filled(&raw["headRefOid"]),
        ejected: (state == "OPEN" && !queued).then(|| raw["timelineItems"]["nodes"].as_array().and_then(|n| ejection_of(n))).flatten(),
    })
}

/// What a read of the pull request answers: `Err` when GitHub could not be asked.
pub type PullRequestRead = Result<Option<CardPullRequest>, String>;

pub fn queued_on_github(pr: &PullRequestRead) -> bool {
    matches!(pr, Ok(Some(p)) if p.in_merge_queue)
}

pub fn merged_on_github(pr: &PullRequestRead) -> bool {
    matches!(pr, Ok(Some(p)) if p.state == "MERGED" && p.into_default != Some(false) && p.merge_commit.is_some())
}

#[derive(Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct Rearm {
    pub approved_at: Option<String>,
    pub forced_at: Option<String>,
}

fn waiting(reason: String) -> Value {
    json!({ "code": "pull-request-waiting-ci", "reason": reason })
}

/// What a hold does about a pull request the queue threw out.
pub trait QueueReturn {
    fn enqueue_pull_request(&self, number: i64, head: &str) -> Result<String, String>;
    /// Repository slug, ejection evidence and `decideEjection` of the landing.
    fn queue_ejection(&self, request: Value) -> Value;
}

impl QueueReturn for &dyn CardPorts {
    fn enqueue_pull_request(&self, number: i64, head: &str) -> Result<String, String> {
        CardPorts::enqueue_pull_request(*self, number, head)
    }
    fn queue_ejection(&self, request: Value) -> Value {
        CardPorts::queue_ejection(*self, request)
    }
}

/// What the read of a branch's pull request asks of the server.
pub trait PullRequestSource {
    /// `owner/name` of the repository at `cwd`.
    fn github_repo(&self, cwd: &str) -> Result<String, String>;
    fn run_command(&self, argv: &[String], cwd: &str) -> Ran;
}

impl PullRequestSource for &dyn CardPorts {
    fn github_repo(&self, cwd: &str) -> Result<String, String> {
        CardPorts::github_repo(*self, cwd)
    }
    fn run_command(&self, argv: &[String], cwd: &str) -> Ran {
        CardPorts::run_command(*self, argv, cwd)
    }
}

/// `None` when the queue has nothing to say about this branch. `rearm` allows
/// the board to put the pull request back once.
pub fn merge_queue_hold(ports: &dyn QueueReturn, pr: &PullRequestRead, repo_path: &str, branch: &str, local_tip: Option<&str>, rearm: Option<&Rearm>) -> Option<Value> {
    let pr = pr.as_ref().ok()?.as_ref()?;
    let number = pr.number.filter(|n| *n != 0);
    // Before the queue: a base that is not the default branch stops the land, queued there or not.
    if pr.into_default == Some(false) && pr.state != "CLOSED" {
        return Some(json!({ "code": "pull-request-land-failed", "reason": other_base_reason(number, pr.base.as_deref(), pr.state == "MERGED") }));
    }
    if pr.in_merge_queue {
        let which = number.map_or_else(|| format!("di '{branch}'"), |n| format!("#{n}"));
        return Some(waiting(format!("PR {which} nella merge queue di GitHub: decide il gruppo di merge. Niente riallineamento, niente push e nessun cancello locale finché è in coda"))); // allow-italian: board comment
    }
    let ejected = pr.ejected.as_ref()?;
    let number = number?;
    let head = pr.head_ref_oid.as_deref().filter(|h| !h.is_empty())?;
    if local_tip != Some(head) {
        return None;
    }
    let at = ejected.at.as_deref().and_then(text::date_ms);
    let after = |stamp: Option<&str>| matches!((at, stamp.and_then(text::date_ms)), (Some(at), Some(stamp)) if stamp > at);
    let forced = after(rearm.and_then(|r| r.forced_at.as_deref()));
    if !ejected.failed_checks || forced {
        let why = if ejected.reason.is_empty() { "motivo non detto" } else { &ejected.reason }; // allow-italian: board comment
        if rearm.is_some_and(|r| forced || after(r.approved_at.as_deref())) {
            return Some(match ports.enqueue_pull_request(number, head) {
                Ok(_) => json!({
                    "code": "pull-request-waiting-ci",
                    "reason": format!("PR #{number} rimessa nella merge queue dopo l'approvazione: decide il gruppo di merge"), // allow-italian: board comment
                    "note": format!("La PR #{number} era uscita dalla merge queue ({why}) prima dell'approvazione: rimessa in coda sulla stessa testa, una sola volta."), // allow-italian: board comment
                }),
                Err(error) => waiting(format!("PR #{number} uscita dalla merge queue ({why}) prima dell'approvazione, ma non riesco a rimetterla in coda: {}", text::head(&error, 200))), // allow-italian: board comment
            });
        }
        return Some(waiting(format!("PR #{number} uscita dalla merge queue ({why}) sullo stesso commit del ramo: niente riallineamento, push né riarmo da parte della board"))); // allow-italian: board comment
    }
    Some(ports.queue_ejection(json!({
        "repoPath": repo_path, "branch": branch, "number": number, "head": head, "ejectedAt": ejected.at,
        "earlierRed": ejected.earlier_failed_checks > 0, "retry": rearm.is_some(),
    })))
    .filter(|v| !v.is_null())
}

const QUERY: &str = "query($o:String!,$n:String!,$b:String!){repository(owner:$o,name:$n){defaultBranchRef{name} pullRequests(headRefName:$b,first:1,orderBy:{field:CREATED_AT,direction:DESC}){nodes{number state mergedAt baseRefName headRefOid mergeQueueEntry{state position} mergeCommit{oid} timelineItems(last:20,itemTypes:[ADDED_TO_MERGE_QUEUE_EVENT,REMOVED_FROM_MERGE_QUEUE_EVENT,HEAD_REF_FORCE_PUSHED_EVENT,PULL_REQUEST_COMMIT]){nodes{__typename ... on RemovedFromMergeQueueEvent{reason createdAt}}}}}}}";

pub fn read_card_pull_request(ports: &dyn PullRequestSource, cwd: &str, branch: &str) -> PullRequestRead {
    let name = text::trim(branch.strip_prefix("origin/").unwrap_or(branch));
    if name.is_empty() {
        return Ok(None);
    }
    let slug = ports.github_repo(cwd)?;
    let mut parts = slug.split('/');
    let (owner, repo) = (parts.next().unwrap_or_default(), parts.next().unwrap_or("undefined"));
    let argv: Vec<String> = ["gh", "api", "graphql", "-f", &format!("query={QUERY}"), "-f", &format!("o={owner}"), "-f", &format!("n={repo}"), "-f", &format!("b={name}")]
        .map(String::from)
        .into();
    let r = ports.run_command(&argv, cwd);
    if r.code != 0 {
        let said = if r.err.is_empty() { &r.out } else { &r.err };
        return Err(format!("gh api graphql exited {}: {}", r.code, text::head(text::trim(said), 300)));
    }
    // The text after "unreadable answer" is the parser's own, in Bun and here.
    let parsed: Value = serde_json::from_str(&r.out).map_err(|e| format!("gh api graphql: unreadable answer ({e})"))?;
    let repository = &parsed["data"]["repository"];
    let Some(nodes) = repository["pullRequests"]["nodes"].as_array() else { return Err("gh api graphql: no pull requests in the answer".into()) };
    Ok(nodes.first().and_then(|n| parse_card_pull_request(n, work_branch::pull_request_base(Path::new(cwd), repository["defaultBranchRef"]["name"].as_str()).as_deref())))
}

/// `createPublishCardBranch`: the refusal of a publication, if any.
pub fn publish_card_branch(ports: &dyn CardPorts, svc: &dyn super::CardService, card: Option<&crate::api::Task>, task_id: &str) -> Option<String> {
    let target = ports.delivery_ref(task_id);
    let card = card?;
    let value = serde_json::to_value(card).unwrap_or(Value::Null);
    if ports.published_by_origin(&value) {
        return None;
    }
    let filled = |v: &Option<String>| v.as_deref().is_some_and(|s| !s.is_empty());
    let Some((repo_path, branch)) = target else {
        return (filled(&card.delivery_commit) || filled(&card.delivery_branch)).then(|| {
            "the branch of this delivery cannot be found in any checkout: publish the work under the card's own branch name, THEN set status='review'".to_string()
        });
    };
    let mode = ports.publish_mode_of(&repo_path).unwrap_or_else(|| "github".into());
    let outcome = ports.publish_delivery_branch(json!({
        "repoPath": repo_path, "branch": branch, "mode": mode, "commit": card.delivery_commit, "taskId": task_id,
    }));
    if let Some(url) = outcome["prUrl"].as_str().filter(|u| !u.is_empty()) {
        // The link is a courtesy: the branch is published.
        let _ = svc.add_comment(&crate::api::AddCommentArgs {
            task_id: task_id.into(),
            author: "system".into(),
            kind: Some("service".into()),
            replaces: Some("Pull request:".into()),
            content: format!("Pull request: {url}"),
            ..Default::default()
        });
    }
    outcome["refusal"].as_str().map(str::to_string)
}
