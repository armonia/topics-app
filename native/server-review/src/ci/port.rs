//! The real port: git and gh as argv calls, never a shell string.

use std::path::Path;
use std::sync::{Arc, LazyLock};

use async_trait::async_trait;
use regex::Regex;
use serde::Deserialize;
use serde_json::Value;
use topics_server_core::work_branch;

use super::etag::{conditional_api, list_field};
use super::fault::{pushed_non_fast_forward, PUSH_TIMEOUT_MS};
use super::gate::cancel_runs_in_bulk;
use super::github::{GithubJob, GithubPort, GithubRun, OpenPullRequest, PullRequestRef, PullRequestState, Pushed};
use super::js;
use super::spawn::{argv, call, Spawn, CALL_TIMEOUT_MS};
use crate::ports::ci::Got;

/// The label `visual.yml` reads to regenerate the reference screenshots.
pub const SCREENSHOT_LABEL: &str = "aggiorna-screenshot";

/// `git@github.com:owner/name.git` or its https form to `owner/name`.
pub fn repo_from_remote(url: &str) -> Option<String> {
    static REMOTE: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(r"^(?:git@github\.com:|ssh://git@github\.com/|https://(?:[^@/]+@)?github\.com/)([A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+?)(?:\.git)?/?$").expect("static pattern")
    });
    REMOTE.captures(js::trim(url)).map(|m| m[1].to_string())
}

/// Does a pull request other than `pr` still wear the screenshot label?
pub fn other_holds_screenshot_label(prs: &[Value], pr: i64) -> bool {
    prs.iter().any(|p| {
        p["number"].as_f64() != Some(pr as f64) && p["labels"].as_array().is_some_and(|labels| labels.iter().any(|l| l["name"] == SCREENSHOT_LABEL))
    })
}

fn json<T: for<'a> Deserialize<'a>>(out: &str) -> Got<T> {
    serde_json::from_str(out).map_err(|e| e.to_string())
}

fn pull_request_state(out: &str) -> Got<PullRequestState> {
    let parsed: Value = json(out)?;
    let checks = parsed["statusCheckRollup"].as_array().cloned().unwrap_or_default();
    let status = |c: &Value| c["status"].as_str().filter(|s| !s.is_empty()).map(str::to_string);
    // A check run is done when COMPLETED; a commit status when it is not PENDING or EXPECTED.
    let checks_pending = checks.iter().any(|c| match status(c) {
        Some(status) => status != "COMPLETED",
        None => c["state"] == "PENDING" || c["state"] == "EXPECTED",
    });
    let mut counted = checks.iter().filter(|c| c["conclusion"] != "SKIPPED" && c["conclusion"] != "NEUTRAL").peekable();
    let checks_green = !checks_pending && counted.peek().is_some() && counted.all(|c| if status(c).is_some() { c["conclusion"] == "SUCCESS" } else { c["state"] == "SUCCESS" });
    Ok(PullRequestState {
        is_draft: parsed["isDraft"].as_bool().unwrap_or_default(),
        merged: parsed["state"] == "MERGED",
        merge_commit: parsed["mergeCommit"]["oid"].as_str().map(str::to_string),
        checks_pending,
        checks_green,
    })
}

pub struct Gh {
    pub spawn: Arc<dyn Spawn>,
    /// Where the calls that need no checkout run (the server's own folder).
    pub home: String,
}

impl Gh {
    async fn call<T>(&self, words: &[&str], cwd: &str, parse: impl FnOnce(&str) -> Got<T>) -> Got<T> {
        call(&*self.spawn, &argv(words), cwd, parse).await
    }

    async fn done(&self, words: &[&str], cwd: &str) -> Got<()> {
        self.call(words, cwd, |_| Ok(())).await
    }

    async fn listed<T: for<'a> From<&'a Value>>(&self, path: &str, field: &str) -> Got<Vec<T>> {
        let r = conditional_api(path, &self.home, &*self.spawn).await;
        if r.code != 0 {
            return Err(r.failure(&argv(&["gh", "api", path])));
        }
        let items = list_field(&r.out, field).map_err(|e| format!("gh api {path}: unreadable answer ({e})"))?;
        Ok(items.iter().map(T::from).collect())
    }
}

#[async_trait]
impl GithubPort for Gh {
    async fn own_commits(&self, cwd: &str, sha: &str, base: &str) -> Got<i64> {
        self.call(&["git", "rev-list", "--count", &format!("{base}..{sha}")], cwd, |o| {
            Some(js::number(o)).filter(|n| n.is_finite() && n.fract() == 0.0).map(|n| n as i64).ok_or_else(|| "not a count".into())
        })
        .await
    }

