//! `server/services/merged-pr-files.ts`: is a squash-merged branch on main? Asked
//! of its pull request, because a squash leaves no commit of the branch on main and
//! a later edit of a shared file makes the branch read "not merged" forever.
//!
//! The rule: every file the branch changed is the same in the merge commit, or the
//! branch replayed on main as it was just before gives the merge commit's tree. A
//! merge that main took back keeps the branch. A lookup that fails proves nothing.

use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::sync::{Mutex, MutexGuard, PoisonError};

use serde::{Deserialize, Serialize};

use super::status::literal_git;
use super::{branch_status_from_repo, commit_is_in, published_main_ref, BranchStatus};
use crate::api::{git, run_git, QUERY};
use crate::ports::MergedPullPorts;

/// A pull request that was merged.
#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MergedPull {
    pub number: u64,
    pub merge_commit: Option<String>,
    pub head_ref_oid: Option<String>,
    pub into_default: bool,
}

/// The files of a branch that its merged pull request did not put on main as they are.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MergedPrDifference {
    pub pr: u64,
    pub merge_commit: String,
    pub files: Vec<String>,
    /// Main took the merged changes to these files back afterwards (a revert).
    #[serde(skip)]
    pub reverted: bool,
    /// The branch took main after the merge: the files are compared with main.
    #[serde(skip)]
    pub took_main: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(tag = "state", rename_all = "kebab-case", rename_all_fields = "camelCase")]
pub enum MergedPrVerdict {
    OnMain { pr: u64, merge_commit: String },
    Differs(MergedPrDifference),
    /// No merged pull request, or nobody could tell.
    Unknown,
}

/// NUL-separated paths of `git diff`; `None` when git failed, never "no difference".
/// The names are from the root of the repository: `repo` may be below it.
fn diff_names(repo: &Path, range: &[&str], paths: &[String]) -> Option<Vec<String>> {
    let mut args = vec!["-c", "diff.relative=false", "diff", "--name-only", "-z", "--no-renames"];
    args.extend_from_slice(range);
    let out = literal_git(repo, &args, &paths.iter().map(|p| format!(":(top,literal){p}")).collect::<Vec<_>>());
    out.ok().then(|| out.stdout.split('\0').filter(|p| !p.is_empty()).map(str::to_owned).collect())
}

/// What the merge commit holds differently from `rev` replayed on the commit before
/// it. `at_tip` is the answer when the replay cannot say.
fn still_differing(repo: &Path, rev: &str, merge: &str, at_tip: Vec<String>) -> Vec<String> {
    let replay = git(repo, &["merge-tree", "--write-tree", &format!("{merge}^"), rev]);
    if !matches!(replay.code, 0 | 1) {
        return at_tip;
    }
    let tree = replay.stdout.split('\n').next().unwrap_or_default().trim();
    match diff_names(repo, &[tree, merge], &[]) {
        // A conflicted binary keeps main's side: no difference proves nothing.
        Some(files) if replay.code == 0 || !files.is_empty() => files,
        _ => at_tip,
    }
}

/// A fixed author and date: the probe is one object however often it is asked.
fn probe_env() -> Vec<(String, String)> {
    ["AUTHOR", "COMMITTER"]
        .iter()
        .flat_map(|who| [("NAME", "topics"), ("EMAIL", "topics@localhost"), ("DATE", "@0 +0000")].map(|(what, value)| (format!("GIT_{who}_{what}"), value.to_owned())))
        .collect()
}

/// The files whose merged change main no longer holds: merging a revert of `merge`
/// into main changes nothing for them. `None` when git could not tell.
fn undone_on_main(repo: &Path, merge: &str, main: &str) -> Option<Vec<String>> {
    let merged = diff_names(repo, &[&format!("{merge}^"), merge], &[])?;
    let probe = run_git(repo, &["commit-tree", &format!("{merge}^^{{tree}}"), "-p", merge, "-m", "revert probe"], probe_env(), QUERY);
    if !probe.ok() {
        return None;
    }
    let replay = git(repo, &["merge-tree", "--write-tree", "--name-only", "-z", main, probe.stdout.trim()]);
    if !matches!(replay.code, 0 | 1) {
        return None;
    }
    // The tree, the conflicted files, an empty field, then git's messages.
    let mut fields = replay.stdout.split('\0');
    let tree = fields.next().unwrap_or_default().trim();
    let conflicted: HashSet<&str> = fields.take_while(|f| !f.is_empty()).collect();
    let undoable: HashSet<String> = diff_names(repo, &[main, tree], &[])?.into_iter().collect();
    // A file main renamed is under its new name, not taken back.
    let moves = git(repo, &["-c", "core.precomposeunicode=false", "diff", "--name-status", "-z", "-M", "--diff-filter=R", merge, main]);
    if !moves.ok() {
        return None;
    }
    let renamed: HashSet<&str> = moves.stdout.split('\0').skip(1).step_by(3).collect();
    let undone = |f: &String| !undoable.contains(f) && !conflicted.contains(f.as_str()) && !renamed.contains(f.as_str());
    Some(merged.into_iter().filter(undone).collect())
}

/// The branch's own files when it took main after the merge.
fn own_files_since_main(repo: &Path, tip: &str, main: &str) -> Option<Vec<String>> {
    let shared = git(repo, &["merge-base", main, tip]);
    shared.ok().then(|| diff_names(repo, &[shared.stdout.trim(), tip], &[])).flatten()
}

