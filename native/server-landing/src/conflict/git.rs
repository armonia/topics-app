//! What git says about a delivery that does not merge (`conflict-git.ts`): which
//! files, which cards changed them, whether the mechanical cure is enough, and
//! whether two commits carry the same work.

use std::path::Path;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::LazyLock;
use std::time::Duration;

use regex::Regex;

use crate::auto_merge::normalize_patch;
use crate::history::Git;
use crate::ports::{timeouts, Output, Runner};

/// Generated list: regenerated from its sources, never part of a card's own work.
pub const MIGRATIONS_MANIFEST: &str = "server/db/migrations-embedded.ts";
const MANIFEST_SCRIPT: &str = "scripts/gen-migrations-manifest.ts";

fn ask(runner: &dyn Runner, cwd: &str, args: &[&str]) -> Output {
    Git::query(runner).run(cwd, args)
}

fn slow(runner: &dyn Runner, timeout: Duration, cwd: &str, args: &[&str]) -> Output {
    Git { runner, timeout }.run(cwd, args)
}

/// One word of a successful answer; `None` on a failure or an empty one.
fn word(out: &Output) -> Option<String> {
    Some(out.stdout.trim())
        .filter(|w| out.code == 0 && !w.is_empty())
        .map(str::to_owned)
}

fn tail(text: &str) -> String {
    let text = text.trim();
    let from = text.char_indices().rev().nth(199).map_or(0, |(at, _)| at);
    text[from..].to_owned()
}

fn said(out: &Output) -> String {
    tail(if out.stderr.trim().is_empty() {
        &out.stdout
    } else {
        &out.stderr
    })
}

/// `origin/main` when the repository has one, else the local `main`. A failed
/// fetch compares against a stale copy.
pub fn main_ref_of(runner: &dyn Runner, repo: &str) -> &'static str {
    slow(
        runner,
        timeouts::WRITE,
        repo,
        &["fetch", "--quiet", "origin", "main"],
    );
    let origin = ask(
        runner,
        repo,
        &["rev-parse", "--verify", "--quiet", "origin/main^{commit}"],
    );
    if word(&origin).is_some() {
        "origin/main"
    } else {
        "main"
    }
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum MergeProbe {
    Clean,
    Conflict(Vec<String>),
    Unknown,
}

