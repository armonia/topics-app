//! `services/merged-pr-files.ts`: is a squash-merged branch on main? Asked of
//! its pull request, not of main's tip: a merge queue squashes, so the branch's
//! commits are never ancestors of main, and one later edit of a shared file made
//! a landed card read "NOT merged".
//!
//! The rule: the branch has a pull request merged into the default branch, and
//! every file the branch changed is identical in the merge commit, or the branch
//! replayed on main as it was just before the merge gives the merge commit's
//! tree. A branch that took main again after the merge is compared with the point
//! it shares with main; a merge main no longer holds (a revert) keeps the
//! branch. A lookup that fails proves nothing.

use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex, PoisonError};

use super::{branch_status_from_repo, commit_is_ancestor, published_main_ref, BranchStatus};
use crate::api::{git, run_git, GitResult, LONG};

/// A merged pull request of a branch.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct MergedPull {
    pub number: i64,
    pub merge_commit: String,
    pub head: Option<String>,
    pub into_default: bool,
}

/// The merged pull requests of a branch, newest first.
pub type MergedPrLookup = Arc<dyn Fn(&Path, &str) -> Result<Vec<MergedPull>, String> + Send + Sync>;

/// The files of a branch that its merged pull request did not put on main as they are.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct MergedPrDifference {
    pub pr: i64,
    pub merge_commit: String,
    pub files: Vec<String>,
    /// Main took the merged changes to these files back afterwards.
    pub reverted: bool,
    /// The branch took main after the merge.
    pub took_main: bool,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum MergedPrVerdict {
    OnMain { pr: i64, merge_commit: String },
    Differs(MergedPrDifference),
    /// No merged pull request, or nobody could tell.
    Unknown,
}

/// The paths of a `git diff`; `None` when git failed, never an empty "no difference".
fn diff_names(repo: &Path, range: &[&str], paths: &[String]) -> Option<Vec<String>> {
    // `top` and `diff.relative=false`: the names are from the repository root.
    let literal: Vec<String> = paths.iter().map(|p| format!(":(top,literal){p}")).collect();
    let mut args = vec!["-c", "core.precomposeunicode=false", "-c", "diff.relative=false", "diff", "--name-only", "-z", "--no-renames"];
    args.extend_from_slice(range);
    args.push("--");
    args.extend(literal.iter().map(String::as_str));
    let out = git(repo, &args);
    out.ok().then(|| out.stdout.split('\0').filter(|p| !p.is_empty()).map(str::to_string).collect())
}

fn first_line(out: &GitResult) -> String {
    out.stdout.split('\n').next().unwrap_or("").trim().to_string()
}

fn is_ancestor(repo: &Path, a: &str, b: &str) -> bool {
    git(repo, &["merge-base", "--is-ancestor", a, b]).code == 0
}

/// What the merge commit holds differently from `rev` replayed on the commit
/// before it. `at_tip` answers when the replay cannot.
fn still_differing(repo: &Path, rev: &str, merge: &str, at_tip: Vec<String>) -> Vec<String> {
    let replay = git(repo, &["merge-tree", "--write-tree", &format!("{merge}^"), rev]);
    if replay.code != 0 && replay.code != 1 {
        return at_tip;
    }
    let Some(files) = diff_names(repo, &[&first_line(&replay), merge], &[]) else { return at_tip };
    // A conflicted binary keeps main's side: no difference proves nothing.
    if replay.code == 1 && files.is_empty() { at_tip } else { files }
}

/// The files whose merged change main no longer holds. `None` when git could not tell.
fn undone_on_main(repo: &Path, merge: &str, main: &str) -> Option<Vec<String>> {
    let merged = diff_names(repo, &[&format!("{merge}^"), merge], &[])?;
    // A fixed author and date, so the probe is one object however often it is asked.
    let env: Vec<(String, String)> = ["AUTHOR", "COMMITTER"]
        .iter()
        .flat_map(|who| [("NAME", "topics"), ("EMAIL", "topics@localhost"), ("DATE", "@0 +0000")].map(|(k, v)| (format!("GIT_{who}_{k}"), v.to_string())))
        .collect();
    let probe = run_git(repo, &["commit-tree", &format!("{merge}^^{{tree}}"), "-p", merge, "-m", "revert probe"], env, LONG);
    if !probe.ok() {
        return None;
    }
    let replay = git(repo, &["merge-tree", "--write-tree", "--name-only", "-z", main, probe.stdout.trim()]);
    if replay.code != 0 && replay.code != 1 {
        return None;
    }
    let mut parts = replay.stdout.split('\0');
    let tree = parts.next().unwrap_or("").trim().to_string();
    let conflicted: HashSet<&str> = parts.take_while(|p| !p.is_empty()).collect();
    let undoable = diff_names(repo, &[main, &tree], &[])?;
    // A file main renamed is under its new name, not taken back.
    let moves = git(repo, &["-c", "core.precomposeunicode=false", "diff", "--name-status", "-z", "-M", "--diff-filter=R", merge, main]);
    if !moves.ok() {
        return None;
    }
    let renamed: HashSet<&str> = moves.stdout.split('\0').skip(1).step_by(3).collect();
    let changes: HashSet<&str> = undoable.iter().map(String::as_str).collect();
    Some(merged.into_iter().filter(|f| !changes.contains(f.as_str()) && !conflicted.contains(f.as_str()) && !renamed.contains(f.as_str())).collect())
}

fn own_files_since_main(repo: &Path, tip: &str, main: &str) -> Option<Vec<String>> {
    let shared = git(repo, &["merge-base", main, tip]);
    if !shared.ok() {
        return None;
    }
    diff_names(repo, &[shared.stdout.trim(), tip], &[])
}

