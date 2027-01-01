//! `server/services/leftover-branches.ts`: a `topics/*` branch with no worktree, kept
//! because its squash-merged work once read "not merged". Same rule as the cleanups:
//! merged pull request and every file the same, the branch goes behind a custody ref;
//! one file that differs and it stays, with the file named on its card.

use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::sync::{Mutex, MutexGuard, Once, PoisonError};

use serde::{Deserialize, Serialize};
use topics_server_core::Db;

use super::disk::{exists, HOUR_MS};
use super::gc_mode::GcMode;
use crate::api::git;
use crate::branches::{check_merged_pr, difference_note, guard_branch_delete, short, BranchCustody, MergedPrDifference, MergedPrVerdict};
use crate::ports::{NoteKind, RunnerPorts};

/// A branch the pass removed, or would remove.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LeftoverBranch {
    pub repo_path: String,
    pub branch: String,
    pub pr: u64,
    pub project_id: Option<String>,
}

/// A branch that answered "keep" is judged again only after this long, unless its tip
/// or pull request changes.
const ASK_AGAIN_MS: i64 = 24 * HOUR_MS;
/// The same for a branch that holds files its merged pull request does not: what it holds
/// changes only with its tip, and judging it again is half a dozen git processes.
const DIFFERENT_MS: i64 = 7 * 24 * HOUR_MS;
/// Beside the other reports of the cleanup: the differences found, so that a restart does
/// not judge thousands of branches again.
const DIFFERENT_FILE: &str = "different-branches.json";
/// Each judged branch costs a handful of git processes.
const PER_PASS: usize = 100;
/// Local git config key: the last branch judged by a pass that reached the bound.
const CURSOR_KEY: &str = "topics.leftoverbranchcursor";

/// What the cards say about the branches.
struct Cards {
    /// Somebody still needs them: never looked at.
    held: HashSet<String>,
    of_branch: HashMap<String, String>,
}

fn read_cards(db: &Db) -> Result<Cards, String> {
    let rows = db.read_blocking(|c| {
        c.prepare("SELECT id, status, COALESCE(archived, 0) <> 0, delivery_branch, prior_branch, base_branch, past_delivery_branches FROM tasks")?
            .query_map([], |r| {
                let text = |i: usize| r.get::<_, Option<String>>(i).map(Option::unwrap_or_default);
                Ok((text(0)?, text(1)?, r.get::<_, bool>(2)?, [text(3)?, text(4)?, text(5)?], text(6)?))
            })?
            .collect::<rusqlite::Result<Vec<_>>>()
    });
    let mut cards = Cards { held: HashSet::new(), of_branch: HashMap::new() };
    for (id, status, archived, branches, past) in rows.map_err(|e| e.to_string())? {
        if !branches[0].is_empty() {
            cards.of_branch.insert(branches[0].clone(), id);
        }
        if !archived && status != "done" {
            let past = past.split_whitespace().map(str::to_owned);
            cards.held.extend(branches.into_iter().chain(past).filter(|b| !b.is_empty()));
        }
    }
    Ok(cards)
}

type Asked = HashMap<(String, String, String, u64), (i64, MergedPrVerdict)>;

/// One line of [`DIFFERENT_FILE`].
#[derive(Serialize, Deserialize)]
struct Different {
    repo: String,
    branch: String,
    tip: String,
    newest: u64,
    at: i64,
    pr: u64,
    merge_commit: String,
    files: Vec<String>,
    reverted: bool,
    took_main: bool,
}

#[derive(Default)]
pub(super) struct LeftoverPass {
    /// By repository, branch, tip and newest pull request.
    asked: Mutex<Asked>,
    read: Once,
}