/// Does `commit` merge into `base`? Read without touching any checkout.
pub fn probe_merge(
    runner: &dyn Runner,
    conflicted_files: &dyn Fn(&str) -> Vec<String>,
    repo: &str,
    base: &str,
    commit: &str,
) -> MergeProbe {
    let out = ask(
        runner,
        repo,
        &["merge-tree", "--write-tree", "--name-only", base, commit],
    );
    // A program that could not start answers 1 too: only a tree line is an answer.
    let tree = out
        .stdout
        .get(..40)
        .is_some_and(|t| t.bytes().all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f')));
    match out.code {
        0 if tree => MergeProbe::Clean,
        1 if tree => MergeProbe::Conflict(conflicted_files(&out.stdout)),
        _ => MergeProbe::Unknown,
    }
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ChangedBy {
    /// Short card id, or `None` for a change no card accounts for.
    pub card: Option<String>,
    pub title: String,
}

/// Who changed the conflicting files on main since the delivery left it: the
/// cards first named by their commits. `card_of`: id and title by delivered commit.
pub fn changed_by(
    runner: &dyn Runner,
    repo: &str,
    base: &str,
    commit: &str,
    files: &[String],
    card_of: &dyn Fn(&str) -> Option<(String, String)>,
) -> Vec<ChangedBy> {
    static TAG: LazyLock<Option<Regex>> =
        LazyLock::new(|| Regex::new(r"(?i)(?-u:\b)card[ /-]([0-9a-f]{8})(?-u:\b)").ok());
    if files.is_empty() {
        return Vec::new();
    }
    let range = format!("{commit}..{base}");
    let mut args = vec![
        "log",
        "--format=%H%x1f%s%x1f%b%x1e",
        "--max-count=30",
        &range,
        "--",
    ];
    args.extend(files.iter().map(String::as_str));
    let out = ask(runner, repo, &args);
    if out.code != 0 {
        return Vec::new();
    }
    let mut seen: Vec<(String, ChangedBy)> = Vec::new();
    for entry in out.stdout.split('\u{1e}') {
        let mut parts = entry.trim_matches(['\n', '\r', ' ']).split('\u{1f}');
        let (sha, subject, body) = (
            parts.next().unwrap_or(""),
            parts.next().unwrap_or(""),
            parts.next().unwrap_or(""),
        );
        if sha.is_empty() {
            continue;
        }
        let known = card_of(sha);
        let named = || {
            Some(
                TAG.as_ref()?
                    .captures(&format!("{subject}\n{body}"))?
                    .get(1)?
                    .as_str()
                    .to_lowercase(),
            )
        };
        let tag = known
            .as_ref()
            .map(|(id, _)| id.chars().take(8).collect())
            .or_else(named);
        let key = tag.clone().unwrap_or_else(|| subject.to_owned());
        if !seen.iter().any(|(k, _)| *k == key) {
            seen.push((
                key,
                ChangedBy {
                    card: tag,
                    title: known.map_or_else(|| subject.to_owned(), |(_, title)| title),
                },
            ));
        }
    }
    seen.into_iter().map(|(_, who)| who).take(8).collect()
}

/// The work a commit carries over `base`, hunk positions and generated lists
/// left out; `None` = cannot tell.
fn work_of(runner: &dyn Runner, repo: &str, base: &str, commit: &str) -> Option<String> {
    let fork = word(&ask(runner, repo, &["merge-base", base, commit]))?;
    let exclude = format!(":(exclude){MIGRATIONS_MANIFEST}");
    let diff = ask(
        runner,
        repo,
        &[
            "diff",
            "--binary",
            "--full-index",
            "--no-renames",
            &fork,
            commit,
            "--",
            ".",
            &exclude,
        ],
    );
    (diff.code == 0).then(|| normalize_patch(&diff.stdout).unwrap_or_default())
}

/// Same work on both commits. Unreadable counts as changed: a verdict is only
/// kept on proof.
pub fn same_work(runner: &dyn Runner, repo: &str, base: &str, before: &str, after: &str) -> bool {
    let work = work_of(runner, repo, base, before);
    work.is_some() && work == work_of(runner, repo, base, after)
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Refresh {
    Refreshed(String),
    /// Main is already in the branch: nothing mechanical left to do.
    Nothing,
    /// The merge needs somebody who knows the code.
    NeedsAuthor(Vec<String>),
    /// The local branch cannot follow: nothing was published.
    Blocked,
    Failed(String),
}

/// The head of the branch on origin when it is ahead of the delivery, else the
/// delivery. A run cut between the push and the local branch leaves origin
/// ahead: from the delivery again, every later push would be refused.
fn published_head(runner: &dyn Runner, repo: &str, branch: &str, commit: &str) -> String {
    let tracking = format!("refs/remotes/origin/{branch}");
    if slow(
        runner,
        timeouts::WRITE,
        repo,
        &[
            "fetch",
            "--quiet",
            "origin",
            &format!("+refs/heads/{branch}:{tracking}"),
        ],
    )
    .code
        != 0
    {
        return commit.to_owned();
    }
    let head = word(&ask(
        runner,
        repo,
        &["rev-parse", "--verify", "--quiet", &tracking],
    ));
    head.filter(|h| ask(runner, repo, &["merge-base", "--is-ancestor", commit, h]).code == 0)
        .unwrap_or_else(|| commit.to_owned())
}

/// A delivered branch and where it goes.
pub struct Delivered<'a> {
    pub repo: &'a str,
    pub base: &'a str,
    pub branch: &'a str,
    pub commit: &'a str,
}

/// The throwaway checkout of one cure, gone however it ends.
struct Checkout<'a> {
    runner: &'a dyn Runner,
    repo: &'a str,
    dir: String,
}

impl Drop for Checkout<'_> {
    fn drop(&mut self) {
        slow(
            self.runner,
            timeouts::LONG,
            self.repo,
            &["worktree", "remove", "--force", &self.dir],
        );
    }
}

