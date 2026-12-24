//! `server/services/own-commits.ts`: which commits are a branch's OWN, as opposed
//! to inherited from the checkout it was born in.
//!
//! An inherited commit is reachable from another local branch too, one made here
//! is not: `main..branch` minus the other branches leaves the card's work.
//!
//! `None` is always "cannot tell", never "none": on the first nothing is touched,
//! on the second the void is recorded.

use std::path::Path;

use serde::Serialize;
use topics_server_files::exec;

use crate::api::{git, GitResult, QUERY, TIMEOUT_CODE};
use crate::cleanup::RESIDUE_SUBJECT;

/// The board's integration branches hold the cards' own commits by construction:
/// they are never another session's work.
pub const INTEGRATION_BRANCH_PREFIX: &str = "topics/integrazione-";

#[derive(Debug, Clone, Copy)]
pub struct OwnCommitsOptions<'a> {
    pub main_ref: &'a str,
    /// The other branches, when the caller has them already. An empty list says
    /// "no other branch", not "cannot tell".
    pub others: Option<&'a [String]>,
    /// Branches of this card's previous attempts, short or full names: not subtracted.
    pub own_refs: &'a [String],
    /// Name prefixes that are this card's own by construction.
    pub own_ref_prefixes: &'a [String],
}

impl Default for OwnCommitsOptions<'_> {
    fn default() -> Self {
        Self { main_ref: "main", others: None, own_refs: &[], own_ref_prefixes: &[] }
    }
}

/// 0 is yes and 1 is no; any other code (128, the deadline) is "cannot tell".
/// `run_git` also says 1 when git did not start, with the reason in `stderr`,
/// while the questions asked here print nothing on a real no.
pub(super) fn yes_no(out: &GitResult) -> Option<bool> {
    match out.code {
        0 => Some(true),
        1 if out.stderr.trim().is_empty() => Some(false),
        _ => None,
    }
}

/// Full names, so that a branch called like a file is not ambiguous in a range.
fn ref_name(name: &str) -> String {
    if name.starts_with("origin/") {
        format!("refs/remotes/{name}")
    } else if name.starts_with("refs/") {
        name.to_owned()
    } else {
        format!("refs/heads/{name}")
    }
}

fn lines(out: &str) -> Vec<String> {
    out.split('\n').map(str::trim).filter(|l| !l.is_empty()).map(str::to_owned).collect()
}

/// `api::git` with a text on stdin, which `run_git` does not take.
fn git_with_stdin(cwd: &Path, args: &[&str], stdin: String) -> GitResult {
    if !cwd.is_dir() {
        let stderr = format!("fatal: cannot change to '{}': No such file or directory\n", cwd.display());
        return GitResult { code: 128, stdout: String::new(), stderr };
    }
    let argv: Vec<&str> = std::iter::once("git").chain(args.iter().copied()).collect();
    let run = exec::Run { cwd: Some(cwd.to_path_buf()), env: Vec::new(), stdin: Some(stdin.into_bytes()) };
    match exec::run(&argv, run, QUERY) {
        Ok(out) => GitResult { code: out.code.unwrap_or(TIMEOUT_CODE), stdout: out.stdout, stderr: out.stderr },
        Err(error) => GitResult { code: 1, stdout: String::new(), stderr: error.to_string() },
    }
}

/// `origin/main` when this checkout has one, the local `main` otherwise: the local
/// one moves only at land time and can be days behind.
pub fn resolve_main_ref(repo: &Path) -> Result<&'static str, String> {
    let out = git(repo, &["rev-parse", "--verify", "--quiet", "origin/main^{commit}"]);
    match yes_no(&out) {
        Some(true) => Ok("origin/main"),
        Some(false) => Ok("main"),
        None => Err(format!("git rev-parse origin/main è uscito {}: {}", out.code, out.stderr.trim())),
    }
}

