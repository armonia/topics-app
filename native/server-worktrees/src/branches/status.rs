//! `scripts/lib/git/branch-status.ts`: what is already on main. "Merged" means there
//! is nothing left to lose, so whatever cannot be read is "unmerged" or `None`.

use std::path::Path;
use std::sync::LazyLock;

use regex::Regex;
use serde::Serialize;
use topics_server_core::git_known;

use super::integration::said;
use super::support::{count_of, is_object_id, lines};
use super::{commit_is_in, integration_branch, list_own_commits, work_base_on_main, OwnCommitsOptions};
use crate::api::git;
use crate::ports::BranchPorts;

/// Generated, build output, lock and lockstep-version paths: every branch differs there.
static NOISE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(
        r"(^|/)(bun\.lock|package-lock\.json|pnpm-lock\.yaml|yarn\.lock|Cargo\.lock|package\.json|tauri\.conf\.json|Cargo\.toml)$|(^|/)(public|dist|node_modules)/",
    )
    .expect("a constant pattern")
});

/// Older candidates of [`branch_content_was_on_main`] are not looked at.
const WAS_ON_MAIN_CANDIDATES: &str = "-n200";

pub fn filter_unique_source_files<S: AsRef<str>>(paths: &[S]) -> Vec<String> {
    paths.iter().map(|p| p.as_ref().trim()).filter(|p| !p.is_empty() && !NOISE.is_match(p)).map(str::to_owned).collect()
}

fn succeeds(repo: &Path, args: &[&str]) -> bool {
    git(repo, args).ok()
}

fn out(repo: &Path, args: &[&str]) -> String {
    git(repo, args).stdout
}

/// The main a landing verdict is asked of: the published one, where there is one.
pub fn published_main_ref(repo: &Path) -> String {
    let trunk = integration_branch(repo);
    if publish_main_disabled(repo) {
        return trunk;
    }
    let remote = format!("refs/remotes/origin/{trunk}");
    let there = || succeeds(repo, &["rev-parse", "--verify", "--quiet", &format!("{remote}^{{commit}}")]);
    if git_known::reference_is_there(repo, &remote, &there) { remote } else { trunk }
}

/// `topics.publishMain false`: origin does not take this main.
pub fn publish_main_disabled(repo: &Path) -> bool {
    let ask = || said(git(repo, &["config", "--type=bool", "--get", "topics.publishMain"]));
    git_known::setting(repo, "topics.publishMain", &ask).as_deref() == Some("false")
}

