//! What the land asks GitHub about the merge queue, and how it reads the answers.
//! Never `gh pr merge`.

use std::sync::Arc;

use serde::de::DeserializeOwned;
use serde::Deserialize;
use serde_json::Value;

use super::gh::call;
use super::merge_group_verdict::log_tail;
use super::merge_queue::MergeQueue;
use super::text::{json_error, nullable};
use crate::ports::{
    GithubJob, Got, MergeGroupRun, PullState, QueueMode, QueuedPullRequest, RequeueFacts, Runner,
};

pub const QUEUE_STATE_QUERY: &str = "query($o:String!,$n:String!,$b:String!){repository(owner:$o,name:$n){defaultBranchRef{name} pullRequests(headRefName:$b,first:1,orderBy:{field:CREATED_AT,direction:DESC}){nodes{number state baseRefName headRefOid mergeCommit{oid} autoMergeRequest{enabledAt} mergeQueueEntry{state} timelineItems(last:50,itemTypes:[ADDED_TO_MERGE_QUEUE_EVENT,REMOVED_FROM_MERGE_QUEUE_EVENT,HEAD_REF_FORCE_PUSHED_EVENT,PULL_REQUEST_COMMIT]){nodes{__typename}}}}}}";

pub const REQUEUE_STATE_QUERY: &str = "query($o:String!,$n:String!,$p:Int!){repository(owner:$o,name:$n){pullRequest(number:$p){id headRefOid mergeable commits(last:1){nodes{commit{statusCheckRollup{contexts(first:100){nodes{__typename ... on CheckRun{name status conclusion isRequired(pullRequestNumber:$p)} ... on StatusContext{context state isRequired(pullRequestNumber:$p)}}}}}}}}}}";

pub const ENQUEUE_MUTATION: &str = "mutation($id:ID!,$h:GitObjectID!){enqueuePullRequest(input:{pullRequestId:$id,expectedHeadOid:$h}){mergeQueueEntry{state}}}";

pub(super) fn parse<T: DeserializeOwned>(out: &str) -> Got<T> {
    serde_json::from_str(out).map_err(|e| json_error(out, &e))
}

fn list<'a>(value: Option<&'a Value>) -> &'a [Value] {
    value.and_then(Value::as_array).map_or(&[], Vec::as_slice)
}

fn text(value: &Value, field: &str) -> Option<String> {
    value.get(field).and_then(Value::as_str).map(str::to_string)
}

fn present(value: Option<&Value>) -> bool {
    value.is_some_and(|v| !v.is_null())
}

/// `None` when the branch never had a pull request.
pub fn parse_queue_state(out: &str) -> Got<Option<QueuedPullRequest>> {
    let answer: Value = parse(out)?;
    let repository = answer.pointer("/data/repository");
    let nodes = repository
        .and_then(|r| r.pointer("/pullRequests/nodes"))
        .and_then(Value::as_array)
        .ok_or("no pull requests in the answer")?;
    let Some(p) = nodes.first() else {
        return Ok(None);
    };
    let state = match p.get("state").and_then(Value::as_str) {
        Some("MERGED") => PullState::Merged,
        Some("CLOSED") => PullState::Closed,
        _ => PullState::Open,
    };
    let events: Vec<&str> = list(p.pointer("/timelineItems/nodes"))
        .iter()
        .map(|n| n.get("__typename").and_then(Value::as_str).unwrap_or(""))
        .collect();
    // Removals since the head's last push: a new head starts the re-enqueue budget over.
    let since = events
        .iter()
        .rposition(|e| matches!(*e, "HeadRefForcePushedEvent" | "PullRequestCommit"))
        .map_or(0, |at| at + 1);
    let removed = |e: &&&str| **e == "RemovedFromMergeQueueEvent";
    let base = text(p, "baseRefName").filter(|b| !b.is_empty());
    let main = repository
        .and_then(|r| r.get("defaultBranchRef"))
        .and_then(|b| text(b, "name"))
        .filter(|b| !b.is_empty());
    Ok(Some(QueuedPullRequest {
        number: p
            .get("number")
            .and_then(Value::as_u64)
            .ok_or("no pull request number in the answer")?,
        state,
        merge_commit: p.get("mergeCommit").and_then(|c| text(c, "oid")),
        head_ref_oid: text(p, "headRefOid"),
        armed: present(p.get("autoMergeRequest")) || present(p.get("mergeQueueEntry")),
        dequeued: events.last().as_ref().is_some_and(removed),
        dequeues: events.iter().skip(since).filter(removed).count(),
        // Unknown is not "another base": without both names the answer says neither yes nor no.
        into_default: base.as_ref().zip(main).map(|(base, main)| *base == main),
        base,
    }))
}

