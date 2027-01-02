//! `scripts/lib/git/own-commits.ts`: the commits of a branch that no other local
//! branch has. `None` always means "could not count", never "none".

use std::collections::{HashMap, HashSet};
use std::path::Path;

use serde::Serialize;

use super::base_ref::unrelated_origin;
use super::support::{count_of, git_with_stdin, lines};
use crate::api::{git, GitResult, TIMEOUT_CODE};
use crate::cleanup::RESIDUE_SUBJECT;

pub const INTEGRATION_BRANCH_PREFIX: &str = "topics/integrazione-";

#[derive(Debug, Clone, Copy)]
pub struct OwnCommitsOptions<'a> {
    pub main_ref: &'a str,
    /// The branches to subtract; `None` = listed now.
    pub others: Option<&'a [String]>,
    /// Branches of the same card: never subtracted.
    pub own_refs: &'a [String],
    pub own_ref_prefixes: &'a [String],
}

impl Default for OwnCommitsOptions<'_> {
    fn default() -> Self {
        OwnCommitsOptions { main_ref: "main", others: None, own_refs: &[], own_ref_prefixes: &[] }
    }
}

fn ref_name(name: &str) -> String {
    if name.starts_with("origin/") {
        format!("refs/remotes/{name}")
    } else if name.starts_with("refs/") {
        name.to_owned()
    } else {
        format!("refs/heads/{name}")
    }
}

pub fn resolve_main_ref(repo: &Path) -> String {
    let work = topics_server_core::work_branch::of(repo);
    let remote = format!("origin/{work}");
    let published = git(repo, &["rev-parse", "--verify", "--quiet", &format!("{remote}^{{commit}}")]).ok();
    if published && !unrelated_origin(repo, &work) { remote } else { work }
}

/// Is `commit` in the history of `reference`? `None` when git cannot tell.
pub fn commit_is_in(repo: &Path, commit: &str, reference: &str) -> Option<bool> {
    let sha = commit.trim();
    if sha.is_empty() { None } else { super::commit_is_ancestor(repo, sha, reference) }
}

/// The local branches to subtract, as full references.
pub fn other_local_branches(repo: &Path, branch: &str, opts: &OwnCommitsOptions) -> Option<Vec<String>> {
    let out = git(repo, &["for-each-ref", "--format=%(refname)", "refs/heads/"]);
    if !out.ok() {
        return None;
    }
    let mut excluded: HashSet<String> = [ref_name(branch), ref_name(opts.main_ref)].into();
    excluded.extend(opts.own_refs.iter().map(|r| ref_name(r)));
    let mut prefixes = vec![ref_name(INTEGRATION_BRANCH_PREFIX)];
    prefixes.extend(opts.own_ref_prefixes.iter().filter(|p| !p.is_empty()).map(|p| ref_name(p)));
    let kept = |r: &String| !excluded.contains(r) && !prefixes.iter().any(|p| r.starts_with(p.as_str()));
    Some(without_integrators(repo, branch, opts.main_ref, lines(&out.stdout).into_iter().filter(kept).collect()))
}

/// Drops the refs that only INTEGRATED this branch: they hold its tip, but not on their
/// own first-parent chain, so a merge commit brought it in. A train or group branch merging
/// several cards is not the author of their commits, and subtracting it left every one of
/// them with none. A branch this one was born from does not hold the tip, and one born from
/// this one holds it on its first-parent chain: both are still subtracted.
///
/// The tip is the newest commit of the branch's own chain that is neither a merge (a
/// realign on main moves the ref past what the integrator merged) nor pruning residue.
/// Whatever git cannot answer keeps the ref, the cautious side.
fn without_integrators(repo: &Path, branch: &str, main_ref: &str, others: Vec<String>) -> Vec<String> {
    if others.is_empty() {
        return others;
    }
    let main = ref_name(main_ref);
    let grep = format!("--grep={RESIDUE_SUBJECT}");
    let range = format!("{main}..{}", ref_name(branch));
    let probe = git(repo, &["rev-list", "--first-parent", "--no-merges", "--max-count=1", "--fixed-strings", &grep, "--invert-grep", &range]);
    let tip = probe.ok().then(|| lines(&probe.stdout).into_iter().next()).flatten();
    let Some(tip) = tip.filter(|t| t.len() >= 40 && t.bytes().all(|b| b.is_ascii_hexdigit())) else { return others };
    let holding = git(repo, &["for-each-ref", "--format=%(objectname) %(refname)", &format!("--contains={tip}"), "refs/heads/"]);
    if !holding.ok() {
        return others;
    }
    let asked: HashSet<&str> = others.iter().map(String::as_str).collect();
    let holding = lines(&holding.stdout);
    let holders: Vec<(&str, &str)> = holding.iter().filter_map(|l| l.split_once(' ')).filter(|(_, name)| asked.contains(name)).collect();
    let integrators: HashSet<String> = merged_in(repo, &main, &tip, &holders).into_iter().map(str::to_owned).collect();
    others.into_iter().filter(|other| !integrators.contains(other)).collect()
}