    async fn branch(&self, cwd: &str) -> Got<String> {
        self.call(&["git", "symbolic-ref", "--quiet", "--short", "HEAD"], cwd, |o| Ok(js::trim(o).to_string())).await
    }

    async fn repo(&self, cwd: &str) -> Got<String> {
        let url = self.call(&["git", "remote", "get-url", "origin"], cwd, |o| Ok(js::trim(o).to_string())).await?;
        repo_from_remote(&url).ok_or_else(|| format!("origin is not a GitHub repository ({url})"))
    }

    async fn push(&self, cwd: &str, sha: &str, branch: &str, lease: Option<&str>) -> Got<Pushed> {
        let mut call = argv(&["git", "push", "--porcelain"]);
        call.extend(lease.map(|l| format!("--force-with-lease=refs/heads/{branch}:{l}")));
        call.extend(["origin".to_string(), format!("{sha}:refs/heads/{branch}")]);
        let r = self.spawn.run(&call, cwd, PUSH_TIMEOUT_MS).await;
        if r.code == 0 {
            Ok(Pushed::Done)
        } else if lease.is_none() && pushed_non_fast_forward(&format!("{}\n{}", r.out, r.err)) {
            Ok(Pushed::NonFastForward)
        } else {
            Err(r.failure(&call))
        }
    }

    async fn remote_head(&self, cwd: &str, branch: &str) -> Got<Option<String>> {
        self.call(&["git", "ls-remote", "origin", &format!("refs/heads/{branch}")], cwd, |o| Ok(o.split_whitespace().next().map(str::to_string))).await
    }

    async fn in_reflog(&self, cwd: &str, branch: &str, sha: &str) -> Got<bool> {
        self.call(&["git", "reflog", "show", "--format=%H", &format!("refs/heads/{branch}")], cwd, |o| Ok(o.split('\n').any(|l| js::trim(l) == sha))).await
    }

    async fn contains(&self, cwd: &str, sha: &str, of: &str) -> Got<bool> {
        let call = argv(&["git", "merge-base", "--is-ancestor", sha, of]);
        let r = self.spawn.run(&call, cwd, CALL_TIMEOUT_MS).await;
        match r.code {
            0 => Ok(true),
            1 => Ok(false),
            _ => Err(r.failure(&call)),
        }
    }

    async fn open_pull_request(&self, cwd: &str, repo: &str, branch: &str) -> Got<Option<PullRequestRef>> {
        let words = ["gh", "pr", "list", "--repo", repo, "--head", branch, "--state", "open", "--json", "number,url,headRefOid,baseRefOid", "--limit", "1"];
        self.call(&words, cwd, |o| Ok(json::<Vec<PullRequestRef>>(o)?.into_iter().next())).await
    }

