//! `server/services/finished-branches-on-origin.ts`: the branch of a finished card
//! leaves origin, after its tip is safe in main or under a local tag.

use std::collections::{BTreeMap, HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::sync::{LazyLock, Mutex, PoisonError};
use std::time::Duration;

use serde::Serialize;
use topics_server_core::readonly_origin;
use topics_server_core::rusqlite::{self, Connection};
use topics_server_files::exec::WRITE;

use super::support::{head_of, lines, remote_git};
use crate::api::{GitResult, QUERY};
use crate::ports::BranchPorts;

/// What the board says about a branch it knows.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum BranchLife {
    Open,
    Finished,
}

/// How long after its card closed a tip still counts as the card's.
const TIP_AFTER_CLOSE_SLACK_MS: i64 = 60 * 60_000;

/// One card, or one attempt of a card.
#[derive(Debug, Clone, Default)]
pub struct CardBranches {
    pub finished: bool,
    /// Each may hold several names, separated by spaces.
    pub branches: Vec<String>,
    pub commits: Vec<String>,
    pub closed_at_ms: Option<i64>,
}

/// Which branches belong to the board, and which tips to its finished cards.
#[derive(Debug, Clone, Default)]
pub struct BranchLives {
    life: HashMap<String, BranchLife>,
    tips: HashMap<String, HashSet<String>>,
    closed: HashMap<String, i64>,
}

impl BranchLives {
    /// One open card is enough to keep a branch it shares with finished ones.
    pub fn new(cards: impl IntoIterator<Item = CardBranches>) -> BranchLives {
        let mut lives = BranchLives::default();
        for card in cards {
            for name in card.branches.iter().flat_map(|names| names.split_whitespace()) {
                lives.tips.entry(name.to_owned()).or_default().extend(card.commits.iter().filter(|c| !c.is_empty()).cloned());
                if let Some(at) = card.closed_at_ms.filter(|at| *at > 0) {
                    let closed = lives.closed.entry(name.to_owned()).or_default();
                    *closed = at.max(*closed);
                }
                if card.finished {
                    lives.life.entry(name.to_owned()).or_insert(BranchLife::Finished);
                } else {
                    lives.life.insert(name.to_owned(), BranchLife::Open);
                }
            }
        }
        lives
    }

    /// `None` = no card knows it: somebody else's work.
    pub fn life(&self, branch: &str) -> Option<BranchLife> {
        self.life.get(branch).copied()
    }

    /// Is this tip the finished card's own, or a reuse of its name? The card's is one
    /// it recorded, or one committed before it closed.
    pub fn owns_tip(&self, branch: &str, sha: &str, committed_at_ms: Option<i64>) -> bool {
        self.tips.get(branch).is_some_and(|tips| tips.contains(sha))
            || committed_at_ms.zip(self.closed.get(branch)).is_some_and(|(at, closed)| at <= closed.saturating_add(TIP_AFTER_CLOSE_SLACK_MS))
    }
}

/// Every branch any card delivered on, started from, left behind or tried.
/// Never finished: a land still `unpushed`, and a run for another machine's card.
pub fn read_branch_lives(db: &Connection) -> rusqlite::Result<BranchLives> {
    // As `Date.parse`: a time without a zone is local.
    let ms = |at: &str| {
        format!("CAST(ROUND((CASE WHEN {at} LIKE '%Z' THEN julianday({at}) ELSE julianday({at}, 'utc') END - 2440587.5) * 86400000) AS INTEGER)")
    };
    let sql = format!(
        "WITH cards AS (
           SELECT *, ((archived = 1 OR status = 'done')
                      AND COALESCE(landing_state, '') <> 'unpushed'
                      AND COALESCE(claude_task_id, '') NOT LIKE 'node-run:%'
                      AND COALESCE(base_branch, '') = '') IS TRUE AS finished,
                  {} AS closed_ms
             FROM tasks)
         SELECT finished, closed_ms, delivery_commit, prior_commit, land_intent_commit,
                delivery_branch, prior_branch, past_delivery_branches, base_branch
           FROM cards
         UNION ALL
         SELECT t.finished, t.closed_ms, t.delivery_commit, t.prior_commit, t.land_intent_commit, a.branch, NULL, NULL, NULL
           FROM task_attempts a JOIN cards t ON t.id = a.task_id
          WHERE a.branch IS NOT NULL",
        ms("COALESCE(completed_at, updated_at)")
    );
    let mut query = db.prepare(&sql)?;
    let cards = query.query_map([], |row| {
        let texts = |columns: std::ops::Range<usize>| -> rusqlite::Result<Vec<String>> {
            columns.filter_map(|i| row.get::<_, Option<String>>(i).transpose()).collect()
        };
        let finished: bool = row.get(0)?;
        // Only the close of a finished card dates its tips.
        let closed_at_ms = if finished { row.get(1)? } else { None };
        Ok(CardBranches { finished, closed_at_ms, commits: texts(2..5)?, branches: texts(5..9)? })
    })?;
    Ok(BranchLives::new(cards.collect::<rusqlite::Result<Vec<_>>>()?))
}

