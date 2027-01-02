//! The land proof read from GitHub: is the delivered commit carried by a MERGED
//! pull request of the branch into the default branch. Every merged one counts: a
//! later pull request of the same branch once hid the one that landed.

use std::collections::HashMap;
use std::path::Path;

use topics_server_core::work_branch;
use serde_json::Value;

use super::text::{head, trim};
use crate::ports::{Command, Runner};

/// Past this the answer is not trusted.
pub const MERGED_PR_LIMIT: usize = 20;
const QUERY: &str = "query($o:String!,$n:String!,$b:String!){repository(owner:$o,name:$n){defaultBranchRef{name} pullRequests(headRefName:$b,states:[MERGED],first:20,orderBy:{field:CREATED_AT,direction:DESC}){pageInfo{hasNextPage} nodes{number baseRefName headRefOid mergedAt mergeCommit{oid}}}}}";

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum PullRequestState {
    Open,
    Closed,
    Merged,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct BranchPullRequest {
    pub number: Option<i64>,
    pub state: PullRequestState,
    pub merge_commit: Option<String>,
    pub head_ref_oid: Option<String>,
    /// `None`: not asked, or not merged.
    pub merged_at: Option<String>,
    /// `None`: the answer did not say.
    pub into_default: Option<bool>,
}

fn truthy(value: &Value) -> bool {
    match value {
        Value::Null => false,
        Value::Bool(b) => *b,
        Value::Number(n) => n.as_f64().is_some_and(|n| n != 0.0),
        Value::String(s) => !s.is_empty(),
        Value::Array(_) | Value::Object(_) => true,
    }
}

/// Branches asked in one lookup: the whole command line stays under the Windows limit (32k).
pub const BRANCHES_PER_LOOKUP: usize = 200;
const FRAGMENT: &str = "fragment P on PullRequestConnection{pageInfo{hasNextPage} nodes{number baseRefName headRefOid mergedAt mergeCommit{oid}}}";

/// Fails on an incomplete or truncated answer: a partial list could miss the merge.
/// `work` is the repository's own integration branch, when it sets one: it wins
/// over GitHub's default branch.
pub fn parse_merged_pull_requests(out: &str, work: Option<&str>) -> Result<Vec<BranchPullRequest>, String> {
    let parsed: Value = serde_json::from_str(out).map_err(|error| error.to_string())?;
    let repository = &parsed["data"]["repository"];
    parse_connection(repository, &repository["pullRequests"], work)
}

/// One branch's list inside the answer about `repository`.
fn parse_connection(repository: &Value, pulls: &Value, work: Option<&str>) -> Result<Vec<BranchPullRequest>, String> {
    let nodes = pulls["nodes"].as_array().ok_or("no pull requests in the answer")?;
    if truthy(&pulls["pageInfo"]["hasNextPage"]) || nodes.len() > MERGED_PR_LIMIT {
        return Err(format!("more than {MERGED_PR_LIMIT} merged pull requests"));
    }
    let main = work.or_else(|| repository["defaultBranchRef"]["name"].as_str());
    let read = |node: &Value| {
        let text = |value: &Value| value.as_str().map(str::to_owned);
        let base = node["baseRefName"].as_str().filter(|b| !b.is_empty());
        node.is_object().then(|| BranchPullRequest {
            number: node["number"].as_i64(),
            state: PullRequestState::Merged,
            merge_commit: text(&node["mergeCommit"]["oid"]),
            head_ref_oid: text(&node["headRefOid"]),
            merged_at: text(&node["mergedAt"]),
            into_default: Some(base.is_some() && base == main),
        })
    };
    nodes.iter().map(|node| read(node).ok_or_else(|| "a pull request is not an object".to_owned())).collect()
}

/// Every merged pull request of `branch` in `repo` (owner/name), newest first.
pub fn fetch_merged_pull_requests(runner: &dyn Runner, cwd: &str, repo: &str, branch: &str, timeout: std::time::Duration) -> Result<Vec<BranchPullRequest>, String> {
    let mut parts = repo.split('/');
    let mut variable = |name: &str| format!("{name}={}", parts.next().unwrap_or("undefined"));
    let (owner, name) = (variable("o"), variable("n"));
    let (query, branch) = (format!("query={QUERY}"), format!("b={branch}"));
    let argv = ["gh", "api", "graphql", "-f", &query, "-f", &owner, "-f", &name, "-f", &branch];
    let out = runner.run(&Command { argv: &argv, cwd: Some(cwd), timeout, ..Command::default() });
    if out.code != 0 {
        let why = if out.stderr.is_empty() { &out.stdout } else { &out.stderr };
        return Err(format!("gh api graphql exited {}: {}", out.code, head(trim(why), 400)));
    }
    parse_merged_pull_requests(&out.stdout, work_branch::configured(Path::new(cwd)).as_deref()).map_err(|error| format!("gh api graphql: unreadable answer ({error})"))
}

/// One branch's answer, as `fetch_merged_pull_requests` would give it.
pub type BranchAnswer = Result<Vec<BranchPullRequest>, String>;

/// `fetch_merged_pull_requests` for many branches, `BRANCHES_PER_LOOKUP` to a call.
/// An `Err` says a whole call failed and nothing was learnt.
pub fn fetch_merged_pull_requests_of_branches(runner: &dyn Runner, cwd: &str, repo: &str, branches: &[String], timeout: std::time::Duration) -> Result<HashMap<String, BranchAnswer>, String> {
    let mut parts = repo.split('/');
    let mut variable = |name: &str| format!("{name}={}", parts.next().unwrap_or("undefined"));
    let (owner, name) = (variable("o"), variable("n"));
    let work = work_branch::configured(Path::new(cwd));
    let mut out_of = HashMap::new();
    for chunk in branches.chunks(BRANCHES_PER_LOOKUP) {
        let declared: String = (0..chunk.len()).map(|i| format!(",$b{i}:String!")).collect();
        let asked: String = (0..chunk.len())
            .map(|i| format!(" b{i}:pullRequests(headRefName:$b{i},states:[MERGED],first:{MERGED_PR_LIMIT},orderBy:{{field:CREATED_AT,direction:DESC}}){{...P}}"))
            .collect();
        let query = format!("query=query($o:String!,$n:String!{declared}){{repository(owner:$o,name:$n){{defaultBranchRef{{name}}{asked}}}}} {FRAGMENT}");
        let values: Vec<String> = chunk.iter().enumerate().map(|(i, branch)| format!("b{i}={branch}")).collect();
        let mut argv = vec!["gh", "api", "graphql", "-f", &query, "-f", &owner, "-f", &name];
        argv.extend(values.iter().flat_map(|v| ["-f", v.as_str()]));
        let out = runner.run(&Command { argv: &argv, cwd: Some(cwd), timeout, ..Command::default() });
        if out.code != 0 {
            let why = if out.stderr.is_empty() { &out.stdout } else { &out.stderr };
            return Err(format!("gh api graphql exited {}: {}", out.code, head(trim(why), 400)));
        }
        let parsed: Value = serde_json::from_str(&out.stdout).map_err(|error| format!("gh api graphql: unreadable answer ({error})"))?;
        let repository = &parsed["data"]["repository"];
        for (i, branch) in chunk.iter().enumerate() {
            let got = parse_connection(repository, &repository[format!("b{i}")], work.as_deref());
            out_of.insert(branch.clone(), got.map_err(|error| format!("gh api graphql: unreadable answer ({error})")));
        }
    }
    Ok(out_of)
}

/// Does one of them carry `sha`: merged into the default branch, with a head that
/// is `sha` or descends from it. A failed lookup proves nothing.
pub fn merged_pull_request_carries(got: &Result<Vec<BranchPullRequest>, String>, sha: &str, is_ancestor: &dyn Fn(&str, &str) -> bool) -> bool {
    let Ok(pulls) = got else { return false };
    pulls
        .iter()
        .filter(|pr| pr.state == PullRequestState::Merged && pr.into_default == Some(true))
        .filter_map(|pr| pr.head_ref_oid.as_deref().filter(|h| !h.is_empty()))
        .any(|head| head == sha || is_ancestor(sha, head))
}

#[cfg(test)]
mod tests {
    use super::super::fakes::Scripted;
    use super::*;

    fn answer(nodes: &str, more: bool) -> String {
        format!(r#"{{"data":{{"repository":{{"defaultBranchRef":{{"name":"main"}},"pullRequests":{{"pageInfo":{{"hasNextPage":{more}}},"nodes":[{nodes}]}}}}}}}}"#)
    }

    #[test]
    fn a_partial_or_unreadable_answer_is_an_error() {
        let node = r#"{"number":1,"baseRefName":"main","headRefOid":"h","mergeCommit":{"oid":"m"}}"#;
        assert_eq!(parse_merged_pull_requests(&answer(node, false), None).unwrap()[0].into_default, Some(true));
        assert!(parse_merged_pull_requests(&answer(node, true), None).is_err());
        assert!(parse_merged_pull_requests(&answer(&vec![node; 21].join(","), false), None).is_err());
        for bad in ["", "null", "{}", r#"{"data":{"repository":null}}"#, &answer("null", false)] {
            assert!(parse_merged_pull_requests(bad, None).is_err(), "{bad}");
        }
        let refused = Scripted::new(|_| (1, "rate limited".into()));
        let got = fetch_merged_pull_requests(&refused, "/r", "o/n", "b", std::time::Duration::ZERO);
        assert_eq!(got, Err("gh api graphql exited 1: rate limited".into()));
        assert!(!merged_pull_request_carries(&got, "h", &|_, _| true));
    }

    /// @covers WORKTREE-25
    #[test]
    fn many_branches_are_one_call_and_each_reads_as_if_asked_alone() {
        let node = r#"{"number":1,"baseRefName":"main","headRefOid":"h","mergeCommit":{"oid":"m"}}"#;
        let list = |nodes: &str, more: bool| format!(r#"{{"pageInfo":{{"hasNextPage":{more}}},"nodes":[{nodes}]}}"#);
        let answers = format!(r#"{{"data":{{"repository":{{"defaultBranchRef":{{"name":"main"}},"b0":{},"b1":{},"b2":{}}}}}}}"#, list(node, false), list("", false), list(node, true));
        let calls = std::sync::Mutex::new(0);
        let runner = Scripted::new(|_| {
            *calls.lock().unwrap() += 1;
            (0, answers.clone())
        });
        let branches: Vec<String> = ["a", "b", "c"].map(String::from).into();
        let got = fetch_merged_pull_requests_of_branches(&runner, "/r", "o/n", &branches, std::time::Duration::ZERO).unwrap();
        assert_eq!(*calls.lock().unwrap(), 1);
        assert_eq!(got["a"], parse_merged_pull_requests(&answer(node, false), None));
        assert_eq!(got["b"], Ok(Vec::new()));
        assert!(got["c"].is_err(), "a truncated list proves nothing, for its branch alone");
    }

    #[test]
    fn only_a_merge_into_the_default_branch_with_that_head_counts() {
        let pr = |state, into_default, head: Option<&str>| BranchPullRequest { number: Some(1), state, merge_commit: None, head_ref_oid: head.map(Into::into), merged_at: None, into_default };
        let carries = |pr| merged_pull_request_carries(&Ok(vec![pr]), "sha", &|_, head| head == "later");
        assert!(carries(pr(PullRequestState::Merged, Some(true), Some("sha"))));
        assert!(carries(pr(PullRequestState::Merged, Some(true), Some("later"))));
        for no in [
            pr(PullRequestState::Closed, Some(true), Some("sha")),
            pr(PullRequestState::Merged, Some(false), Some("sha")),
            pr(PullRequestState::Merged, None, Some("sha")),
            pr(PullRequestState::Merged, Some(true), None),
            pr(PullRequestState::Merged, Some(true), Some("other")),
        ] {
            assert!(!carries(no));
        }
    }
}
