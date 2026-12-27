//! What git says about a delivery that does not merge
//! (`server/services/conflict-git.ts`, KANBAN-RECON-07): which files, which
//! cards changed them, whether the mechanical cure is enough, and whether two
//! commits carry the same work.

use std::collections::HashSet;
use std::path::Path;

use regex::Regex;

use super::ConflictHost;

/// Generated lists: regenerated from their sources, never part of a card's own work.
pub const MIGRATIONS_MANIFEST: &str = "server/db/migrations-embedded.ts";
const MANIFEST_SCRIPT: &str = "scripts/gen-migrations-manifest.ts";

/// How long a command may take; the host turns it into its own limits.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Span {
    Query,
    Write,
    Long,
}

#[derive(Clone, Debug, Default)]
pub struct GitOut {
    pub code: i32,
    pub stdout: String,
    pub stderr: String,
}

pub(super) async fn git(host: &dyn ConflictHost, cwd: &str, args: &[&str], span: Span) -> GitOut {
    host.git(cwd, args.iter().map(|a| a.to_string()).collect(), span).await
}

pub(super) async fn query(host: &dyn ConflictHost, cwd: &str, args: &[&str]) -> GitOut {
    git(host, cwd, args, Span::Query).await
}

fn tail(text: &str) -> String {
    let text = text.trim();
    let mut from = text.len().saturating_sub(200);
    while !text.is_char_boundary(from) {
        from += 1;
    }
    text[from..].to_string()
}

