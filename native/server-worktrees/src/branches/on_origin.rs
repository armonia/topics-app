//! `server/services/branch-on-origin.ts`: a card's own branch, on origin before the
//! card leaves this machine, and the bundles that carry it without a push.

use std::collections::HashSet;
use std::path::Path;
use std::sync::LazyLock;

use regex::Regex;
use serde::Serialize;

use super::support::{head_of, is_object_id, remote_git, tail_of, Scratch};
use crate::api::GitResult;
use crate::ports::BranchPorts;
use topics_server_core::readonly_origin;
use topics_server_files::exec::COMMIT;

/// The branch a card's next run starts from: its live delivery, or the one it had
/// when it went back to the queue. `skip` = branches known to exist nowhere.
pub fn carried_branch<'a>(delivery: Option<&'a str>, prior: Option<&'a str>, skip: &HashSet<String>) -> Option<&'a str> {
    [delivery, prior].into_iter().flatten().map(str::trim).find(|name| !name.is_empty() && !skip.contains(*name))
}

/// The answer for a branch that is neither in the checkout nor on origin.
pub const BRANCH_NOWHERE_REASON: &str = "il ramo non c'è né qui né su origin";

/// There is a delivery and it is not in this checkout: no real commit has this id, so
/// the land refuses it.
pub const UNPLANTED_DELIVERY_COMMIT: &str = "0000000000000000000000000000000000000000";

#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct NotOnOrigin {
    pub reason: String,
    /// Set when the push guard, not git, refused: what it found.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub guard: Option<String>,
}

fn not_there(reason: impl Into<String>) -> NotOnOrigin {
    NotOnOrigin { reason: reason.into(), guard: None }
}

/// A name that is safe as a git argument.
pub fn is_plain_branch_name(name: &str) -> bool {
    let plain = |b: u8| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'_');
    (1..=200).contains(&name.len())
        && name.bytes().next().is_some_and(plain)
        && name.bytes().all(|b| plain(b) || matches!(b, b'/' | b'-'))
        && !name.contains("..")
        && !name.ends_with('/')
        && !name.ends_with(".lock")
}

fn first_word(text: &str) -> &str {
    text.split_whitespace().next().unwrap_or_default()
}

/// Pushes the branch plainly; forced only when every commit it would drop from
/// origin is already in the local one under another id.
pub fn ensure_branch_on_origin(ports: &dyn BranchPorts, repo: Option<&Path>, branch: &str) -> Result<(), NotOnOrigin> {
    let Some(repo) = repo.filter(|r| !r.as_os_str().is_empty()) else {
        return Err(not_there("il progetto non ha un checkout su questa macchina"));
    };
    if !is_plain_branch_name(branch) {
        return Err(not_there(format!("«{branch}» non è un nome di ramo valido")));
    }
    let run = |args: &[&str]| remote_git(ports, repo, args, COMMIT);
    let head = format!("refs/heads/{branch}");
    let local = run(&["rev-parse", "--verify", "--quiet", &head]);
    if !local.ok() {
        // Pruned after a land, or born elsewhere: only origin can have it.
        let remote = run(&["ls-remote", "--exit-code", "--heads", "origin", &head]);
        return if remote.ok() { Ok(()) } else { Err(not_there(BRANCH_NOWHERE_REASON)) };
    }
    let sha = local.stdout.trim();
    if !sha.is_empty() {
        let remote = run(&["ls-remote", "--heads", "origin", &head]);
        if remote.ok() && remote.stdout.split('\n').any(|l| first_word(l) == sha) {
            return Ok(());
        }
    }
    if readonly_origin::is_read_only(repo) {
        return Err(not_there(readonly_origin::READ_ONLY_REASON));
    }
    let push = run(&["push", "origin", &format!("{head}:{head}")]);
    if push.ok() || origin_contains(&run, branch) || publish_redone_branch(&run, branch) {
        return Ok(());
    }
    let output = if push.stderr.is_empty() { &push.stdout } else { &push.stderr };
    if readonly_origin::note_refusal(repo, output) {
        return Err(not_there(readonly_origin::READ_ONLY_REASON));
    }
    Err(NotOnOrigin { reason: format!("push rifiutato: {}", push_refusal_reason(output, push.code)), guard: push_guard_findings(output) })
}