#[derive(Debug, Clone, Default, PartialEq, Serialize)]
pub struct FinishedBranchSweep {
    pub deleted: Vec<String>,
    /// Branch to the local tag that keeps its tip.
    pub archived: BTreeMap<String, String>,
    /// Why some candidate stayed; the next pass retries it.
    pub problems: Vec<String>,
}

/// Deletes per push.
const DELETE_BATCH: usize = 100;

pub fn archive_tag_for(branch: &str) -> String {
    format!("archive/{}", branch.replace('/', "-"))
}

struct Origin {
    default_branch: String,
    heads: Vec<(String, String)>,
}

/// One repository and its git, for the time of a pass.
struct Checkout<'a> {
    ports: &'a dyn BranchPorts,
    path: &'a Path,
}

impl Checkout<'_> {
    fn run(&self, args: &[&str]) -> GitResult {
        let timeout = if matches!(args.first(), Some(&("push" | "fetch"))) { WRITE } else { QUERY };
        remote_git(self.ports, self.path, args, timeout)
    }

    /// `None` when origin did not say which branch is the default: no pass without it.
    fn origin(&self) -> Option<Origin> {
        let out = self.run(&["ls-remote", "--symref", "origin", "HEAD", "refs/heads/*"]);
        if !out.ok() {
            return None;
        }
        let mut default_branch = String::new();
        let mut heads = Vec::new();
        for line in lines(&out.stdout) {
            let words: Vec<&str> = line.split_whitespace().collect();
            match words[..] {
                ["ref:", head, "HEAD"] => default_branch = head.strip_prefix("refs/heads/")?.to_owned(),
                [sha, reference, ..] => heads.extend(reference.strip_prefix("refs/heads/").map(|b| (b.to_owned(), sha.to_owned()))),
                _ => {}
            }
        }
        heads.iter().any(|(b, _)| *b == default_branch).then_some(Origin { default_branch, heads })
    }

    fn has(&self, sha: &str) -> bool {
        self.run(&["cat-file", "-e", &format!("{sha}^{{commit}}")]).ok()
    }

    fn committed_at_ms(&self, sha: &str) -> Option<i64> {
        let out = self.run(&["log", "-1", "--format=%ct", sha]);
        let seconds: i64 = out.stdout.trim().parse().ok()?;
        (out.ok() && seconds > 0).then(|| seconds.saturating_mul(1000))
    }

    fn resolves(&self, reference: &str) -> Option<String> {
        let out = self.run(&["rev-parse", "--verify", "--quiet", &format!("{reference}^{{commit}}")]);
        out.ok().then(|| out.stdout.trim().to_owned())
    }

    /// Keeps the tip under a local tag, and gives its name back only once the tag
    /// reads. A tag that holds another commit is never moved.
    fn archive_tip(&self, branch: &str, sha: &str) -> Option<String> {
        let base = archive_tag_for(branch);
        for tag in [base.clone(), format!("{base}-{}", head_of(sha, 8))] {
            let reference = format!("refs/tags/{tag}");
            match self.resolves(&reference) {
                Some(current) if current == sha => return Some(tag),
                Some(current) if !current.is_empty() => continue,
                _ => {}
            }
            let made = if self.has(sha) {
                self.run(&["update-ref", &reference, sha, ""])
            } else {
                self.run(&["fetch", "--no-tags", "-q", "origin", &format!("refs/heads/{branch}:{reference}")])
            };
            return (made.ok() && self.resolves(&reference).is_some_and(|got| !got.is_empty())).then_some(tag);
        }
        None
    }
}

/// Tips already found to be somebody else's, so that every pass does not fetch them again.
static NOT_OURS: LazyLock<Mutex<HashSet<(PathBuf, String, String)>>> = LazyLock::new(Default::default);

/// True only when git answered that there is no `topics/` branch at all.
fn has_no_topics_branch(repo: &Checkout) -> bool {
    let out = repo.run(&["for-each-ref", "--count=1", "--format=%(refname)", "refs/heads/topics", "refs/remotes/origin/topics"]);
    out.ok() && out.stdout.trim().is_empty()
}

pub type ReadLives<'a> = &'a dyn Fn() -> Result<BranchLives, String>;

/// One pass per repository, `pause` apart. A failure stops that repository only.
pub fn sweep_finished_branches_across(
    ports: &dyn BranchPorts,
    repos: &[PathBuf],
    read_lives: ReadLives,
    pause: Duration,
    on_repo: &mut dyn FnMut(&Path, Result<Option<FinishedBranchSweep>, String>),
) {
    let mut visited = false;
    for path in repos {
        if has_no_topics_branch(&Checkout { ports, path }) {
            continue;
        }
        if std::mem::replace(&mut visited, true) {
            std::thread::sleep(pause);
        }
        on_repo(path, sweep_finished_branches_on_origin(ports, path, read_lives));
    }
}

