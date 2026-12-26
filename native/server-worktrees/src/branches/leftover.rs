//! `services/leftover-branches.ts` and `merged-pr-index.ts`: a `topics/*` ref
//! with no worktree, kept because its squash-merged work once read "NOT merged".
//! Same rule as the cleanups: merged pull request and every file identical to the
//! merge commit, the branch goes (behind a custody ref); one differing file, it
//! stays with the file named. No merged pull request, not ours to judge.

use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::sync::{Mutex, PoisonError};

use serde::Serialize;

use super::merged_pr::{check_merged_pr, difference_note, MergedPrDifference, MergedPrVerdict, MergedPull};
use super::{guard_branch_delete, BranchCustody};
use crate::api::git;

/// A branch that answered "keep" is judged again only after this long.
const ASK_AGAIN_MS: i64 = 24 * 3600_000;
/// Each judged branch costs a handful of git processes.
const PER_PASS: usize = 100;
/// Local git config key: the last branch judged by a pass that reached the bound.
const CURSOR_KEY: &str = "topics.leftoverbranchcursor";
const PAGE_SIZE: usize = 100;
/// A listing that never ends is not trusted.
const MAX_PAGES: usize = 500;
const ROW: &str = "[.number, .updated_at, .merged_at, .merge_commit_sha, .head.ref, .head.sha, .head.repo.full_name, .base.ref, .base.repo.default_branch]";

pub type MergedByBranch = HashMap<String, Vec<MergedPull>>;

#[derive(Default, Clone)]
struct Cached {
    /// Newest `updated_at` read, as GitHub wrote it.
    seen_up_to: String,
    by_number: HashMap<i64, (String, MergedPull)>,
}

/// Every merged pull request of a repository, by head branch, read in bulk: the
/// first read walks every page, the later ones stop at what was already seen.
#[derive(Default)]
pub struct MergedPrIndex {
    cache: Mutex<HashMap<String, Cached>>,
}

impl MergedPrIndex {
    /// `run` is `gh`: `(code, stdout, stderr)`. A partial listing is an error and
    /// what was cached stays.
    pub fn read(&self, repo: &str, run: &dyn Fn(&[&str]) -> (i32, String, String)) -> Result<MergedByBranch, String> {
        let before = self.cache.lock().unwrap_or_else(PoisonError::into_inner).get(repo).cloned();
        let mut next = before.clone().unwrap_or_default();
        for page in 1.. {
            if page > MAX_PAGES {
                return Err(format!("more than {MAX_PAGES} pages of closed pull requests"));
            }
            let path = format!("repos/{repo}/pulls?state=closed&sort=updated&direction=desc&per_page={PAGE_SIZE}&page={page}");
            let jq = format!(".[] | {ROW} | @tsv");
            let (code, out, err) = run(&["gh", "api", &path, "--jq", &jq]);
            if code != 0 {
                let why = if err.is_empty() { &out } else { &err };
                return Err(format!("gh api {path} exited {code}: {}", why.trim().chars().take(400).collect::<String>()));
            }
            let rows: Vec<Vec<&str>> = out.split('\n').filter(|l| !l.is_empty()).map(|l| l.split('\t').collect()).collect();
            let mut reached_seen = false;
            for row in &rows {
                let [number, updated_at, merged_at, merge_commit, branch, head, head_repo, base, main, ..] = row[..] else {
                    return Err(format!("gh api {path}: unreadable row"));
                };
                if number.is_empty() || updated_at.is_empty() {
                    return Err(format!("gh api {path}: unreadable row"));
                }
                reached_seen |= before.as_ref().is_some_and(|b| updated_at < b.seen_up_to.as_str());
                if updated_at > next.seen_up_to.as_str() {
                    next.seen_up_to = updated_at.to_string();
                }
                // A fork's branch is not ours, even under the same name.
                if merged_at.is_empty() || merge_commit.is_empty() || branch.is_empty() || head_repo != repo {
                    continue;
                }
                let Ok(number) = number.parse::<i64>() else { return Err(format!("gh api {path}: unreadable row")) };
                let pull = MergedPull { number, merge_commit: merge_commit.to_string(), head: (!head.is_empty()).then(|| head.to_string()), into_default: !base.is_empty() && base == main };
                next.by_number.insert(number, (branch.to_string(), pull));
            }
            if reached_seen || rows.len() < PAGE_SIZE {
                break;
            }
        }
        let mut sorted: Vec<&(String, MergedPull)> = next.by_number.values().collect();
        sorted.sort_by_key(|(_, pull)| std::cmp::Reverse(pull.number));
        let mut by_branch = MergedByBranch::new();
        for (branch, pull) in sorted {
            by_branch.entry(branch.clone()).or_default().push(pull.clone());
        }
        self.cache.lock().unwrap_or_else(PoisonError::into_inner).insert(repo.to_string(), next);
        Ok(by_branch)
    }
}

/// A branch the pass removed, or would remove.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LeftoverBranch {
    pub repo_path: String,
    pub branch: String,
    pub pr: i64,
    pub project_id: Option<String>,
}

pub struct LeftoverRepo {
    pub repo_path: PathBuf,
    pub project_id: Option<String>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum LeftoverMode {
    /// Deletes what the rule allows.
    Remove,
    /// A branch always stays (`saved`): deletes nothing.
    Saved,
    /// Writes nothing.
    List,
}

pub struct LeftoverDeps<'a> {
    pub index: &'a dyn Fn(&Path) -> Result<MergedByBranch, String>,
    pub now_ms: i64,
    pub log: &'a dyn Fn(&str),
    /// A branch kept because files differ from its merged pull request.
    pub on_differs: &'a dyn Fn(&str, &MergedPrDifference),
}