/// Of these branches (tip, name), all holding `commit`, the ones whose own first-parent
/// chain past main does not pass through it. Read for all of them at once: one process for
/// each was hundreds for every card, in a repository that keeps the branches of its cards.
fn merged_in<'a>(repo: &Path, main: &str, commit: &str, holders: &[(&str, &'a str)]) -> Vec<&'a str> {
    if holders.is_empty() {
        return Vec::new();
    }
    let tips: String = holders.iter().map(|(tip, _)| format!("{tip}\n")).collect();
    let chains = git_with_stdin(repo, &["rev-list", "--first-parent", "--parents", "--stdin"], format!("^{main}\n{tips}"));
    if chains.code == TIMEOUT_CODE {
        return Vec::new();
    }
    if !chains.ok() {
        // One unreadable branch fails them all: only that one must go without an answer.
        return match holders {
            [_] => Vec::new(),
            _ => holders.chunks(holders.len().div_ceil(2)).flat_map(|half| merged_in(repo, main, commit, half)).collect(),
        };
    }
    let before: HashMap<&str, Option<&str>> = chains.stdout.lines().filter_map(|l| {
        let mut ids = l.split_whitespace();
        Some((ids.next()?, ids.next()))
    }).collect();
    // Chains of branches born one from another share their tail: each commit is walked once.
    let mut passes: HashMap<&str, bool> = HashMap::from([(commit, true)]);
    let mut through = |tip: &str| {
        let (mut walked, mut at) = (Vec::new(), before.get_key_value(tip).map(|(id, _)| *id));
        let found = loop {
            let Some(id) = at else { break false };
            if let Some(known) = passes.get(id) {
                break *known;
            }
            let Some(parent) = before.get(id) else { break false };
            walked.push(id);
            at = *parent;
        };
        passes.extend(walked.into_iter().map(|id| (id, found)));
        found
    };
    holders.iter().filter(|(tip, _)| !through(*tip)).map(|(_, name)| *name).collect()
}

/// `^ref` lines for `rev-list --stdin`: a thousand references do not fit in argv on Windows.
pub fn exclude_stdin(refs: &[String]) -> String {
    refs.iter().map(|r| format!("^{r}\n")).collect()
}

/// `rev-list` over `main..branch` less `others`. The rescue commit of the cleanup
/// is nobody's delivery, so it never counts.
fn rev_list(repo: &Path, branch: &str, main_ref: &str, others: &[String], count: bool) -> GitResult {
    let grep = format!("--grep={RESIDUE_SUBJECT}");
    let range = format!("{}..{}", ref_name(main_ref), ref_name(branch));
    let mut args = vec!["rev-list"];
    if count {
        args.push("--count");
    }
    args.extend(["--fixed-strings", &grep, "--invert-grep", &range]);
    if others.is_empty() {
        return git(repo, &args);
    }
    args.push("--stdin");
    let refs: Vec<String> = others.iter().map(|r| ref_name(r)).collect();
    git_with_stdin(repo, &args, exclude_stdin(&refs))
}

/// Without the list to subtract there is no answer: `main..branch` alone would claim
/// the work of others.
fn resolve_others(repo: &Path, branch: &str, opts: &OwnCommitsOptions) -> Option<Vec<String>> {
    opts.others.map(<[String]>::to_vec).or_else(|| other_local_branches(repo, branch, opts))
}

/// Full ids, newest first.
pub fn list_own_commits(repo: &Path, branch: &str, opts: &OwnCommitsOptions) -> Option<Vec<String>> {
    let others = resolve_others(repo, branch, opts)?;
    let out = rev_list(repo, branch, opts.main_ref, &others, false);
    out.ok().then(|| lines(&out.stdout))
}