fn tracking_refspec(branch: &str) -> String {
    format!("+refs/heads/{branch}:refs/remotes/origin/{branch}")
}

/// Origin is ahead of this checkout: the branch is there already.
fn origin_contains(run: &dyn Fn(&[&str]) -> GitResult, branch: &str) -> bool {
    run(&["fetch", "--quiet", "--no-tags", "origin", &tracking_refspec(branch)]).ok()
        && run(&["merge-base", "--is-ancestor", &format!("refs/heads/{branch}"), &format!("refs/remotes/origin/{branch}")]).ok()
}

/// A branch rebuilt on a newer base. The push is forced only if `git cherry` finds
/// every remote commit in the local branch, and only over the tip that was compared.
fn publish_redone_branch(run: &dyn Fn(&[&str]) -> GitResult, branch: &str) -> bool {
    if !branch.starts_with("topics/") {
        return false;
    }
    let head = format!("refs/heads/{branch}");
    let listed = run(&["ls-remote", "--heads", "origin", &head]);
    let leased = first_word(&listed.stdout);
    if !listed.ok() || !is_object_id(leased) {
        return false;
    }
    if !run(&["fetch", "--quiet", "--no-tags", "origin", &tracking_refspec(branch)]).ok() {
        return false;
    }
    let cherry = run(&["cherry", &head, leased]);
    if !cherry.ok() || cherry.stdout.split('\n').any(|l| l.starts_with('+')) {
        return false;
    }
    run(&["push", &format!("--force-with-lease={head}:{leased}"), "origin", &format!("{head}:{head}")]).ok()
}

static GUARD_STARTS: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"(?i)^\s*(?:\[push-guard\].*push fermato|✗.*pubblicherebbe|✗.*non ha potuto misurare)").expect("a constant pattern")
});
static GUARD_ENDS: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"^\s*(?:Il push e' fermo|Se il nome|Se il ramo|[0-9]\. )").expect("a constant pattern"));

/// The push guard's own list of what it found, or `None` when it did not speak.
pub fn push_guard_findings(output: &str) -> Option<String> {
    let mut lines = output.split('\n').map(str::trim_end).skip_while(|l| !GUARD_STARTS.is_match(l));
    let mut kept = vec![lines.next()?.trim()];
    for line in lines.filter(|l| !l.is_empty()) {
        if !line.starts_with(char::is_whitespace) || GUARD_ENDS.is_match(line) {
            break;
        }
        kept.push(line.trim());
    }
    Some(head_of(&kept.join("\n"), 1500))
}

/// The line of a refused push that says why.
pub fn push_refusal_reason(output: &str, code: i32) -> String {
    let lines: Vec<&str> = output.split('\n').map(str::trim).filter(|l| !l.is_empty()).collect();
    let noise = ["error: failed to push some refs", "hint:", "To "];
    let telling = lines.iter().rev().find(|l| !noise.iter().any(|n| l.starts_with(n))).or(lines.last());
    telling.map_or_else(|| format!("exit {code}"), |line| head_of(line, 160))
}

/// Where a branch that arrived in a bundle is kept, away from `refs/heads`.
pub fn carried_ref(branch: &str) -> String {
    format!("refs/topics/carried/{branch}")
}

/// How much history a bundle holds besides the branch's own commits.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum BundleReach {
    /// This many commits before `origin/HEAD`.
    Margin(u32),
    Whole,
}