/// Is the commit inside `reference`? Asked of the commit and not of the branch,
/// which is pruned after a land while the commit stays.
pub fn commit_is_in(repo: &Path, commit: &str, reference: &str) -> Option<bool> {
    let sha = commit.trim();
    if sha.is_empty() {
        return None;
    }
    yes_no(&git(repo, &["merge-base", "--is-ancestor", sha, reference]))
}

/// The local branches to subtract: all but this one, main, the card's own and the
/// integration ones. Full names.
pub fn other_local_branches(repo: &Path, branch: &str, options: &OwnCommitsOptions) -> Option<Vec<String>> {
    let out = git(repo, &["for-each-ref", "--format=%(refname)", "refs/heads/"]);
    if !out.ok() {
        return None;
    }
    let mut excluded = vec![ref_name(branch), ref_name(options.main_ref)];
    excluded.extend(options.own_refs.iter().map(|r| ref_name(r)));
    let mut prefixes = vec![ref_name(INTEGRATION_BRANCH_PREFIX)];
    prefixes.extend(options.own_ref_prefixes.iter().filter(|p| !p.is_empty()).map(|p| ref_name(p)));
    let mut found = lines(&out.stdout);
    found.retain(|r| !excluded.contains(r) && !prefixes.iter().any(|p| r.starts_with(p.as_str())));
    Some(found)
}

/// `^ref` lines for `rev-list --stdin`: a thousand refs stay out of argv. A `--not`
/// before `--stdin` would not apply to them.
pub fn exclude_stdin(refs: &[String]) -> String {
    refs.iter().map(|r| format!("^{r}\n")).collect()
}

/// `rev-list` over the branch's own range. The commits made by the cleanup to save
/// uncommitted files are not a delivery, and are left out.
fn own_rev_list(repo: &Path, branch: &str, options: &OwnCommitsOptions, flags: &[&str]) -> Option<GitResult> {
    let others = match options.others {
        Some(others) => others.to_vec(),
        // Without the list, `main..branch` alone would claim somebody else's work.
        None => other_local_branches(repo, branch, options)?,
    };
    let grep = format!("--grep={RESIDUE_SUBJECT}");
    let range = format!("{}..{}", ref_name(options.main_ref), ref_name(branch));
    let mut args = vec!["rev-list"];
    args.extend_from_slice(flags);
    args.extend(["--fixed-strings", grep.as_str(), "--invert-grep", range.as_str()]);
    if others.is_empty() {
        return Some(git(repo, &args));
    }
    args.push("--stdin");
    let refs: Vec<String> = others.iter().map(|r| ref_name(r)).collect();
    Some(git_with_stdin(repo, &args, exclude_stdin(&refs)))
}

/// The own commits of the branch, newest first, full ids. Empty: verified, none.
pub fn list_own_commits(repo: &Path, branch: &str, options: &OwnCommitsOptions) -> Option<Vec<String>> {
    let out = own_rev_list(repo, branch, options, &[])?;
    out.ok().then(|| lines(&out.stdout))
}

/// How many they are.
pub fn count_own_commits(repo: &Path, branch: &str, options: &OwnCommitsOptions) -> Option<u64> {
    let out = own_rev_list(repo, branch, options, &["--count"])?;
    if !out.ok() {
        return None;
    }
    parse_count(&out.stdout)
}

/// Digits only: `parse` alone would take a leading `+`.
pub(super) fn parse_count(text: &str) -> Option<u64> {
    let text = text.trim();
    text.bytes().all(|b| b.is_ascii_digit()).then(|| text.parse().ok()).flatten()
}

/// What a card delivered: its branch and its most recent OWN commit.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct DeliveryPointer {
    pub branch: String,
    /// `None`: verified, this card made no code.
    pub commit: Option<String>,
}

/// `None` when nobody could look: a delivery already recorded must stay.
pub fn delivery_pointer(repo: &Path, branch: &str, options: &OwnCommitsOptions) -> Option<DeliveryPointer> {
    let own = list_own_commits(repo, branch, options)?;
    Some(DeliveryPointer { branch: branch.to_owned(), commit: own.into_iter().next() })
}