pub fn count_own_commits(repo: &Path, branch: &str, opts: &OwnCommitsOptions) -> Option<u64> {
    let others = resolve_others(repo, branch, opts)?;
    let out = rev_list(repo, branch, opts.main_ref, &others, true);
    if out.ok() { count_of(&out.stdout) } else { None }
}

/// What a land would bring, and how much of it belongs to the branch.
#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct AheadSplit {
    pub ahead: Vec<String>,
    pub own: Vec<String>,
    pub others: Vec<String>,
}

pub fn split_ahead_commits(repo: &Path, branch: &str, opts: &OwnCommitsOptions) -> Option<AheadSplit> {
    let others = resolve_others(repo, branch, opts)?;
    let out = rev_list(repo, branch, opts.main_ref, &[], false);
    if !out.ok() {
        return None;
    }
    let ahead = lines(&out.stdout);
    let own = if others.is_empty() {
        ahead.clone()
    } else {
        list_own_commits(repo, branch, &OwnCommitsOptions { others: Some(&others), ..*opts })?
    };
    Some(AheadSplit { ahead, own, others })
}

#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct DeliveryPointer {
    pub branch: String,
    /// `None` = checked, no code was produced.
    pub commit: Option<String>,
}

/// `None` = could not look: a delivery already recorded must not be overwritten.
pub fn delivery_pointer(repo: &Path, branch: &str, opts: &OwnCommitsOptions) -> Option<DeliveryPointer> {
    let own = list_own_commits(repo, branch, opts)?;
    Some(DeliveryPointer { branch: branch.to_owned(), commit: own.into_iter().next() })
}

/// `TaskFile` of `shared/task-labels.ts`.
#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct TaskFile {
    pub path: String,
    /// Born in one of these commits.
    pub added: bool,
}

/// One `git show --name-status --format= --no-renames` per commit, newest first.
pub fn merge_name_status<S: AsRef<str>>(outputs: &[S]) -> Vec<TaskFile> {
    let mut files: Vec<TaskFile> = Vec::new();
    let mut at: HashMap<&str, usize> = HashMap::new();
    for line in outputs.iter().flat_map(|out| out.as_ref().split('\n')) {
        let Some((status, path)) = line.split_once('\t') else { continue };
        let (status, path) = (status.trim(), path.trim());
        if status.is_empty() || path.is_empty() {
            continue;
        }
        let index = *at.entry(path).or_insert_with(|| {
            files.push(TaskFile { path: path.to_owned(), added: false });
            files.len() - 1
        });
        if status == "A" {
            files[index].added = true;
        }
    }
    files
}

#[cfg(test)]
mod tests {
    use super::*;

    fn run(repo: &Path, args: &[&str]) {
        let who = ["-c", "user.name=t", "-c", "user.email=t@example.invalid", "-c", "commit.gpgsign=false"];
        let done = std::process::Command::new("git").arg("-C").arg(repo).args(who).args(args).output().expect("git");
        assert!(done.status.success(), "git {args:?}: {}", String::from_utf8_lossy(&done.stderr));
    }

    /// @covers LAND-02
    #[test]
    fn a_branch_that_merged_the_card_is_not_subtracted_and_one_born_from_it_is() {
        let repo = std::env::temp_dir().join(format!("own-commits-integrator-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&repo);
        std::fs::create_dir_all(&repo).expect("folder");
        let commit = |file: &str| {
            std::fs::write(repo.join(file), "x\n").expect("file");
            run(&repo, &["add", file]);
            run(&repo, &["commit", "-qm", file]);
        };
        run(&repo, &["init", "-q", "-b", "main"]);
        commit("base");
        run(&repo, &["switch", "-qc", "card"]);
        commit("work");
        run(&repo, &["switch", "-qc", "child"]);
        commit("more");
        run(&repo, &["switch", "-qc", "train", "main"]);
        commit("other");
        run(&repo, &["merge", "--no-ff", "-qm", "merge card", "card"]);
        let opts = OwnCommitsOptions { main_ref: "main", ..OwnCommitsOptions::default() };
        assert_eq!(other_local_branches(&repo, "card", &opts), Some(vec!["refs/heads/child".to_string()]));
        std::fs::remove_dir_all(&repo).expect("removed");
    }
}