/// The files of the branch the squash did not put on main; `None` when git cannot say.
fn missing_from_merge(repo: &Path, tip: &str, merge: &str, head: Option<&str>) -> Option<Vec<String>> {
    let base = git(repo, &["merge-base", &format!("{merge}^"), tip]);
    if !base.ok() {
        return None;
    }
    let from = base.stdout.trim().to_string();
    let mut changed = diff_names(repo, &[&from, tip], &[])?;
    // Also what the merged head had changed: a commit added later that takes a
    // change back leaves that file equal to the base.
    for file in head.and_then(|head| diff_names(repo, &[&from, head], &[])).unwrap_or_default() {
        if !changed.contains(&file) {
            changed.push(file);
        }
    }
    // An empty list is not a proof.
    if changed.is_empty() {
        return None;
    }
    let at_tip = diff_names(repo, &[tip, merge], &changed)?;
    if at_tip.is_empty() {
        return Some(at_tip);
    }
    // The merged head when the branch is only behind it.
    let replayed = head.filter(|head| is_ancestor(repo, tip, head)).unwrap_or(tip);
    Some(still_differing(repo, replayed, merge, at_tip))
}

/// The merge commit is in this clone and on the published main; one fetch when it is not.
fn merge_commit_on_main(repo: &Path, sha: &str) -> bool {
    let is_in = || commit_is_ancestor(repo, sha, &published_main_ref(repo)) == Some(true);
    if is_in() {
        return true;
    }
    run_git(repo, &["fetch", "--quiet", "--no-tags", "origin"], Vec::new(), LONG);
    is_in()
}

/// What the merged pull requests of `branch` say about the work on it.
pub fn check_merged_pr(repo: &Path, branch: &str, pulls: &[MergedPull]) -> MergedPrVerdict {
    let tip = format!("refs/heads/{branch}");
    let mut verdict = MergedPrVerdict::Unknown;
    // Newest first. Any of them may carry the branch.
    for pr in pulls.iter().filter(|pr| pr.into_default && !pr.merge_commit.is_empty()) {
        let merge = pr.merge_commit.as_str();
        if !merge_commit_on_main(repo, merge) {
            continue;
        }
        let main = published_main_ref(repo);
        let took_main = is_ancestor(repo, merge, &tip);
        let files = if took_main { own_files_since_main(repo, &tip, &main) } else { missing_from_merge(repo, &tip, merge, pr.head.as_deref()) };
        let Some(files) = files else { continue };
        let difference = |files, reverted| MergedPrDifference { pr: pr.number, merge_commit: merge.to_string(), files, reverted, took_main };
        if files.is_empty() {
            let Some(undone) = undone_on_main(repo, merge, &main) else { continue };
            if undone.is_empty() {
                return MergedPrVerdict::OnMain { pr: pr.number, merge_commit: merge.to_string() };
            }
            return MergedPrVerdict::Differs(MergedPrDifference { took_main: false, ..difference(undone, true) });
        }
        if verdict == MergedPrVerdict::Unknown {
            verdict = MergedPrVerdict::Differs(difference(files, false));
        }
    }
    verdict
}

/// The sentence a warning adds when the pull request was merged and some files are not in it.
pub fn difference_note(d: &MergedPrDifference) -> String {
    let shown = d.files.iter().take(10).map(|f| format!("`{f}`")).collect::<Vec<_>>().join(", ");
    let rest = if d.files.len() > 10 { format!(" e altri {}", d.files.len() - 10) } else { String::new() }; // allow-italian: note on the card
    let (pr, merge) = (d.pr, d.merge_commit.get(..10).unwrap_or(&d.merge_commit));
    if d.reverted {
        return format!("la PR #{pr} è unita (`{merge}`), ma main non contiene più le sue modifiche a: {shown}{rest}"); // allow-italian: note on the card
    }
    if d.took_main {
        return format!("la PR #{pr} è unita (`{merge}`) e il ramo ha poi ripreso main, ma main non ha le sue modifiche a: {shown}{rest}"); // allow-italian: note on the card
    }
    let which = if d.files.len() == 1 { "questo file è diverso" } else { "questi file sono diversi" }; // allow-italian: note on the card
    format!("la PR #{pr} è unita (`{merge}`), ma {which} dal commit di unione: {shown}{rest}") // allow-italian: note on the card
}

/// The branch status the cleanups read: `branch_status_from_repo`, then the
/// merged pull request for a branch that looks outside main.
#[derive(Default)]
pub struct MergedBranchReader {
    differences: Mutex<HashMap<(PathBuf, String), MergedPrDifference>>,
}

impl MergedBranchReader {
    pub fn status(&self, repo: &Path, branch: &str, lookup: impl FnOnce(&Path, &str) -> Result<Vec<MergedPull>, String>) -> BranchStatus {
        let status = branch_status_from_repo(repo, Some(branch), "main");
        let key = (repo.to_path_buf(), branch.to_string());
        self.differences.lock().unwrap_or_else(PoisonError::into_inner).remove(&key);
        if status != BranchStatus::Unmerged {
            return status;
        }
        let Ok(pulls) = lookup(repo, branch) else { return status };
        match check_merged_pr(repo, branch, &pulls) {
            MergedPrVerdict::OnMain { .. } => BranchStatus::Merged,
            MergedPrVerdict::Differs(difference) => {
                self.differences.lock().unwrap_or_else(PoisonError::into_inner).insert(key, difference);
                status
            }
            MergedPrVerdict::Unknown => status,
        }
    }

    /// Answers for the last `status` asked of the same branch.
    pub fn note(&self, repo: &Path, branch: &str) -> Option<String> {
        let differences = self.differences.lock().unwrap_or_else(PoisonError::into_inner);
        differences.get(&(repo.to_path_buf(), branch.to_string())).map(difference_note)
    }
}