/// Only required checks count: an optional red never blocks a re-enqueue.
pub fn parse_requeue_state(out: &str) -> Got<RequeueFacts> {
    let answer: Value = parse(out)?;
    let missing = "no pull request in the answer";
    let p = answer
        .pointer("/data/repository/pullRequest")
        .ok_or(missing)?;
    let id = text(p, "id").filter(|id| !id.is_empty()).ok_or(missing)?;
    let contexts = list(p.pointer("/commits/nodes"))
        .last()
        .and_then(|n| n.pointer("/commit/statusCheckRollup/contexts/nodes"));
    let required_red = list(contexts)
        .iter()
        .filter(|c| c.get("isRequired").and_then(Value::as_bool) == Some(true))
        .filter(|c| {
            let word = |field: &str| c.get(field).and_then(Value::as_str).unwrap_or("");
            if word("__typename") == "StatusContext" {
                matches!(word("state"), "FAILURE" | "ERROR")
            } else {
                word("status") == "COMPLETED"
                    && !matches!(word("conclusion"), "" | "SUCCESS" | "NEUTRAL" | "SKIPPED")
            }
        })
        .map(|c| {
            text(c, "name")
                .or_else(|| text(c, "context"))
                .unwrap_or_else(|| "?".into())
        })
        .collect();
    Ok(RequeueFacts {
        id,
        head_ref_oid: text(p, "headRefOid"),
        mergeable: text(p, "mergeable").unwrap_or_else(|| "UNKNOWN".into()),
        required_red,
    })
}

/// GraphQL errors or no queue entry are a refusal.
pub fn parse_enqueued(out: &str) -> Got<()> {
    let answer: Value = parse(out)?;
    let errors = list(answer.get("errors"));
    if !errors.is_empty() {
        return Err(errors
            .iter()
            .map(|e| text(e, "message").unwrap_or_default())
            .collect::<Vec<_>>()
            .join("; "));
    }
    if present(answer.pointer("/data/enqueuePullRequest/mergeQueueEntry")) {
        Ok(())
    } else {
        Err("GitHub returned no merge queue entry".into())
    }
}