/// The files of the branch the squash did not put on main; `None` when git cannot say.
fn missing_from_merge(repo: &Path, tip: &str, merge: &str, head: Option<&str>) -> Option<Vec<String>> {
    let base = git(repo, &["merge-base", &format!("{merge}^"), tip]);
    if !base.ok() {
        return None;
    }
    let from = base.stdout.trim();
    let mut changed = diff_names(repo, &[from, tip], &[])?;
    // Also what the merged head had changed: a later commit that takes a change back
    // leaves that file equal to the base, and absent from the list above.
    for file in head.and_then(|head| diff_names(repo, &[from, head], &[])).unwrap_or_default() {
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
    // A branch only behind the merged head is replayed as that head: commits added to
    // the pull request elsewhere are not work missing from main.
    let behind = head.filter(|head| git(repo, &["merge-base", "--is-ancestor", tip, head]).ok());
    Some(still_differing(repo, behind.unwrap_or(tip), merge, at_tip))
}

/// The merge commit is in this clone and on the published main; one fetch when it is not (yet).
fn merge_commit_on_main(repo: &Path, sha: &str, fetch: &dyn Fn()) -> bool {
    let is_in = || commit_is_in(repo, sha, &published_main_ref(repo)) == Some(true);
    is_in() || {
        fetch();
        is_in()
    }
}

/// What the merged pull requests of `branch`, newest first, say about the work on it.
/// Any of them may carry it: a later one must not hide the one that did.
pub fn check_merged_pr(repo: &Path, branch: &str, pulls: &[MergedPull], fetch: &dyn Fn()) -> MergedPrVerdict {
    let tip = format!("refs/heads/{branch}");
    let mut verdict = MergedPrVerdict::Unknown;
    for pull in pulls.iter().filter(|p| p.into_default) {
        let Some(merge) = pull.merge_commit.as_deref().filter(|m| !m.is_empty()) else { continue };
        if !merge_commit_on_main(repo, merge, fetch) {
            continue;
        }
        let main = published_main_ref(repo);
        let took_main = git(repo, &["merge-base", "--is-ancestor", merge, &tip]).ok();
        let files = if took_main {
            own_files_since_main(repo, &tip, &main)
        } else {
            missing_from_merge(repo, &tip, merge, pull.head_ref_oid.as_deref().filter(|h| !h.is_empty()))
        };
        let Some(files) = files else { continue };
        let (pr, merge_commit) = (pull.number, merge.to_owned());
        if files.is_empty() {
            let Some(files) = undone_on_main(repo, merge, &main) else { continue };
            if files.is_empty() {
                return MergedPrVerdict::OnMain { pr, merge_commit };
            }
            return MergedPrVerdict::Differs(MergedPrDifference { pr, merge_commit, files, reverted: true, took_main });
        }
        if verdict == MergedPrVerdict::Unknown {
            verdict = MergedPrVerdict::Differs(MergedPrDifference { pr, merge_commit, files, reverted: false, took_main });
        }
    }
    verdict
}

/// The sentence a warning adds when the pull request was merged and some files are not in it.
pub fn difference_note(d: &MergedPrDifference) -> String {
    let shown: Vec<String> = d.files.iter().take(10).map(|f| format!("`{f}`")).collect();
    let mut files = shown.join(", ");
    if d.files.len() > 10 {
        files.push_str(&format!(" e altri {}", d.files.len() - 10));
    }
    let merged = format!("la PR #{} è unita (`{}`)", d.pr, short(&d.merge_commit));
    if d.reverted {
        format!("{merged}, ma main non contiene più le sue modifiche a: {files}")
    } else if d.took_main {
        format!("{merged} e il ramo ha poi ripreso main, ma main non ha le sue modifiche a: {files}")
    } else {
        let which = if d.files.len() == 1 { "questo file è diverso" } else { "questi file sono diversi" };
        format!("{merged}, ma {which} dal commit di unione: {files}")
    }
}

pub(crate) fn short(sha: &str) -> &str {
    sha.get(..10).unwrap_or(sha)
}

/// The branch status the cleanups read: the branch against main, then the merged pull
/// request for one that looks outside it. `note` answers for the last `status` asked
/// of the same branch.
#[derive(Default)]
pub struct MergedBranchReader {
    differences: Mutex<HashMap<(PathBuf, String), MergedPrDifference>>,
}

impl MergedBranchReader {
    fn differences(&self) -> MutexGuard<'_, HashMap<(PathBuf, String), MergedPrDifference>> {
        self.differences.lock().unwrap_or_else(PoisonError::into_inner)
    }

    pub fn status(&self, github: &dyn MergedPullPorts, repo: &Path, branch: Option<&str>) -> BranchStatus {
        let status = branch_status_from_repo(repo, branch, &crate::branches::integration_branch(repo));
        let Some(branch) = branch.filter(|b| !b.is_empty()) else { return status };
        let key = (repo.to_path_buf(), branch.to_owned());
        self.differences().remove(&key);
        if status != BranchStatus::Unmerged {
            return status;
        }
        let Ok(pulls) = github.merged_pulls_of(repo, branch) else { return status };
        match check_merged_pr(repo, branch, &pulls, &|| github.fetch_origin(repo)) {
            MergedPrVerdict::OnMain { .. } => BranchStatus::Merged,
            MergedPrVerdict::Differs(difference) => {
                self.differences().insert(key, difference);
                status
            }
            MergedPrVerdict::Unknown => status,
        }
    }

    pub fn note(&self, repo: &Path, branch: Option<&str>) -> Option<String> {
        self.differences().get(&(repo.to_path_buf(), branch?.to_owned())).map(difference_note)
    }
}