impl LeftoverPass {
    fn asked(&self) -> MutexGuard<'_, Asked> {
        self.asked.lock().unwrap_or_else(PoisonError::into_inner)
    }

    /// What an earlier process found, once. Unreadable or missing, every branch is judged.
    fn recall(&self, dir: &Path) {
        self.read.call_once(|| {
            let text = std::fs::read_to_string(dir.join(DIFFERENT_FILE)).unwrap_or_default();
            let found: Vec<Different> = serde_json::from_str(&text).unwrap_or_default();
            self.asked().extend(found.into_iter().map(|d| {
                let difference = MergedPrDifference { pr: d.pr, merge_commit: d.merge_commit, files: d.files, reverted: d.reverted, took_main: d.took_main };
                ((d.repo, d.branch, d.tip, d.newest), (d.at, MergedPrVerdict::Differs(difference)))
            }));
        });
    }

    fn write_down(&self, dir: &Path, now: i64) -> std::io::Result<()> {
        let mut asked = self.asked();
        asked.retain(|_, (at, verdict)| now - *at < good_for(verdict));
        let found: Vec<Different> = asked
            .iter()
            .filter_map(|((repo, branch, tip, newest), (at, verdict))| {
                let MergedPrVerdict::Differs(d) = verdict else { return None };
                let (repo, branch, tip) = (repo.clone(), branch.clone(), tip.clone());
                Some(Different { repo, branch, tip, newest: *newest, at: *at, pr: d.pr, merge_commit: d.merge_commit.clone(), files: d.files.clone(), reverted: d.reverted, took_main: d.took_main })
            })
            .collect();
        drop(asked);
        std::fs::create_dir_all(dir)?;
        let whole: PathBuf = dir.join(DIFFERENT_FILE);
        let half = whole.with_extension("tmp");
        std::fs::write(&half, serde_json::to_string(&found)?)?;
        std::fs::rename(half, whole)
    }

    /// `remove` deletes what the rule allows and returns it. `saved`, where a branch
    /// always stays, and `list` return what would go; `list` also writes nothing.
    pub(super) fn run(&self, host: &dyn RunnerPorts, db: &Db, mode: GcMode, clock: fn() -> i64) -> Result<Vec<LeftoverBranch>, String> {
        let mut cards = match read_cards(db) {
            Ok(cards) => cards,
            // A database that cannot say who needs a branch means no pass.
            Err(error) => {
                host.warn(&format!("[worktree-gc] leftover branches skipped, cards unreadable: {error}"));
                return Ok(Vec::new());
            }
        };
        cards.held.extend(host.rows()?.into_iter().filter_map(|row| row.branch_name).filter(|b| !b.is_empty()));
        // One pass per folder; the last project that names it owns it.
        let mut repos: Vec<(String, String)> = Vec::new();
        for project in host.projects().into_iter().filter(|p| !p.path.is_empty() && exists(&p.path)) {
            match repos.iter_mut().find(|(path, _)| *path == project.path) {
                Some(known) => known.1 = project.id,
                None => repos.push((project.path, project.id)),
            }
        }
        // `list` writes nothing. `saved`, the mode an install starts with, does: what is
        // written are only branches that stay, and a restart must not judge them again.
        let dir = host.report_dir();
        if let Some(dir) = &dir {
            self.recall(dir);
        }
        let mut gone = Vec::new();
        let mut judged = 0;
        for (path, project) in &repos {
            judged += self.repository(host, &cards, path, project, mode, clock, &mut gone);
        }
        if let Some(dir) = dir.filter(|_| judged > 0 && mode != GcMode::List) {
            if let Err(error) = self.write_down(&dir, clock()) {
                host.warn(&format!("[worktree-gc] the branches found different were not written down, a restart judges them again: {error}"));
            }
        }
        Ok(gone)
    }

    #[allow(clippy::too_many_arguments)]
    fn repository(&self, host: &dyn RunnerPorts, cards: &Cards, path: &str, project: &str, mode: GcMode, clock: fn() -> i64, gone: &mut Vec<LeftoverBranch>) -> usize {
        let dry = mode != GcMode::Remove;
        let repo = Path::new(path);
        let refs = git(repo, &["for-each-ref", "--format=%(refname:short)%09%(objectname)", "refs/heads/topics/"]);
        let trees = git(repo, &["worktree", "list", "--porcelain"]);
        // Without the list of checkouts nothing is safe to delete.
        if !refs.ok() || !trees.ok() {
            return 0;
        }
        let checked_out: HashSet<&str> = trees.stdout.lines().filter_map(|l| l.strip_prefix("branch refs/heads/")).map(str::trim).collect();
        let mut free: Vec<(&str, &str)> = refs
            .stdout
            .lines()
            .filter_map(|l| l.trim().split_once('\t'))
            .filter(|(b, tip)| !b.is_empty() && !tip.is_empty() && !cards.held.contains(*b) && !checked_out.contains(b))
            .collect();
        // No branch to judge, no question to GitHub.
        if free.is_empty() {
            return 0;
        }
        let merged = match host.merged_pulls(repo) {
            Ok(merged) => merged,
            Err(error) => {
                host.log(&format!("[worktree-gc] rami rimasti di {path} saltati: PR unite illeggibili ({error})"));
                return 0;
            }
        };
        // One fetch per repository and pass, however many merge commits the clone lacks.
        let fetched = std::cell::OnceCell::new();
        let fetch = || *fetched.get_or_init(|| host.fetch_origin(repo));
        let cursor = git(repo, &["config", "--local", "--get", CURSOR_KEY]).stdout;
        free.sort_unstable();
        // A dry pass starts from the top every time: what it already judged costs nothing.
        let next = if dry { 0 } else { free.iter().position(|(b, _)| *b > cursor.trim()).unwrap_or(0) };
        free.rotate_left(next);
        let mut judged = 0;
        let mut last = "";
        for (branch, tip) in free {
            let Some(pulls) = merged.get(branch).filter(|pulls| !pulls.is_empty()) else { continue };
            let key = (path.to_owned(), branch.to_owned(), tip.to_owned(), pulls[0].number);
            // A "keep" is trusted for a while. A "goes" is judged again before anything is
            // deleted (main may have taken the work back), and only a dry pass reuses it.
            let trusted = |(at, verdict): &(i64, MergedPrVerdict)| {
                clock() - at < good_for(verdict) && (dry || !matches!(verdict, MergedPrVerdict::OnMain { .. }))
            };
            let before = self.asked().get(&key).filter(|b| trusted(b)).map(|(_, verdict)| verdict.clone());
            let verdict = match before {
                Some(verdict) => verdict,
                // The bound: the rest waits for the next pass, which starts after `last`.
                None if judged == PER_PASS => {
                    if !dry {
                        git(repo, &["config", "--local", CURSOR_KEY, last]);
                    }
                    break;
                }
                None => {
                    judged += 1;
                    last = branch;
                    let verdict = check_merged_pr(repo, branch, pulls, &fetch);
                    self.asked().insert(key, (clock(), verdict.clone()));
                    if let MergedPrVerdict::Differs(difference) = &verdict {
                        host.log(&format!("[worktree-gc] ramo {branch} tenuto: {}", difference_note(difference)));
                    }
                    verdict
                }
            };
            let (pr, merge_commit) = match verdict {
                MergedPrVerdict::OnMain { pr, merge_commit } => (pr, merge_commit),
                MergedPrVerdict::Differs(difference) => {
                    if let Some(card) = cards.of_branch.get(branch).filter(|_| mode != GcMode::List) {
                        let note = format!("⚠️ Il ramo `{branch}` resta: {}.", difference_note(&difference));
                        match host.comment(card, &note, NoteKind::ServiceOnce) {
                            Ok(()) => host.announce_task(card),
                            Err(error) => host.warn(&format!("[worktree-gc] leftover branch note failed: {error}")),
                        }
                    }
                    continue;
                }
                MergedPrVerdict::Unknown => continue,
            };
            let left = LeftoverBranch { repo_path: path.to_owned(), branch: branch.to_owned(), pr, project_id: Some(project.to_owned()) };
            if dry {
                host.log(&format!("[worktree-gc] {}, would go: branch {branch} of {path} (PR #{pr} merged)", mode.as_str()));
                gone.push(left);
                continue;
            }
            if let BranchCustody::Refuse { reason } = guard_branch_delete(repo, branch, None) {
                host.log(&format!("[worktree-gc] ramo {branch} tenuto: {reason}"));
                continue;
            }
            // The expected old value makes this a no-op if the branch moved meanwhile.
            if !git(repo, &["update-ref", "-d", &format!("refs/heads/{branch}"), tip]).ok() {
                continue;
            }
            gone.push(left);
            host.log(&format!("[worktree-gc] ramo {branch} rimosso: la PR #{pr} è unita e i file coincidono con {}", short(&merge_commit)));
        }
        judged
    }
}

fn good_for(verdict: &MergedPrVerdict) -> i64 {
    match verdict {
        MergedPrVerdict::Differs(_) => DIFFERENT_MS,
        _ => ASK_AGAIN_MS,
    }
}