    async fn draft_pull_request(&self, cwd: &str, repo: &str, branch: &str, title: &str, body: &str) -> Got<PullRequestRef> {
        static NUMBER: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"/pull/([0-9]+)").expect("static pattern"));
        if let Some(open) = self.open_pull_request(cwd, repo, branch).await? {
            return Ok(open);
        }
        let base = work_branch::of(Path::new(cwd));
        let words = ["gh", "pr", "create", "--repo", repo, "--draft", "--base", &base, "--head", branch, "--title", title, "--body", body];
        self.call(&words, cwd, |o| {
            let url = js::trim(o).rsplit('\n').next().unwrap_or_default();
            match NUMBER.captures(url).and_then(|m| m[1].parse().ok()).filter(|n| *n != 0) {
                Some(number) => Ok(PullRequestRef { number, url: url.to_string(), ..PullRequestRef::default() }),
                None => Err(format!("no pull request URL in \"{url}\"")),
            }
        })
        .await
    }

    async fn close_pull_request(&self, cwd: &str, repo: &str, pr: i64, comment: &str) -> Got<()> {
        self.done(&["gh", "pr", "close", &pr.to_string(), "--repo", repo, "--comment", comment], cwd).await
    }

    async fn carry_screenshot_label(&self, cwd: &str, repo: &str, tag: &str, pr: i64) -> Got<bool> {
        // The label is removed once the baselines are committed: a sibling that still wears it is an unmet request.
        let search = format!("\"{tag}\" in:title");
        let words = ["gh", "pr", "list", "--repo", repo, "--state", "all", "--search", &search, "--json", "number,labels", "--limit", "20"];
        let held = self.call(&words, cwd, |o| Ok(other_holds_screenshot_label(&json::<Vec<Value>>(o)?, pr))).await?;
        if held {
            self.done(&["gh", "pr", "edit", &pr.to_string(), "--repo", repo, "--add-label", SCREENSHOT_LABEL], cwd).await?;
        }
        Ok(held)
    }

    async fn set_pull_request_title(&self, cwd: &str, repo: &str, pr: i64, title: &str) -> Got<()> {
        self.done(&["gh", "pr", "edit", &pr.to_string(), "--repo", repo, "--title", title], cwd).await
    }

    async fn mark_ready(&self, cwd: &str, repo: &str, pr: i64) -> Got<()> {
        self.done(&["gh", "pr", "ready", &pr.to_string(), "--repo", repo], cwd).await
    }

    async fn enable_auto_merge(&self, cwd: &str, repo: &str, pr: i64, subject: &str, queue: bool) -> Got<()> {
        let pr = pr.to_string();
        if queue {
            return self.done(&["gh", "pr", "merge", &pr, "--repo", repo, "--auto"], cwd).await;
        }
        self.done(&["gh", "pr", "merge", &pr, "--repo", repo, "--merge", "--auto", "--subject", subject, "--body", ""], cwd).await
    }

    async fn disable_auto_merge(&self, cwd: &str, repo: &str, pr: i64) -> Got<()> {
        self.done(&["gh", "pr", "merge", &pr.to_string(), "--repo", repo, "--disable-auto"], cwd).await
    }

    async fn pull_request_state(&self, cwd: &str, repo: &str, pr: i64) -> Got<PullRequestState> {
        self.call(&["gh", "pr", "view", &pr.to_string(), "--repo", repo, "--json", "isDraft,state,mergeCommit,statusCheckRollup"], cwd, pull_request_state).await
    }

    async fn delete_remote_branch(&self, cwd: &str, branch: &str) -> Got<bool> {
        let call = argv(&["git", "push", "origin", "--delete", branch]);
        let r = self.spawn.run(&call, cwd, CALL_TIMEOUT_MS).await;
        if r.code == 0 {
            Ok(true)
        } else if format!("{}\n{}", r.out, r.err).to_ascii_lowercase().contains("remote ref does not exist") {
            Ok(false)
        } else {
            Err(r.failure(&call))
        }
    }

    async fn runs(&self, repo: &str, sha: &str) -> Got<Vec<GithubRun>> {
        self.listed(&format!("repos/{repo}/actions/runs?head_sha={sha}&event=pull_request&per_page=20"), "workflow_runs").await
    }

    async fn jobs(&self, repo: &str, run_id: i64) -> Got<Vec<GithubJob>> {
        self.listed(&format!("repos/{repo}/actions/runs/{run_id}/jobs?filter=latest&per_page=100"), "jobs").await
    }

    async fn merge_state(&self, repo: &str, pr: i64) -> Got<String> {
        self.call(&["gh", "pr", "view", &pr.to_string(), "--repo", repo, "--json", "mergeable"], &self.home, |o| {
            Ok(json::<Value>(o)?.get("mergeable").filter(|v| !v.is_null()).map(|v| js::show(Some(v))).unwrap_or_default())
        })
        .await
    }

    async fn rerun(&self, repo: &str, run_id: i64) -> Got<()> {
        self.done(&["gh", "run", "rerun", &run_id.to_string(), "--repo", repo], &self.home).await
    }

    async fn open_pull_requests(&self, cwd: &str, repo: &str) -> Got<Vec<OpenPullRequest>> {
        let words = ["gh", "pr", "list", "--repo", repo, "--state", "open", "--json", "number,url,headRefName,headRefOid,title,isDraft", "--limit", "200"];
        self.call(&words, cwd, json).await
    }

    async fn branch_runs(&self, repo: &str, branch: &str) -> Got<Vec<GithubRun>> {
        self.listed(&format!("repos/{repo}/actions/runs?branch={}&event=pull_request&per_page=50", js::encode_component(branch)), "workflow_runs").await
    }

    async fn cancel_runs(&self, repo: &str, run_ids: &[i64]) -> Vec<Got<()>> {
        let answers = cancel_runs_in_bulk(repo, run_ids, &self.home, &*self.spawn).await;
        answers.into_iter().map(|(argv, r)| if r.code == 0 { Ok(()) } else { Err(r.failure(&argv)) }).collect()
    }

    async fn failed_log(&self, repo: &str, job_id: i64) -> Got<String> {
        self.call(&["gh", "api", &format!("repos/{repo}/actions/jobs/{job_id}/logs")], &self.home, |o| Ok(o.to_string())).await
    }
}