/// `Ok(None)` = origin could not be read; `Err` = the board could not.
pub fn sweep_finished_branches_on_origin(
    ports: &dyn BranchPorts,
    path: &Path,
    read_lives: ReadLives,
) -> Result<Option<FinishedBranchSweep>, String> {
    let repo = Checkout { ports, path };
    let lives = read_lives()?;
    let Some(origin) = repo.origin() else { return Ok(None) };
    let mut out = FinishedBranchSweep::default();
    let Some((_, default_tip)) = origin.heads.iter().find(|(b, _)| *b == origin.default_branch) else { return Ok(None) };
    if !repo.has(default_tip) {
        repo.run(&["fetch", "--no-tags", "-q", "origin", &format!("refs/heads/{}", origin.default_branch)]);
        if !repo.has(default_tip) {
            out.problems.push(format!(
                "origin/{} ({}) is not in this clone: nothing to compare against",
                origin.default_branch,
                head_of(default_tip, 8)
            ));
            return Ok(Some(out));
        }
    }
    // Named like a card's branch, the work branch of a repository is still not a card's to end.
    let work = topics_server_core::work_branch::of(path);
    let mut leases: Vec<(&str, &str)> = Vec::new();
    for (branch, sha) in &origin.heads {
        if *branch == origin.default_branch || *branch == work || lives.life(branch) != Some(BranchLife::Finished) {
            continue;
        }
        let memo = (path.to_path_buf(), branch.clone(), sha.clone());
        if NOT_OURS.lock().unwrap_or_else(PoisonError::into_inner).contains(&memo) {
            continue;
        }
        if !repo.has(sha) {
            repo.run(&["fetch", "--no-tags", "-q", "origin", &format!("refs/heads/{branch}")]);
        }
        let local = repo.has(sha);
        let in_default = local && repo.run(&["merge-base", "--is-ancestor", sha, default_tip]).ok();
        if !in_default {
            let committed = if local { repo.committed_at_ms(sha) } else { None };
            if !lives.owns_tip(branch, sha, committed) {
                NOT_OURS.lock().unwrap_or_else(PoisonError::into_inner).insert(memo);
                continue;
            }
            let Some(tag) = repo.archive_tip(branch, sha) else {
                out.problems.push(format!("{branch}: tip {} could not be archived, branch kept", head_of(sha, 8)));
                continue;
            };
            out.archived.insert(branch.clone(), tag);
        }
        leases.push((branch, sha));
    }
    for chunk in leases.chunks(DELETE_BATCH) {
        // A pass takes minutes: a card may have reopened since it started.
        let now = read_lives()?;
        let (batch, reopened): (Vec<_>, Vec<_>) = chunk.iter().copied().partition(|(b, _)| now.life(b) == Some(BranchLife::Finished));
        out.problems.extend(reopened.iter().map(|(b, _)| format!("{b}: its card reopened during the pass, branch kept")));
        if !batch.is_empty() {
            delete_batch(&repo, &batch, &mut out);
        }
    }
    Ok(Some(out))
}

/// Each delete holds a lease on the tip that was inspected: a branch that moved stays.
fn delete_batch(repo: &Checkout, batch: &[(&str, &str)], out: &mut FinishedBranchSweep) {
    let mut args: Vec<String> = ["push", "--porcelain", "--no-verify"].map(str::to_owned).into();
    args.extend(batch.iter().map(|(b, sha)| format!("--force-with-lease=refs/heads/{b}:{sha}")));
    args.push("origin".into());
    args.extend(batch.iter().map(|(b, _)| format!(":refs/heads/{b}")));
    if readonly_origin::is_read_only(repo.path) {
        return;
    }
    let push = repo.run(&args.iter().map(String::as_str).collect::<Vec<_>>());
    if !push.ok() && readonly_origin::note_refusal(repo.path, &push.stderr) {
        return;
    }
    let gone: HashSet<&str> = push
        .stdout
        .split('\n')
        .filter_map(|line| line.strip_prefix("-\t:refs/heads/")?.split_once('\t'))
        .filter(|(_, said)| said.starts_with("[deleted]"))
        .map(|(branch, _)| branch)
        .collect();
    let said = if push.stderr.is_empty() { &push.stdout } else { &push.stderr };
    let why = head_of(said.trim().rsplit('\n').next().unwrap_or_default(), 120);
    for (branch, _) in batch {
        if gone.contains(branch) {
            out.deleted.push((*branch).to_owned());
        } else {
            out.problems.push(format!("{branch}: delete refused ({why})"));
        }
    }
}