/// The commit in the last part of `<anything>/pr-<n>-<hex>`: how the queue names a group of `pr`.
pub(super) fn group_commit(branch: &str, pr: u64) -> Option<&str> {
    let commit = branch
        .rsplit_once('/')?
        .1
        .strip_prefix(&format!("pr-{pr}-"))?;
    (!commit.is_empty()
        && commit
            .bytes()
            .all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f')))
    .then_some(commit)
}

#[derive(Default, Deserialize)]
#[serde(default)]
struct GroupRun {
    id: u64,
    #[serde(deserialize_with = "nullable")]
    head_branch: String,
    #[serde(deserialize_with = "nullable")]
    head_sha: String,
    #[serde(deserialize_with = "nullable")]
    status: String,
    conclusion: Option<String>,
    #[serde(deserialize_with = "nullable")]
    html_url: String,
}

#[derive(Debug, PartialEq, Eq, serde::Serialize)]
pub struct GroupRuns {
    pub url: String,
    pub sha: String,
    pub ids: Vec<u64>,
}

struct Page {
    group: Option<GroupRuns>,
    full: bool,
}

fn parse_page(out: &str, pr: u64) -> Got<Page> {
    let mut answer: Value = parse(out)?;
    let runs = answer
        .get_mut("workflow_runs")
        .filter(|r| r.is_array())
        .map(Value::take)
        .ok_or("no \"workflow_runs\" array in the answer")?;
    let runs: Vec<GroupRun> = serde_json::from_value(runs).map_err(|e| e.to_string())?;
    let mine = |r: &&GroupRun| {
        r.status == "completed"
            && group_commit(&r.head_branch, pr).is_some_and(|sha| sha.len() == 40)
    };
    let group = runs.iter().find(mine).map(|latest| {
        // A green workflow of the group has no red job to read.
        let red: Vec<&GroupRun> = runs
            .iter()
            .filter(mine)
            .filter(|r| {
                r.head_sha == latest.head_sha
                    && !matches!(r.conclusion.as_deref(), Some("success" | "skipped"))
            })
            .collect();
        GroupRuns {
            url: red.first().unwrap_or(&latest).html_url.clone(),
            sha: latest.head_sha.clone(),
            ids: red.iter().map(|r| r.id).collect(),
        }
    });
    Ok(Page {
        group,
        full: runs.len() == 100,
    })
}

/// The completed runs of the pull request's LATEST group, or `None` when the queue never ran one.
pub fn parse_group_runs(out: &str, pr: u64) -> Got<Option<GroupRuns>> {
    parse_page(out, pr).map(|page| page.group)
}

/// Pages of 100 merge_group runs read before giving up on a group.
const GROUP_RUN_PAGES: usize = 5;

/// The merge queue half of `githubPort()`.
pub trait QueuePort: Send + Sync {
    fn mode(&self, cwd: &str, repo: &str) -> QueueMode;
    fn queue_state(&self, cwd: &str, repo: &str, branch: &str) -> Got<Option<QueuedPullRequest>>;
    fn requeue_state(&self, cwd: &str, repo: &str, pr: u64) -> Got<RequeueFacts>;
    /// Only if the head is still `expected_head`.
    fn enqueue(&self, cwd: &str, pull_request_id: &str, expected_head: &str) -> Got<()>;
    fn merge_group_run(&self, cwd: &str, repo: &str, pr: u64) -> Got<Option<MergeGroupRun>>;
    fn job_log_tail(&self, cwd: &str, repo: &str, job_id: u64) -> Got<String>;
}

/// The real one.
pub struct GithubQueue {
    pub runner: Arc<dyn Runner>,
    pub modes: Arc<MergeQueue>,
}

impl GithubQueue {
    fn graphql<T>(
        &self,
        cwd: &str,
        query: &str,
        vars: &[(&str, String)],
        read: impl FnOnce(&str) -> Got<T>,
    ) -> Got<T> {
        let query = format!("query={query}");
        let mut argv = vec!["gh", "api", "graphql", "-f", &query];
        for (flag, value) in vars {
            argv.extend([*flag, value.as_str()]);
        }
        call(&*self.runner, &argv, cwd, read)
    }
}

fn owner_and_name(repo: &str) -> [(&'static str, String); 2] {
    let mut parts = repo.split('/');
    let mut part = || parts.next().unwrap_or("undefined").to_string();
    [
        ("-f", format!("o={}", part())),
        ("-f", format!("n={}", part())),
    ]
}

impl QueuePort for GithubQueue {
    fn mode(&self, cwd: &str, repo: &str) -> QueueMode {
        self.modes.mode(cwd, repo)
    }

    fn queue_state(&self, cwd: &str, repo: &str, branch: &str) -> Got<Option<QueuedPullRequest>> {
        let [o, n] = owner_and_name(repo);
        self.graphql(
            cwd,
            QUEUE_STATE_QUERY,
            &[o, n, ("-f", format!("b={branch}"))],
            parse_queue_state,
        )
    }

    fn requeue_state(&self, cwd: &str, repo: &str, pr: u64) -> Got<RequeueFacts> {
        let [o, n] = owner_and_name(repo);
        self.graphql(
            cwd,
            REQUEUE_STATE_QUERY,
            &[o, n, ("-F", format!("p={pr}"))],
            parse_requeue_state,
        )
    }

    fn enqueue(&self, cwd: &str, pull_request_id: &str, expected_head: &str) -> Got<()> {
        self.graphql(
            cwd,
            ENQUEUE_MUTATION,
            &[
                ("-f", format!("id={pull_request_id}")),
                ("-f", format!("h={expected_head}")),
            ],
            parse_enqueued,
        )
    }

    fn merge_group_run(&self, cwd: &str, repo: &str, pr: u64) -> Got<Option<MergeGroupRun>> {
        // A busy queue pushes the group out of the newest 100 runs: walk the pages until it shows up.
        let mut found = None;
        for page in 1..=GROUP_RUN_PAGES {
            let path =
                format!("repos/{repo}/actions/runs?event=merge_group&per_page=100&page={page}");
            let listed = call(&*self.runner, &["gh", "api", &path], cwd, |out| {
                parse_page(out, pr)
            })?;
            found = listed.group;
            if found.is_some() || !listed.full {
                break;
            }
        }
        let Some(found) = found else { return Ok(None) };
        let mut jobs = Vec::new();
        for id in &found.ids {
            let path = format!("repos/{repo}/actions/runs/{id}/jobs?filter=latest&per_page=100");
            jobs.extend(call(&*self.runner, &["gh", "api", &path], cwd, |out| {
                parse::<Jobs>(out).map(|j| j.jobs)
            })?);
        }
        Ok(Some(MergeGroupRun {
            url: found.url,
            sha: found.sha,
            jobs,
        }))
    }

    fn job_log_tail(&self, cwd: &str, repo: &str, job_id: u64) -> Got<String> {
        let path = format!("repos/{repo}/actions/jobs/{job_id}/logs");
        call(&*self.runner, &["gh", "api", &path], cwd, |out| {
            Ok(log_tail(out))
        })
    }
}

#[derive(Default, Deserialize)]
#[serde(default)]
pub(super) struct Jobs {
    #[serde(deserialize_with = "nullable")]
    pub jobs: Vec<GithubJob>,
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn a_push_after_the_removal_starts_the_budget_over() {
        let answer = |events: &[&str]| {
            let nodes: Vec<Value> = events.iter().map(|e| json!({ "__typename": e })).collect();
            let out = json!({ "data": { "repository": { "pullRequests": { "nodes": [{ "number": 9, "state": "OPEN", "timelineItems": { "nodes": nodes } }] } } } });
            let got = parse_queue_state(&out.to_string()).unwrap().unwrap();
            (got.dequeued, got.dequeues)
        };
        let removed = "RemovedFromMergeQueueEvent";
        assert_eq!(
            answer(&[
                "PullRequestCommit",
                "AddedToMergeQueueEvent",
                removed,
                removed
            ]),
            (true, 2)
        );
        assert_eq!(answer(&[removed, "HeadRefForcePushedEvent"]), (false, 0));
    }

    #[test]
    fn a_base_is_named_and_a_partial_answer_is_unknown_not_another_branch() {
        let answer = |base: Value, main: Value| {
            let out = json!({ "data": { "repository": { "defaultBranchRef": main, "pullRequests": { "nodes": [{ "number": 9, "state": "OPEN", "baseRefName": base }] } } } });
            let got = parse_queue_state(&out.to_string()).unwrap().unwrap();
            (got.into_default, got.base)
        };
        let main = || json!({ "name": "main" });
        assert_eq!(
            answer(json!("main"), main()),
            (Some(true), Some("main".into()))
        );
        assert_eq!(
            answer(json!("topics/rust-port"), main()),
            (Some(false), Some("topics/rust-port".into()))
        );
        assert_eq!(answer(Value::Null, main()).0, None);
        assert_eq!(answer(json!("main"), Value::Null).0, None);
    }

    #[test]
    fn graphql_errors_and_a_missing_entry_are_refusals() {
        assert_eq!(
            parse_enqueued(r#"{"errors":[{"message":"a"},{"message":"b"}]}"#),
            Err("a; b".into())
        );
        assert!(parse_enqueued(r#"{"data":{"enqueuePullRequest":null}}"#).is_err());
        assert_eq!(
            parse_enqueued(
                r#"{"data":{"enqueuePullRequest":{"mergeQueueEntry":{"state":"QUEUED"}}}}"#
            ),
            Ok(())
        );
    }

    #[test]
    fn a_group_is_named_after_the_whole_pull_request_number() {
        assert_eq!(
            group_commit("gh-readonly-queue/main/pr-12-0ab", 12),
            Some("0ab")
        );
        assert_eq!(group_commit("gh-readonly-queue/main/pr-123-0ab", 12), None);
        assert_eq!(group_commit("gh-readonly-queue/main/pr-12-0AB", 12), None);
    }
}