/// The mechanical cure, with no agent turn: main is merged into the delivered
/// branch, the migrations list regenerated and the branch published with a plain
/// push. GitHub ignores `merge=union`, so it reports a conflict on a list that
/// merges here. `scratch`: the folder of the throwaway checkouts.
pub fn refresh_base(
    runner: &dyn Runner,
    at: &Delivered<'_>,
    scratch: &str,
    regenerate: &dyn Fn(&str) -> bool,
) -> Refresh {
    static NEXT: AtomicU64 = AtomicU64::new(0);
    let Delivered {
        repo,
        base,
        branch,
        commit,
    } = *at;
    let start = published_head(runner, repo, branch, commit);
    if start == commit
        && ask(runner, repo, &["merge-base", "--is-ancestor", base, commit]).code == 0
    {
        return Refresh::Nothing;
    }
    let short: String = commit.chars().take(12).collect();
    let name = format!(
        "{short}-{}-{}",
        std::process::id(),
        NEXT.fetch_add(1, Ordering::Relaxed)
    );
    let dir = Path::new(scratch).join(name).to_string_lossy().into_owned();
    let add = slow(
        runner,
        timeouts::LONG,
        repo,
        &["worktree", "add", "--detach", &dir, &start],
    );
    if add.code != 0 {
        return Refresh::Failed(format!("git worktree add: {}", tail(&add.stderr)));
    }
    let checkout = Checkout { runner, repo, dir };
    let dir = checkout.dir.as_str();
    let merge = slow(runner, timeouts::WRITE, dir, &["merge", "--no-edit", base]);
    let generated = Path::new(dir).join(MANIFEST_SCRIPT).exists();
    if merge.code != 0 {
        let unmerged = ask(runner, dir, &["diff", "--diff-filter=U", "--name-only"]);
        let files: Vec<String> = unmerged
            .stdout
            .lines()
            .filter(|f| !f.is_empty())
            .map(str::to_owned)
            .collect();
        if files.is_empty() {
            return Refresh::Failed(format!("git merge: {}", said(&merge)));
        }
        if !generated || files.iter().any(|f| f != MIGRATIONS_MANIFEST) {
            return Refresh::NeedsAuthor(files);
        }
    }
    if generated {
        if !regenerate(dir) {
            return Refresh::Failed("the migrations list could not be regenerated".into());
        }
        ask(runner, dir, &["add", "--", MIGRATIONS_MANIFEST]);
        let mid_merge = ask(
            runner,
            dir,
            &["rev-parse", "--verify", "--quiet", "MERGE_HEAD"],
        )
        .code
            == 0;
        let dirty = !ask(runner, dir, &["diff", "--cached", "--name-only"])
            .stdout
            .trim()
            .is_empty();
        if mid_merge || dirty {
            let message: &[&str] = if mid_merge {
                &["commit", "--no-edit"]
            } else {
                &[
                    "commit",
                    "-m",
                    "Regenerate the migrations list after the merge",
                ]
            };
            let made = slow(runner, timeouts::WRITE, dir, message);
            if made.code != 0 {
                return Refresh::Failed(format!("git commit: {}", said(&made)));
            }
        }
    }
    let Some(head) = word(&ask(runner, dir, &["rev-parse", "HEAD"])).filter(|h| h != commit) else {
        return Refresh::Nothing;
    };
    // Asked before publishing: a push the local branch cannot follow would leave every later round failing.
    if !can_move_branch(runner, repo, branch, commit, &head) {
        return Refresh::Blocked;
    }
    if ask(runner, repo, &["remote", "get-url", "origin"]).code == 0 {
        let push = slow(
            runner,
            timeouts::LONG,
            repo,
            &["push", "origin", &format!("{head}:refs/heads/{branch}")],
        );
        if push.code != 0 {
            return Refresh::Failed(format!("git push: {}", tail(&push.stderr)));
        }
    }
    if move_branch(runner, repo, branch, commit, &head) {
        Refresh::Refreshed(head)
    } else {
        Refresh::Failed(format!("the local branch {branch} could not be moved"))
    }
}

/// The local branch, where it is and the checkout that holds it, if any.
struct Local {
    reference: String,
    at: Option<String>,
    checkout: Option<String>,
}

fn local_branch(runner: &dyn Runner, repo: &str, branch: &str) -> Local {
    let reference = format!("refs/heads/{branch}");
    let at = word(&ask(
        runner,
        repo,
        &["rev-parse", "--verify", "--quiet", &reference],
    ));
    let checkout = checkout_of(runner, repo, &reference);
    Local {
        reference,
        at,
        checkout,
    }
}

fn checkout_of(runner: &dyn Runner, repo: &str, reference: &str) -> Option<String> {
    let held = format!("branch {reference}");
    let trees = ask(runner, repo, &["worktree", "list", "--porcelain"]).stdout;
    let tree = trees.split("\n\n").find(|w| w.lines().any(|l| l == held))?;
    tree.lines()
        .next()?
        .strip_prefix("worktree ")
        .map(str::to_owned)
}

/// Would [`move_branch`] succeed? A dry run tells whether a checkout would lose files.
fn can_move_branch(runner: &dyn Runner, repo: &str, branch: &str, from: &str, to: &str) -> bool {
    let local = local_branch(runner, repo, branch);
    match (local.at, local.checkout) {
        (None, _) => true,
        (Some(at), _) if at == to => true,
        (Some(at), _) if at != from => false,
        (_, None) => true,
        (_, Some(checkout)) => {
            ask(runner, &checkout, &["update-index", "-q", "--refresh"]);
            slow(
                runner,
                timeouts::WRITE,
                &checkout,
                &["read-tree", "-m", "-u", "--dry-run", from, to],
            )
            .code
                == 0
        }
    }
}