/// `None` when git cannot tell (a missing commit, a missing base).
pub fn commit_is_ancestor(repo: &Path, commit: &str, main_ref: &str) -> Option<bool> {
    // A git that never started reads 1, with words on stderr. It counts as a no, never as
    // one to remember.
    let started = std::cell::Cell::new(true);
    let ask = |commit: &str, of: &str| {
        let out = git(repo, &["merge-base", "--is-ancestor", commit, of]);
        started.set(out.code != 1 || out.stderr.is_empty());
        match out.code {
            0 => Some(true),
            1 if started.get() => Some(false),
            _ => None,
        }
    };
    git_known::history_holds(repo, commit, main_ref, &ask).or((!started.get()).then_some(false))
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum BranchStatus {
    Gone,
    Merged,
    Unmerged,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum CommitStatus {
    Gone,
    Merged,
    Unmerged,
    /// It carries no work of its own.
    Empty,
    /// It reached main and was taken back.
    Reverted,
}

pub fn branch_exists_in_repo(repo: &Path, branch: Option<&str>) -> bool {
    let Some(branch) = branch.filter(|b| !b.is_empty()) else { return false };
    succeeds(repo, &["rev-parse", "--verify", "--quiet", &format!("refs/heads/{branch}")])
}

pub fn branch_status_from_repo(repo: &Path, branch: Option<&str>, main_ref: &str) -> BranchStatus {
    let Some(branch) = branch.filter(|b| branch_exists_in_repo(repo, Some(b))) else { return BranchStatus::Gone };
    if succeeds(repo, &["merge-base", "--is-ancestor", branch, main_ref]) {
        return BranchStatus::Merged;
    }
    // No common history, or no main: an empty diff would prove nothing.
    if !succeeds(repo, &["merge-base", branch, main_ref]) {
        return BranchStatus::Unmerged;
    }
    let own = lines(&out(repo, &["diff", "--name-only", &format!("{main_ref}...{branch}")]));
    if own.is_empty() {
        return BranchStatus::Merged;
    }
    let source = filter_unique_source_files(&own);
    let compared = if source.is_empty() { own } else { source };
    if same_files(repo, branch, main_ref, &compared) { BranchStatus::Merged } else { BranchStatus::Unmerged }
}

fn same_files(repo: &Path, left: &str, right: &str, paths: &[String]) -> bool {
    let mut args = vec!["diff", "--quiet", left, right, "--"];
    args.extend(paths.iter().map(String::as_str));
    succeeds(repo, &args)
}

pub fn commit_status_from_repo(ports: &dyn BranchPorts, repo: &Path, commit: Option<&str>, main_ref: &str) -> CommitStatus {
    let Some(commit) = commit.filter(|c| !c.is_empty()) else { return CommitStatus::Gone };
    if !succeeds(repo, &["rev-parse", "--verify", "--quiet", &format!("{commit}^{{commit}}")]) {
        return CommitStatus::Gone;
    }
    let parents = out(repo, &["rev-list", "--parents", "-n", "1", commit]).split_whitespace().skip(1).count();
    // On a merge the second parent is the side it took in from main.
    let base = match parents {
        0 => None,
        1 => Some(format!("{commit}^")),
        _ => Some(format!("{commit}^2")),
    };
    // Asked of the last commit and of the whole work since the fork: undoing a branch of
    // several commits leaves the last patch alone unable to say so.
    let undone = |base: &str| ports.change_undone_on(repo, base, commit, main_ref) == Some(true);
    let landed = || {
        if base.as_deref().is_some_and(undone) || work_base_on_main(repo, commit, main_ref).is_some_and(|fork| undone(&fork)) {
            CommitStatus::Reverted
        } else {
            CommitStatus::Merged
        }
    };
    if commit_is_in(repo, commit, main_ref) == Some(true) {
        return landed();
    }
    if parents > 1 {
        return CommitStatus::Empty;
    }
    // A replayed commit keeps its author date and its subject.
    let head = out(repo, &["log", "-1", "--format=%at%x09%s", commit]);
    let head = head.trim();
    if let Some((_, subject)) = head.split_once('\t').filter(|(at, subject)| !at.is_empty() && !subject.is_empty()) {
        let twins = out(repo, &["log", main_ref, "-F", &format!("--grep={subject}"), "--format=%at%x09%s"]);
        if twins.split('\n').any(|l| l.trim() == head) {
            return landed();
        }
    }
    let mut diff = base.as_ref().map(|base| out(repo, &["diff", "--name-only", base, commit])).unwrap_or_default();
    if diff.trim().is_empty() {
        diff = out(repo, &["show", "--format=", "--name-only", commit]);
    }
    let changed = filter_unique_source_files(&lines(&diff));
    if changed.is_empty() {
        CommitStatus::Empty
    } else if same_files(repo, commit, main_ref, &changed) {
        CommitStatus::Merged
    } else {
        CommitStatus::Unmerged
    }
}

pub fn count_commits_ahead(repo: &Path, branch: Option<&str>, main_ref: &str) -> Option<u64> {
    let branch = branch.filter(|b| !b.is_empty())?;
    count_of(&out(repo, &["rev-list", "--count", &format!("{main_ref}..{branch}")]))
}

pub fn resolve_commit(repo: &Path, reference: &str) -> Option<String> {
    let sha = out(repo, &["rev-parse", "--verify", "--quiet", &format!("{reference}^{{commit}}")]);
    let sha = sha.trim();
    (sha.len() == 40 && is_object_id(sha)).then(|| sha.to_owned())
}

/// The paths of a `diff --name-only -z`, as pathspecs taken to the letter from the
/// root of the repository: the project may be a subfolder.
fn literal_paths(diff: &str) -> Vec<String> {
    diff.split('\0').filter(|p| !p.is_empty()).map(|p| format!(":(top,literal){p}")).collect()
}

/// `git -c core.precomposeunicode=false <args> -- <paths>`: macOS would compare
/// another spelling of an accented name.
fn on_literal(args: &[&str], paths: &[String]) -> Vec<String> {
    let head = ["-c", "core.precomposeunicode=false"].iter().chain(args).chain(&["--"]).map(|a| (*a).to_owned());
    head.chain(paths.iter().cloned()).collect()
}

pub(super) fn literal_git(repo: &Path, args: &[&str], paths: &[String]) -> crate::api::GitResult {
    let args = on_literal(args, paths);
    git(repo, &args.iter().map(String::as_str).collect::<Vec<_>>())
}

/// Every file the branch changed is byte for byte the same on main. A branch that
/// changes nothing is not "on main": it is empty, and the caller says so.
pub fn branch_content_is_on_main(repo: &Path, branch: &str, main_ref: &str) -> bool {
    let changed = literal_paths(&out(repo, &["diff", "--name-only", "-z", "--no-renames", &format!("{main_ref}...{branch}")]));
    !changed.is_empty() && literal_git(repo, &["diff", "--quiet", branch, main_ref], &changed).ok()
}

/// Main held the very content of the branch once, and has only built on it since.
pub fn branch_content_was_on_main(ports: &dyn BranchPorts, repo: &Path, branch: &str, main_ref: &str) -> bool {
    let base = out(repo, &["merge-base", main_ref, branch]);
    let base = base.trim();
    if base.is_empty() {
        return false;
    }
    let changed = literal_paths(&out(repo, &["diff", "--name-only", "-z", "--no-renames", base, branch]));
    if changed.is_empty() {
        // An empty list is also what a failed diff prints: the trees must agree.
        let tree = |reference: &str| out(repo, &["rev-parse", &format!("{reference}^{{tree}}")]).trim().to_owned();
        let of_base = tree(base);
        return is_object_id(&of_base) && of_base == tree(branch);
    }
    let range = format!("{base}..{main_ref}");
    let candidates = literal_git(repo, &["rev-list", "--first-parent", WAS_ON_MAIN_CANDIDATES, &range], &changed);
    for sha in lines(&candidates.stdout) {
        let same = succeeds(repo, &["merge-base", "--is-ancestor", base, &sha])
            && literal_git(repo, &["diff", "--quiet", branch, &sha], &changed).ok();
        if same {
            return ports.some_hunk_undone_on(repo, base, branch, main_ref, &changed) == Some(false);
        }
    }
    false
}

#[derive(Debug, Clone, Default, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct WorktreeDiffStat {
    pub commit: Option<String>,
    pub files_changed: u64,
    pub insertions: u64,
    pub deletions: u64,
}

fn empty_tree(cwd: &Path) -> Option<String> {
    let sha = out(cwd, &["hash-object", "-t", "tree", "/dev/null"]);
    Some(sha.trim().to_owned()).filter(|sha| is_object_id(sha))
}

/// The size of the branch's own work. `None` when git failed: no number, not a zero.
pub fn worktree_diff_stat(cwd: &Path, branch: Option<&str>, main_ref: &str) -> Option<WorktreeDiffStat> {
    let branch = match branch {
        Some(branch) => branch.to_owned(),
        None => out(cwd, &["symbolic-ref", "--quiet", "--short", "HEAD"]).trim().to_owned(),
    };
    if branch.is_empty() {
        return None;
    }
    let own = list_own_commits(cwd, &branch, &OwnCommitsOptions { main_ref, ..Default::default() })?;
    let (Some(head), Some(oldest)) = (own.first(), own.last()) else { return Some(WorktreeDiffStat::default()) };
    let base = resolve_commit(cwd, &format!("{oldest}^")).or_else(|| empty_tree(cwd))?;
    let mut stat = WorktreeDiffStat { commit: Some(head.clone()), ..Default::default() };
    for line in out(cwd, &["diff", "--numstat", &base, head]).split('\n').filter(|l| !l.trim().is_empty()) {
        let mut fields = line.split('\t').map(|n| n.trim().parse::<u64>().unwrap_or(0));
        stat.files_changed += 1;
        stat.insertions += fields.next().unwrap_or(0);
        stat.deletions += fields.next().unwrap_or(0);
    }
    Some(stat)
}