/// The branch as a git bundle, the smallest that git agrees to make.
pub fn bundle_branch(ports: &dyn BranchPorts, repo: Option<&Path>, branch: &str, reach: BundleReach) -> Option<Vec<u8>> {
    let repo = repo.filter(|r| !r.as_os_str().is_empty() && is_plain_branch_name(branch))?;
    let run = |args: &[&str]| remote_git(ports, repo, args, COMMIT);
    let origin_head = "refs/remotes/origin/HEAD";
    let head = format!("refs/heads/{branch}");
    let mut bases: Vec<Option<String>> = Vec::new();
    if run(&["rev-parse", "--verify", "-q", origin_head]).ok() {
        match reach {
            BundleReach::Whole => {}
            BundleReach::Margin(0) => bases.extend([Some(origin_head.to_owned()), Some(format!("{head}~1"))]),
            BundleReach::Margin(n) => {
                let older = run(&["rev-parse", "--verify", "-q", &format!("{origin_head}~{n}")]);
                bases.extend(Some(older.stdout.trim()).filter(|sha| older.ok() && !sha.is_empty()).map(|sha| Some(sha.to_owned())));
            }
        }
    }
    bases.push(None);
    let scratch = Scratch::new("topics-carry-")?;
    let file = scratch.path().join("branch.bundle");
    let target = file.to_string_lossy();
    let made = bases.iter().any(|base| {
        let mut args = vec!["bundle", "create", &target, &head];
        if let Some(base) = base {
            args.extend(["--not", base]);
        }
        run(&args).ok()
    });
    if made { std::fs::read(&file).ok() } else { None }
}

/// The same for a branch only origin has: it is borrowed for the time of the bundle,
/// and given back only if nobody moved it meanwhile.
pub fn bundle_branch_for_node(ports: &dyn BranchPorts, repo: Option<&Path>, branch: &str, reach: BundleReach) -> Option<Vec<u8>> {
    let path = repo.filter(|r| !r.as_os_str().is_empty() && is_plain_branch_name(branch))?;
    let run = |args: &[&str]| remote_git(ports, path, args, COMMIT);
    let head = format!("refs/heads/{branch}");
    if run(&["rev-parse", "--verify", "-q", &head]).ok() {
        return bundle_branch(ports, repo, branch, reach);
    }
    if !run(&["fetch", "--no-tags", "-q", "origin", &format!("{head}:{head}")]).ok() {
        return None;
    }
    let borrowed = run(&["rev-parse", "--verify", "-q", &head]).stdout.trim().to_owned();
    let bundle = bundle_branch(ports, repo, branch, reach);
    if !borrowed.is_empty() {
        run(&["update-ref", "-d", &head, &borrowed]);
    }
    bundle
}

/// Unpacks a bundle under [`carried_ref`]; no local branch is touched.
pub fn plant_carried_branch(ports: &dyn BranchPorts, repo: &Path, branch: &str, bytes: &[u8], source_branch: &str) -> Result<(), String> {
    if !is_plain_branch_name(branch) || !is_plain_branch_name(source_branch) {
        return Err("not a valid branch name".into());
    }
    let run = |args: &[&str]| remote_git(ports, repo, args, COMMIT);
    let scratch = Scratch::new("topics-carry-").ok_or("no temporary folder")?;
    let file = scratch.path().join("branch.bundle");
    std::fs::write(&file, bytes).map_err(|error| error.to_string())?;
    let file = file.to_string_lossy();
    let mut verified = run(&["bundle", "verify", &file]);
    if !verified.ok() && verified.stderr.to_lowercase().contains("prerequisite") {
        run(&["fetch", "--no-tags", "-q", "origin"]);
        verified = run(&["bundle", "verify", &file]);
    }
    if !verified.ok() {
        return Err(format!("invalid bundle: {}", tail_of(&verified.stderr, 120)));
    }
    let fetched = run(&["fetch", "--no-tags", &file, &format!("+refs/heads/{source_branch}:{}", carried_ref(branch))]);
    if fetched.ok() { Ok(()) } else { Err(format!("fetch from bundle failed: {}", tail_of(&fetched.stderr, 120))) }
}