/// Fast-forwards the local branch; a checkout of it is moved along, and refuses
/// when its files would be lost.
fn move_branch(runner: &dyn Runner, repo: &str, branch: &str, from: &str, to: &str) -> bool {
    let local = local_branch(runner, repo, branch);
    let done = match (local.at, local.checkout) {
        (None, _) => ask(runner, repo, &["update-ref", &local.reference, to]),
        (Some(at), _) if at == to => return true,
        (Some(at), _) if at != from => return false,
        (_, Some(checkout)) => slow(
            runner,
            timeouts::WRITE,
            &checkout,
            &["merge", "--ff-only", "--quiet", to],
        ),
        (_, None) => ask(runner, repo, &["update-ref", &local.reference, to, from]),
    };
    done.code == 0
}

/// Where a delivered branch points now (`branch-head.ts`).
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum BranchHead {
    At(String),
    /// No such checkout or ref here: nothing to compare against.
    Unknown,
    /// Asked, and git did not say.
    Unreadable,
}

/// The local ref first, then `origin`'s.
pub fn branch_head(runner: &dyn Runner, repo: &str, branch: &str) -> BranchHead {
    if !Path::new(repo).exists() {
        return BranchHead::Unknown;
    }
    for reference in [
        format!("refs/heads/{branch}^{{commit}}"),
        format!("refs/remotes/origin/{branch}^{{commit}}"),
    ] {
        let out = ask(
            runner,
            repo,
            &["rev-parse", "--verify", "--quiet", &reference],
        );
        match out.code {
            0 => return word(&out).map_or(BranchHead::Unreadable, BranchHead::At),
            1 => {}
            _ => return BranchHead::Unreadable,
        }
    }
    BranchHead::Unknown
}

/// The branch head after taking in what a person pushed: the branch is fetched
/// and the local one moved forward to it. A rewritten branch is taken only when
/// the local one never was at that commit and still sits on the delivered one.
/// Uncommitted files are never overwritten: git refuses, and the local head stays.
pub fn sync_branch_head(
    runner: &dyn Runner,
    repo: &str,
    branch: &str,
    delivered: &str,
) -> BranchHead {
    if !Path::new(repo).exists() {
        return BranchHead::Unknown;
    }
    let (local, remote) = (
        format!("refs/heads/{branch}"),
        format!("refs/remotes/origin/{branch}"),
    );
    if ask(runner, repo, &["remote", "get-url", "origin"]).code == 0 {
        slow(
            runner,
            timeouts::WRITE,
            repo,
            &["fetch", "--quiet", "origin", &format!("+{local}:{remote}")],
        );
    }
    let at = |reference: &str| {
        word(&ask(
            runner,
            repo,
            &[
                "rev-parse",
                "--verify",
                "--quiet",
                &format!("{reference}^{{commit}}"),
            ],
        ))
    };
    let (Some(mine), Some(theirs)) = (at(&local), at(&remote)) else {
        return branch_head(runner, repo, branch);
    };
    let holds = |old: &str, new: &str| {
        ask(runner, repo, &["merge-base", "--is-ancestor", old, new]).code == 0
    };
    if mine == theirs || holds(&theirs, &mine) {
        return BranchHead::At(mine);
    }
    let forward = holds(&mine, &theirs);
    if !forward {
        let seen = ask(runner, repo, &["reflog", "show", "--format=%H", &local]).stdout;
        let was_at = |sha: &str| seen.lines().any(|l| l == sha);
        // No reflog to tell reads as "cannot say": the local branch stays.
        if mine != delivered || !was_at(&mine) || was_at(&theirs) {
            return BranchHead::At(mine);
        }
    }
    match checkout_of(runner, repo, &local) {
        Some(checkout) if forward => slow(
            runner,
            timeouts::WRITE,
            &checkout,
            &["merge", "--ff-only", "--quiet", &theirs],
        ),
        Some(checkout) => slow(
            runner,
            timeouts::WRITE,
            &checkout,
            &["reset", "--keep", "--quiet", &theirs],
        ),
        None => ask(runner, repo, &["update-ref", &local, &theirs, &mine]),
    };
    at(&local).map_or(BranchHead::Unreadable, BranchHead::At)
}