/// What the passes keep between them.
#[derive(Default)]
pub struct LeftoverSweep {
    asked: Mutex<HashMap<String, (i64, MergedPrVerdict)>>,
}

impl LeftoverSweep {
    /// `held`: branches somebody still needs, never looked at.
    pub fn sweep(&self, repos: &[LeftoverRepo], held: &HashSet<String>, mode: LeftoverMode, deps: &LeftoverDeps<'_>) -> Vec<LeftoverBranch> {
        let dry = mode != LeftoverMode::Remove;
        let mut gone = Vec::new();
        for LeftoverRepo { repo_path: repo, project_id } in repos {
            let refs = git(repo, &["for-each-ref", "--format=%(refname:short)%09%(objectname)", "refs/heads/topics/"]);
            let trees = git(repo, &["worktree", "list", "--porcelain"]);
            // Without the list of checkouts nothing is safe to delete.
            if !refs.ok() || !trees.ok() {
                continue;
            }
            let checked_out: HashSet<&str> = trees.stdout.split('\n').filter_map(|l| l.strip_prefix("branch refs/heads/")).map(str::trim).collect();
            let mut free: Vec<(&str, &str)> = refs
                .stdout
                .split('\n')
                .filter_map(|l| l.trim().split_once('\t'))
                .filter(|(b, tip)| !b.is_empty() && !tip.is_empty() && !held.contains(*b) && !checked_out.contains(*b))
                .collect();
            // No branch to judge, no question to GitHub.
            if free.is_empty() {
                continue;
            }
            let merged = match (deps.index)(repo) {
                Ok(merged) => merged,
                Err(error) => {
                    (deps.log)(&format!("[worktree-gc] rami rimasti di {} saltati: PR unite illeggibili ({error})", repo.display())); // allow-italian: line of the server log
                    continue;
                }
            };
            let cursor = git(repo, &["config", "--local", "--get", CURSOR_KEY]).stdout.trim().to_string();
            free.sort();
            // A dry pass starts from the top: what it already judged costs nothing.
            let start = if dry { 0 } else { free.iter().position(|(b, _)| *b > cursor.as_str()).unwrap_or(0) };
            free.rotate_left(start);
            let (mut judged, mut last) = (0, "");
            for (branch, tip) in free {
                let Some(pulls) = merged.get(branch).filter(|p| !p.is_empty()) else { continue };
                let key = format!("{}\0{branch}\0{tip}\0{}", repo.display(), pulls[0].number);
                // A "keep" is trusted for a day; a "goes" is judged again before anything is deleted.
                let fresh = self.asked.lock().unwrap_or_else(PoisonError::into_inner).get(&key).and_then(|(at, verdict)| {
                    (deps.now_ms - at < ASK_AGAIN_MS && (dry || !matches!(verdict, MergedPrVerdict::OnMain { .. }))).then(|| verdict.clone())
                });
                let verdict = match fresh {
                    Some(verdict) => verdict,
                    None => {
                        if judged == PER_PASS {
                            if !dry {
                                git(repo, &["config", "--local", CURSOR_KEY, last]);
                            }
                            break;
                        }
                        judged += 1;
                        last = branch;
                        let verdict = check_merged_pr(repo, branch, pulls);
                        self.asked.lock().unwrap_or_else(PoisonError::into_inner).insert(key, (deps.now_ms, verdict.clone()));
                        if let MergedPrVerdict::Differs(d) = &verdict {
                            (deps.log)(&format!("[worktree-gc] ramo {branch} tenuto: {}", difference_note(d))); // allow-italian: line of the server log
                        }
                        verdict
                    }
                };
                let (pr, merge) = match verdict {
                    MergedPrVerdict::OnMain { pr, merge_commit } => (pr, merge_commit),
                    MergedPrVerdict::Differs(difference) => {
                        if mode != LeftoverMode::List {
                            (deps.on_differs)(branch, &difference);
                        }
                        continue;
                    }
                    MergedPrVerdict::Unknown => continue,
                };
                let found = LeftoverBranch { repo_path: repo.to_string_lossy().into_owned(), branch: branch.to_string(), pr, project_id: project_id.clone() };
                if dry {
                    let mode = if mode == LeftoverMode::List { "list" } else { "saved" };
                    (deps.log)(&format!("[worktree-gc] {mode}, would go: branch {branch} of {} (PR #{pr} merged)", repo.display()));
                    gone.push(found);
                    continue;
                }
                if let BranchCustody::Refuse { reason } = guard_branch_delete(repo, branch, None) {
                    (deps.log)(&format!("[worktree-gc] ramo {branch} tenuto: {reason}")); // allow-italian: line of the server log
                    continue;
                }
                // The expected old value makes this a no-op if the branch moved meanwhile.
                if !git(repo, &["update-ref", "-d", &format!("refs/heads/{branch}"), tip]).ok() {
                    continue;
                }
                (deps.log)(&format!("[worktree-gc] ramo {branch} rimosso: la PR #{pr} è unita e i file coincidono con {}", merge.get(..10).unwrap_or(&merge))); // allow-italian: line of the server log
                gone.push(found);
            }
        }
        gone
    }
}