/// `origin/main` when the repository has one, else the local `main`. A failed fetch compares against a stale copy.
pub async fn main_ref_of(host: &dyn ConflictHost, repo: &str) -> String {
    git(host, repo, &["fetch", "--quiet", "origin", "main"], Span::Write).await;
    let origin = query(host, repo, &["rev-parse", "--verify", "--quiet", "origin/main^{commit}"]).await;
    if origin.code == 0 && !origin.stdout.trim().is_empty() { "origin/main" } else { "main" }.to_string()
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum MergeProbe {
    Clean,
    Conflict(Vec<String>),
    Unknown,
}

/// The files `merge-tree --write-tree --name-only` lists after the tree line.
fn conflicted_files(stdout: &str) -> Vec<String> {
    let all: Vec<&str> = stdout.lines().collect();
    match all.iter().position(|l| l.is_empty()) {
        Some(blank) if blank > 1 => all[1..blank].iter().filter(|l| !l.is_empty()).map(|l| l.to_string()).collect(),
        _ => Vec::new(),
    }
}

/// Does `commit` merge into `base`? Read without touching any checkout.
pub async fn probe_merge(host: &dyn ConflictHost, repo: &str, base: &str, commit: &str) -> MergeProbe {
    let out = query(host, repo, &["merge-tree", "--write-tree", "--name-only", base, commit]).await;
    // A spawn that failed answers 1 too: only a tree line on stdout is an answer.
    let tree = out.stdout.lines().next().unwrap_or_default();
    if tree.len() < 40 || !tree.bytes().all(|b| b.is_ascii_hexdigit()) {
        return MergeProbe::Unknown;
    }
    match out.code {
        0 => MergeProbe::Clean,
        1 => MergeProbe::Conflict(conflicted_files(&out.stdout)),
        _ => MergeProbe::Unknown,
    }
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ChangedBy {
    /// Short card id, or `None` for a change no card accounts for.
    pub card: Option<String>,
    pub title: String,
}

/// Who changed the conflicting files on main since the delivery left it.
pub async fn changed_by(host: &dyn ConflictHost, repo: &str, base: &str, commit: &str, files: &[String]) -> Vec<ChangedBy> {
    if files.is_empty() {
        return Vec::new();
    }
    let range = format!("{commit}..{base}");
    let mut args = vec!["log", "--format=%H%x1f%s%x1f%b%x1e", "--max-count=30", &range, "--"];
    args.extend(files.iter().map(String::as_str));
    let out = query(host, repo, &args).await;
    let Ok(tag) = Regex::new(r"(?i)\bcard[ /-]([0-9a-f]{8})\b") else { return Vec::new() };
    if out.code != 0 {
        return Vec::new();
    }
    let mut seen = HashSet::new();
    let mut who = Vec::new();
    for entry in out.stdout.split('\u{1e}') {
        let mut fields = entry.trim().split('\u{1f}');
        let Some(sha) = fields.next().filter(|s| !s.is_empty()) else { continue };
        let subject = fields.next().unwrap_or_default();
        let body = fields.next().unwrap_or_default();
        let known = host.card_of_commit(sha);
        let card = match &known {
            Some((id, _)) => Some(id.chars().take(8).collect()),
            None => tag.captures(&format!("{subject}\n{body}")).and_then(|c| c.get(1)).map(|m| m.as_str().to_lowercase()),
        };
        if seen.insert(card.clone().unwrap_or_else(|| subject.to_string())) {
            who.push(ChangedBy { card, title: known.map_or_else(|| subject.to_string(), |(_, title)| title) });
        }
    }
    who.truncate(8);
    who
}

/// The work a commit carries over `base`, hunk positions and generated lists left out; `None` = cannot tell.
async fn work_of(host: &dyn ConflictHost, repo: &str, base: &str, commit: &str) -> Option<String> {
    let fork = query(host, repo, &["merge-base", base, commit]).await.stdout.trim().to_string();
    if fork.is_empty() {
        return None;
    }
    let exclude = format!(":(exclude){MIGRATIONS_MANIFEST}");
    let diff = query(host, repo, &["diff", "--binary", "--full-index", "--no-renames", &fork, commit, "--", ".", &exclude]).await;
    (diff.code == 0).then(|| host.normalize_patch(&diff.stdout).unwrap_or_default())
}

/// Same work on both commits. Unreadable counts as changed: a verdict is only kept on proof.
pub async fn same_work(host: &dyn ConflictHost, repo: &str, base: &str, before: &str, after: &str) -> bool {
    let a = work_of(host, repo, base, before).await;
    a.is_some() && a == work_of(host, repo, base, after).await
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Refresh {
    Refreshed(String),
    /// Main is already in the branch: nothing mechanical left to do.
    Nothing,
    /// The merge needs somebody who knows the code.
    NeedsAuthor(Vec<String>),
    /// The local branch cannot follow: nothing was published.
    Blocked(String),
    Failed(String),
}

/// The head of the branch on origin when it is ahead of the delivery, else the delivery.
async fn published_head(host: &dyn ConflictHost, repo: &str, branch: &str, commit: &str) -> String {
    let tracking = format!("refs/remotes/origin/{branch}");
    let spec = format!("+refs/heads/{branch}:{tracking}");
    if git(host, repo, &["fetch", "--quiet", "origin", &spec], Span::Write).await.code != 0 {
        return commit.to_string();
    }
    let head = query(host, repo, &["rev-parse", "--verify", "--quiet", &tracking]).await.stdout.trim().to_string();
    if !head.is_empty() && query(host, repo, &["merge-base", "--is-ancestor", commit, &head]).await.code == 0 { head } else { commit.to_string() }
}

/// The mechanical cure, with no agent turn: merge main into the delivered
/// branch, regenerate the migrations list and publish with a plain push.
pub async fn refresh_base(host: &dyn ConflictHost, repo: &str, base: &str, branch: &str, commit: &str) -> Refresh {
    let start = published_head(host, repo, branch, commit).await;
    if start == commit && query(host, repo, &["merge-base", "--is-ancestor", base, commit]).await.code == 0 {
        return Refresh::Nothing;
    }
    let dir = match host.scratch_dir() {
        Ok(root) => root.join(format!("{}-{}", commit.chars().take(12).collect::<String>(), std::process::id())).to_string_lossy().into_owned(),
        Err(why) => return Refresh::Failed(why),
    };
    let drop_dir = ["worktree", "remove", "--force", dir.as_str()];
    git(host, repo, &drop_dir, Span::Long).await;
    let add = git(host, repo, &["worktree", "add", "--detach", &dir, &start], Span::Long).await;
    if add.code != 0 {
        return Refresh::Failed(format!("git worktree add: {}", tail(&add.stderr)));
    }
    let done = merged_in(host, repo, &dir, base, branch, commit).await;
    git(host, repo, &drop_dir, Span::Long).await;
    done
}

async fn merged_in(host: &dyn ConflictHost, repo: &str, dir: &str, base: &str, branch: &str, commit: &str) -> Refresh {
    let merge = git(host, dir, &["merge", "--no-edit", base], Span::Write).await;
    let generated = Path::new(dir).join(MANIFEST_SCRIPT).exists();
    if merge.code != 0 {
        let unmerged = query(host, dir, &["diff", "--diff-filter=U", "--name-only"]).await;
        let files: Vec<String> = unmerged.stdout.lines().filter(|l| !l.is_empty()).map(str::to_string).collect();
        if files.is_empty() {
            let said = if merge.stderr.trim().is_empty() { &merge.stdout } else { &merge.stderr };
            return Refresh::Failed(format!("git merge: {}", tail(said)));
        }
        if !generated || files.iter().any(|f| f != MIGRATIONS_MANIFEST) {
            return Refresh::NeedsAuthor(files);
        }
    }
    if generated {
        if !host.regenerate(dir).await {
            return Refresh::Failed("the migrations list could not be regenerated".into());
        }
        query(host, dir, &["add", "--", MIGRATIONS_MANIFEST]).await;
        let mid_merge = query(host, dir, &["rev-parse", "--verify", "--quiet", "MERGE_HEAD"]).await.code == 0;
        let dirty = !query(host, dir, &["diff", "--cached", "--name-only"]).await.stdout.trim().is_empty();
        if mid_merge || dirty {
            let args: &[&str] = if mid_merge { &["commit", "--no-edit"] } else { &["commit", "-m", "Regenerate the migrations list after the merge"] };
            let done = git(host, dir, args, Span::Write).await;
            if done.code != 0 {
                return Refresh::Failed(format!("git commit: {}", tail(&done.stderr)));
            }
        }
    }
    let head = query(host, dir, &["rev-parse", "HEAD"]).await.stdout.trim().to_string();
    if head.is_empty() || head == commit {
        return Refresh::Nothing;
    }
    // Asked before publishing: a push the local branch cannot follow would leave every later round failing.
    if !follow(host, repo, branch, commit, &head, true).await {
        return Refresh::Blocked(format!("the local branch {branch} cannot be moved"));
    }
    if query(host, repo, &["remote", "get-url", "origin"]).await.code == 0 {
        let spec = format!("{head}:refs/heads/{branch}");
        let push = git(host, repo, &["push", "origin", &spec], Span::Long).await;
        if push.code != 0 {
            return Refresh::Failed(format!("git push: {}", tail(&push.stderr)));
        }
    }
    if follow(host, repo, branch, commit, &head, false).await {
        Refresh::Refreshed(head)
    } else {
        Refresh::Failed(format!("the local branch {branch} could not be moved"))
    }
}

/// Fast-forwards the local branch, moving a checkout of it along. `dry` only
/// asks whether it would succeed: a checkout that would lose files refuses.
async fn follow(host: &dyn ConflictHost, repo: &str, branch: &str, from: &str, to: &str, dry: bool) -> bool {
    let name = format!("refs/heads/{branch}");
    let at = query(host, repo, &["rev-parse", "--verify", "--quiet", &name]).await.stdout.trim().to_string();
    let trees = query(host, repo, &["worktree", "list", "--porcelain"]).await.stdout;
    let held = format!("branch {name}");
    let checkout = trees
        .split("\n\n")
        .find(|w| w.lines().any(|l| l == held))
        .and_then(|w| w.lines().next())
        .map(|l| l.trim_start_matches("worktree ").to_string());
    if at.is_empty() {
        return dry || query(host, repo, &["update-ref", &name, to]).await.code == 0;
    }
    if at == to {
        return true;
    }
    if at != from {
        return false;
    }
    match checkout {
        Some(dir) if dry => {
            query(host, &dir, &["update-index", "-q", "--refresh"]).await;
            git(host, &dir, &["read-tree", "-m", "-u", "--dry-run", from, to], Span::Write).await.code == 0
        }
        Some(dir) => git(host, &dir, &["merge", "--ff-only", "--quiet", to], Span::Write).await.code == 0,
        None => dry || query(host, repo, &["update-ref", &name, to, from]).await.code == 0,
    }
}
