//! `tasks-git.ts`: the bounded git of the tasks routes. The spawn itself (and
//! its policy) stays `lib/run-git.ts`, behind [`Ports::run_git`].

use std::path::Path;
use topics_server_core::work_branch;
use serde_json::{json, Value};

use crate::call::{field, strings};
use crate::patch::js_trim;
use crate::ports::{PortError, Ports};

#[derive(Debug, Clone)]
pub struct GitRun {
    pub code: i64,
    pub out: String,
    pub err: String,
}

/// `runGitCap`: `timeout` names a `SPAWN_TIMEOUT` of the constants.
pub fn run_git_cap(ports: &dyn Ports, cwd: &str, args: &[&str], timeout: &str) -> Result<GitRun, PortError> {
    let constants = ports.constants()?;
    let ms = constants["SPAWN_TIMEOUT"][timeout].clone();
    let run = ports.run_git(json!(cwd), json!(args), ms, Value::Null)?;
    Ok(GitRun { code: run["code"].as_i64().unwrap_or(1), out: field(&run, "stdout"), err: field(&run, "stderr") })
}

fn out(ports: &dyn Ports, cwd: &str, args: &[&str]) -> Result<GitRun, PortError> {
    run_git_cap(ports, cwd, args, "write")
}

/// The lines of an output, trimmed, the empty ones dropped.
fn lines(text: &str) -> impl Iterator<Item = &str> {
    text.split('\n').map(js_trim).filter(|l| !l.is_empty())
}

/// The files whose own change differs between two deliveries of one card, each
/// read against its own merge base with origin/main. `None`: git cannot say.
pub fn own_changes_between(ports: &dyn Ports, repo: &str, from: &str, to: &str) -> Result<Option<Vec<String>>, PortError> {
    let main = format!("origin/{}", work_branch::of(Path::new(repo)));
    let base = |c: &str| -> Result<String, PortError> { Ok(js_trim(&out(ports, repo, &["merge-base", c, &main])?.out).to_string()) };
    let (b1, b2) = (base(from)?, base(to)?);
    if b1.is_empty() || b2.is_empty() {
        return Ok(None);
    }
    let names = |b: &str, c: &str| -> Result<Option<Vec<String>>, PortError> {
        let run = out(ports, repo, &["diff", "--name-only", b, c])?;
        Ok((run.code == 0).then(|| lines(&run.out).map(String::from).collect()))
    };
    let (Some(n1), Some(n2)) = (names(&b1, from)?, names(&b2, to)?) else { return Ok(None) };
    // Hunk positions and blob ids do not count.
    let patch = |b: &str, c: &str, f: &str| -> Result<String, PortError> {
        let run = out(ports, repo, &["diff", b, c, "--", f])?;
        Ok(run.out.split('\n').filter(|l| !l.starts_with("index ") && !l.starts_with("@@")).collect::<Vec<_>>().join("\n"))
    };
    let mut changed = Vec::new();
    let mut seen = std::collections::HashSet::new();
    for f in n1.iter().chain(&n2) {
        if seen.insert(f) && (!n1.contains(f) || !n2.contains(f) || patch(&b1, from, f)? != patch(&b2, to, f)?) {
            changed.push(f.clone());
        }
    }
    Ok(Some(changed))
}

/// The files the card's own commits touched; `None` for a detached or unreadable checkout.
pub fn own_commit_files(ports: &dyn Ports, cwd: &str, main_ref: &str) -> Result<Option<Value>, PortError> {
    let head = out(ports, cwd, &["rev-parse", "--abbrev-ref", "HEAD"])?;
    let branch = if head.code == 0 { js_trim(&head.out) } else { "" };
    if branch.is_empty() || branch == "HEAD" {
        return Ok(None);
    }
    own_branch_files(ports, cwd, branch, main_ref)
}

/// The same files for a branch named from outside, checked out or not.
pub fn own_branch_files(ports: &dyn Ports, cwd: &str, branch: &str, main_ref: &str) -> Result<Option<Value>, PortError> {
    let commits = ports.list_own_commits(json!(cwd), json!(branch), json!(main_ref))?;
    if commits.is_null() {
        return Ok(None);
    }
    let mut outputs = Vec::new();
    for sha in strings(&commits) {
        let run = out(ports, cwd, &["show", "--name-status", "--format=", "--no-renames", &sha])?;
        if run.code != 0 {
            return Ok(None);
        }
        outputs.push(run.out);
    }
    ports.merge_name_status(json!(outputs)).map(Some)
}

/// One of the card's commits with the files it touched.
#[derive(Debug, Clone, PartialEq)]
pub struct OwnCommit {
    pub sha: String,
    pub files: Vec<String>,
}

/// The branch's own non-merge commits after `since`; `None` for an unknown base.
pub fn own_commits_since(ports: &dyn Ports, cwd: &str, since: &str) -> Result<Option<Vec<OwnCommit>>, PortError> {
    let range = format!("{since}..HEAD");
    let main = format!("origin/{}", work_branch::of(Path::new(cwd)));
    let run = out(ports, cwd, &["log", "--no-merges", "--name-only", "--format=%x01%H", &range, "--not", &main])?;
    Ok((run.code == 0).then(|| {
        run.out
            .split('\u{1}')
            .filter(|block| !js_trim(block).is_empty())
            .map(|block| {
                let mut rows = lines(block).map(String::from);
                OwnCommit { sha: rows.next().unwrap_or_default(), files: rows.collect() }
            })
            .collect()
    }))
}
