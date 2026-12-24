//! `server/services/branch-status.ts` and `change-undone.ts`: does a branch, or a
//! commit, still hold something main does not have? Asked of the project's
//! repository, so it stays right after the checkout is gone.
//!
//! `Err` is "cannot tell": git failed or hit its deadline. The server folded some of
//! those into `gone` and `merged`; whoever reads them deletes work, so not here.

use std::collections::hash_map::{Entry, HashMap};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::LazyLock;
use std::time::{SystemTime, UNIX_EPOCH};

use regex::Regex;
use serde::Serialize;

use crate::api::{git, run_git, GitResult, QUERY};
use crate::cleanup::BranchState;

use super::own_commits::{commit_is_in, list_own_commits, parse_count, yes_no, OwnCommitsOptions};

/// Generated, build output, lockfiles and lockstep versions: never unique work.
static NOISE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(concat!(
        r"(^|/)(bun\.lock|package-lock\.json|pnpm-lock\.yaml|yarn\.lock|Cargo\.lock|package\.json|tauri\.conf\.json|Cargo\.toml)$",
        r"|(^|/)(public|dist|node_modules)/",
    ))
    .expect("constant pattern")
});

/// How many commits of main [`branch_content_was_on_main`] looks at.
const WAS_ON_MAIN_CANDIDATES: &str = "-n200";
/// Above this many hunks, "cannot tell".
const MAX_HUNKS: usize = 200;
/// macOS rewrites pathspecs to NFC, and a path stored in NFD would match nothing.
const RAW_PATHS: [&str; 2] = ["-c", "core.precomposeunicode=false"];

fn failed(args: &[&str], out: &GitResult) -> String {
    let asked: Vec<&str> = args.iter().take(3).copied().collect();
    let said: String = out.stderr.trim().chars().take(200).collect();
    format!("git {} è uscito {}: {said}", asked.join(" "), out.code)
}

/// A yes or no question.
fn asks(repo: &Path, args: &[&str]) -> Result<bool, String> {
    let out = git(repo, args);
    yes_no(&out).ok_or_else(|| failed(args, &out))
}

fn reads(repo: &Path, args: &[&str]) -> Result<String, String> {
    let out = git(repo, args);
    if out.ok() { Ok(out.stdout) } else { Err(failed(args, &out)) }
}

/// A value git may not have: empty then.
fn reads_optional(repo: &Path, args: &[&str]) -> Result<String, String> {
    let out = git(repo, args);
    match yes_no(&out) {
        Some(true) => Ok(out.stdout.trim().to_owned()),
        Some(false) => Ok(String::new()),
        None => Err(failed(args, &out)),
    }
}

/// `diff --quiet` between two commits on some paths.
fn same_on(repo: &Path, a: &str, b: &str, paths: &[String]) -> Result<bool, String> {
    let mut args = RAW_PATHS.to_vec();
    args.extend(["diff", "--quiet", a, b, "--"]);
    args.extend(paths.iter().map(String::as_str));
    asks(repo, &args)
}

/// Only the files whose diff would be real work.
pub fn filter_unique_source_files<'a>(paths: impl IntoIterator<Item = &'a str>) -> Vec<String> {
    paths.into_iter().map(str::trim).filter(|p| !p.is_empty() && !NOISE.is_match(p)).map(str::to_owned).collect()
}

/// `integration_branch` with a failed read kept apart from "not configured".
fn trunk_of(repo: &Path) -> Result<String, String> {
    let configured = reads_optional(repo, &["config", "--get", "topics.mainBranch"])?;
    if !configured.is_empty() {
        return Ok(configured);
    }
    let head = reads_optional(repo, &["symbolic-ref", "--short", "-q", "refs/remotes/origin/HEAD"])?;
    Ok(head.strip_prefix("origin/").filter(|name| !name.is_empty()).unwrap_or("main").to_owned())
}

/// The main a landing verdict is asked of: the published one, or the local one in a
/// repository that has none or does not publish.
pub fn published_main_ref(repo: &Path) -> Result<String, String> {
    let trunk = trunk_of(repo)?;
    if publish_main_disabled(repo)? {
        return Ok(trunk);
    }
    let remote = format!("refs/remotes/origin/{trunk}");
    let exists = asks(repo, &["rev-parse", "--verify", "--quiet", &format!("{remote}^{{commit}}")])?;
    Ok(if exists { remote } else { trunk })
}

/// `topics.publishMain false`: origin does not take this main.
pub fn publish_main_disabled(repo: &Path) -> Result<bool, String> {
    Ok(reads_optional(repo, &["config", "--type=bool", "--get", "topics.publishMain"])? == "false")
}

/// Is exactly this commit reachable from main? No guess on its content.
pub fn commit_is_ancestor(repo: &Path, commit: &str, main_ref: &str) -> Option<bool> {
    commit_is_in(repo, commit, main_ref)
}

pub fn branch_exists_in_repo(repo: &Path, branch: Option<&str>) -> Result<bool, String> {
    match branch.filter(|b| !b.is_empty()) {
        Some(branch) => asks(repo, &["rev-parse", "--verify", "--quiet", &format!("refs/heads/{branch}")]),
        None => Ok(false),
    }
}

/// `Merged` means nothing unique to lose: the tip is on main, or every source file
/// the branch changed is identical there (a squash).
pub fn branch_status_from_repo(repo: &Path, branch: Option<&str>, main_ref: &str) -> Result<BranchState, String> {
    let Some(branch) = branch.filter(|b| !b.is_empty()) else { return Ok(BranchState::Gone) };
    if !branch_exists_in_repo(repo, Some(branch))? {
        return Ok(BranchState::Gone);
    }
    if asks(repo, &["merge-base", "--is-ancestor", branch, main_ref])? {
        return Ok(BranchState::Merged);
    }
    // Without a shared history the contents cannot be compared.
    if !asks(repo, &["merge-base", branch, main_ref])? {
        return Ok(BranchState::Unmerged);
    }
    // Known defect, kept: without `-z` git quotes a name with an accent, the quoted
    // name matches no file, and "no difference" reads as merged.
    let listed = reads(repo, &["diff", "--name-only", &format!("{main_ref}...{branch}")])?;
    let own: Vec<String> = listed.split('\n').map(str::trim).filter(|p| !p.is_empty()).map(str::to_owned).collect();
    if own.is_empty() {
        return Ok(BranchState::Merged);
    }
    // Noise is ignored next to a source change; alone, it is the branch's whole work.
    let source = filter_unique_source_files(own.iter().map(String::as_str));
    let compared = if source.is_empty() { own } else { source };
    let mut args = vec!["diff", "--quiet", branch, main_ref, "--"];
    args.extend(compared.iter().map(String::as_str));
    Ok(if asks(repo, &args)? { BranchState::Merged } else { BranchState::Unmerged })
}

/// What a single commit can answer.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum CommitStatus {
    /// The object is no longer in the repository.
    Gone,
    Merged,
    Unmerged,
    /// It carries no source change: it neither confirms nor denies, ask the branch.
    Empty,
    /// It reached main and was undone afterwards.
    Reverted,
}

/// The verdict on a delivered commit, which outlives its branch. It is on main as an
/// ancestor, as the land's copy (same author date and subject), or by content.
pub fn commit_status_from_repo(repo: &Path, commit: Option<&str>, main_ref: &str) -> Result<CommitStatus, String> {
    let Some(commit) = commit.filter(|c| !c.is_empty()) else { return Ok(CommitStatus::Gone) };
    if !asks(repo, &["rev-parse", "--verify", "--quiet", &format!("{commit}^{{commit}}")])? {
        return Ok(CommitStatus::Gone);
    }
    // What the commit itself brings. For a merge, the diff from the side it merged in:
    // from the first parent it would be main's own files.
    let parents = reads(repo, &["rev-list", "--parents", "-n", "1", commit])?.split_whitespace().skip(1).count();
    let base = match parents {
        0 => None,
        1 => Some(format!("{commit}^")),
        _ => Some(format!("{commit}^2")),
    };
    // Ancestry and the copy say the change reached main, not that it is still there.
    let arrived = || -> Result<CommitStatus, String> {
        let undone = match &base {
            Some(base) => change_undone_on(repo, base, commit, main_ref)?,
            None => None,
        };
        Ok(if undone == Some(true) { CommitStatus::Reverted } else { CommitStatus::Merged })
    };
    let inside = commit_is_in(repo, commit, main_ref);
    if inside.ok_or_else(|| format!("git merge-base non ha risposto su {commit} e {main_ref}"))? {
        return arrived();
    }
    // A merge cannot speak for the branch under it.
    if parents > 1 {
        return Ok(CommitStatus::Empty);
    }
    let head = reads(repo, &["log", "-1", "--format=%at%x09%s", commit])?;
    if let Some((at, subject)) = head.trim().split_once('\t').filter(|(at, subject)| !at.is_empty() && !subject.is_empty()) {
        let twins = reads(repo, &["log", main_ref, "-F", &format!("--grep={subject}"), "--format=%at%x09%s"])?;
        let wanted = format!("{at}\t{subject}");
        if twins.split('\n').any(|l| l.trim() == wanted) {
            return arrived();
        }
    }
    let mut listed = match &base {
        Some(base) => reads(repo, &["diff", "--name-only", base, commit])?,
        None => String::new(),
    };
    if listed.trim().is_empty() {
        listed = reads(repo, &["show", "--format=", "--name-only", commit])?;
    }
    let changed = filter_unique_source_files(listed.split('\n'));
    if changed.is_empty() {
        return Ok(CommitStatus::Empty);
    }
    // The quoted names of `branch_status_from_repo` apply here too.
    let mut args = vec!["diff", "--quiet", commit, main_ref, "--"];
    args.extend(changed.iter().map(String::as_str));
    Ok(if asks(repo, &args)? { CommitStatus::Merged } else { CommitStatus::Unmerged })
}

/// How many commits the branch has beyond main; `None` is "cannot tell", never 0.
pub fn count_commits_ahead(repo: &Path, branch: Option<&str>, main_ref: &str) -> Option<u64> {
    let branch = branch.filter(|b| !b.is_empty())?;
    parse_count(&reads(repo, &["rev-list", "--count", &format!("{main_ref}..{branch}")]).ok()?)
}

fn is_hex(text: &str, lengths: std::ops::RangeInclusive<usize>) -> bool {
    lengths.contains(&text.len()) && text.bytes().all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f'))
}

/// The full id of a commit, `None` when the repository does not have it.
pub fn resolve_commit(repo: &Path, reference: &str) -> Option<String> {
    let out = reads(repo, &["rev-parse", "--verify", "--quiet", &format!("{reference}^{{commit}}")]).ok()?;
    let sha = out.trim();
    is_hex(sha, 40..=40).then(|| sha.to_owned())
}

/// The files changed from `from` to `to` as literal pathspecs. A rename lists both
/// names, and nothing is filtered: one missing file would close a card by mistake.
fn literal_changes(repo: &Path, range: &[&str]) -> Option<Vec<String>> {
    let mut args = vec!["diff", "--name-only", "-z", "--no-renames"];
    args.extend_from_slice(range);
    let out = reads(repo, &args).ok()?;
    Some(out.split('\0').filter(|p| !p.is_empty()).map(|p| format!(":(literal){p}")).collect())
}

/// Every file the branch changed is identical on main. Strict on purpose: `false`
/// is also "cannot tell", and an empty list proves nothing.
pub fn branch_content_is_on_main(repo: &Path, branch: &str, main_ref: &str) -> bool {
    match literal_changes(repo, &[&format!("{main_ref}...{branch}")]) {
        Some(changed) if !changed.is_empty() => same_on(repo, branch, main_ref, &changed) == Ok(true),
        _ => false,
    }
}

/// The same asked of main's history: a commit after the fork where every file the
/// branch changed was identical, and nothing of it taken back since. `false` is also
/// "cannot tell".
pub fn branch_content_was_on_main(repo: &Path, branch: &str, main_ref: &str) -> bool {
    content_was_on_main(repo, branch, main_ref) == Some(true)
}

fn content_was_on_main(repo: &Path, branch: &str, main_ref: &str) -> Option<bool> {
    let base = reads(repo, &["merge-base", main_ref, branch]).ok()?;
    let base = base.trim();
    if base.is_empty() {
        return None;
    }
    let changed = literal_changes(repo, &[base, branch])?;
    if changed.is_empty() {
        // The branch gives back the tree it forked from: nothing to lose.
        let tree = |commit: &str| reads(repo, &["rev-parse", &format!("{commit}^{{tree}}")]).ok();
        let (from, to) = (tree(base)?, tree(branch)?);
        return Some(is_hex(from.trim(), 40..=64) && from.trim() == to.trim());
    }
    // Only main's own line, and only the commits that touched those files.
    let range = format!("{base}..{main_ref}");
    let mut args = RAW_PATHS.to_vec();
    args.extend(["rev-list", "--first-parent", WAS_ON_MAIN_CANDIDATES, &range, "--"]);
    args.extend(changed.iter().map(String::as_str));
    let candidates = reads(repo, &args).ok()?;
    let held = candidates.split('\n').map(str::trim).filter(|sha| !sha.is_empty()).any(|sha| {
        commit_is_in(repo, base, sha) == Some(true) && same_on(repo, branch, sha, &changed) == Ok(true)
    });
    Some(held && some_hunk_undone_on(repo, base, branch, main_ref, &changed) == Some(false))
}

/// A private folder under the temporary directory, removed when dropped.
struct Scratch(PathBuf);

impl Scratch {
    fn new() -> std::io::Result<Scratch> {
        static NEXT: AtomicU64 = AtomicU64::new(0);
        let nanos = SystemTime::now().duration_since(UNIX_EPOCH).map_or(0, |d| d.as_nanos());
        let name = format!("change-undone-{}-{nanos}-{}", std::process::id(), NEXT.fetch_add(1, Ordering::Relaxed));
        let dir = std::env::temp_dir().join(name);
        #[cfg_attr(not(unix), allow(unused_mut))]
        let mut builder = std::fs::DirBuilder::new();
        // It will hold source code: nobody else reads it.
        #[cfg(unix)]
        std::os::unix::fs::DirBuilderExt::mode(&mut builder, 0o700);
        builder.create(&dir)?;
        Ok(Scratch(dir))
    }
}

impl Drop for Scratch {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.0);
    }
}

/// Does the change apply forward on main's tree? Then every line it adds is absent and
/// every line it removes is there: it was undone. Means something only once the change
/// is known to have reached main. `Ok(None)`: an empty or binary diff cannot say.
pub fn change_undone_on(repo: &Path, base: &str, tip: &str, main_ref: &str) -> Result<Option<bool>, String> {
    let diff = reads(repo, &["diff", "--no-color", base, tip])?;
    if diff.trim().is_empty() {
        return Ok(None);
    }
    let scratch = Scratch::new().map_err(|error| error.to_string())?;
    let patch = scratch.0.join("change.patch");
    std::fs::write(&patch, &diff).map_err(|error| error.to_string())?;
    // A private index holds main's tree: the checkout and the repository stay as they are.
    let env = vec![("GIT_INDEX_FILE".to_owned(), scratch.0.join("index").to_string_lossy().into_owned())];
    let read_tree = ["read-tree", main_ref];
    let tree = run_git(repo, &read_tree, env.clone(), QUERY);
    if !tree.ok() {
        return Err(failed(&read_tree, &tree));
    }
    let patch = patch.to_string_lossy().into_owned();
    let apply = ["apply", "--cached", "--check", patch.as_str()];
    let check = run_git(repo, &apply, env, QUERY);
    let said = check.stderr.to_ascii_lowercase();
    match check.code {
        0 => Ok(Some(true)),
        _ if said.contains("without full index line") || said.contains("binary patch") => Ok(None),
        1 => Ok(Some(false)),
        _ => Err(failed(&apply, &check)),
    }
}

struct Hunk<'a> {
    /// On the branch's side, or on the base's for a deleted file.
    path: Option<&'a str>,
    removed: Vec<&'a str>,
    added: Vec<&'a str>,
}

fn split_into_hunks(diff: &str) -> Vec<Hunk<'_>> {
    let mut hunks: Vec<Hunk> = Vec::new();
    let (mut old, mut new) = (None, None);
    let mut in_header = false;
    for line in diff.split('\n') {
        if line.starts_with("diff --git ") {
            (old, new, in_header) = (None, None, true);
        } else if line.starts_with("@@ ") {
            in_header = false;
            hunks.push(Hunk { path: new.or(old), removed: Vec::new(), added: Vec::new() });
        } else if in_header {
            old = old.or(line.strip_prefix("--- a/"));
            new = new.or(line.strip_prefix("+++ b/"));
        } else if let Some(hunk) = hunks.last_mut() {
            if let Some(removed) = line.strip_prefix('-') {
                hunk.removed.push(removed);
            } else if let Some(added) = line.strip_prefix('+') {
                hunk.added.push(added);
            }
        }
    }
    hunks
}

/// How many times each line occurs in a file.
struct LineCounts(HashMap<String, usize>);

impl LineCounts {
    fn of(text: &str) -> LineCounts {
        let mut counts = HashMap::new();
        for line in text.split('\n') {
            *counts.entry(line.to_owned()).or_insert(0) += 1;
        }
        LineCounts(counts)
    }

    fn get(&self, line: &str) -> usize {
        self.0.get(line).copied().unwrap_or(0)
    }
}

/// `Some(None)`: the file is not there. `None`: git did not answer.
fn lines_at(repo: &Path, reference: &str, path: &str) -> Option<Option<LineCounts>> {
    let out = git(repo, &["show", &format!("{reference}:{path}")]);
    match out.code {
        0 => Some(Some(LineCounts::of(&out.stdout))),
        128 => Some(None),
        _ => None,
    }
}

/// Blank lines come and go with every edit: they are not asked.
fn any_real(lines: &[&str], test: impl Fn(&str) -> bool) -> bool {
    lines.iter().any(|l| !l.trim().is_empty() && test(l))
}

/// Is any part of the change undone on main, hunk by hunk? The work is there only if
/// every line it added is on main and none it replaced came back. Only `Some(false)`
/// may close a card; a line that cannot be told apart in its file is `None`.
pub fn some_hunk_undone_on(repo: &Path, base: &str, tip: &str, main_ref: &str, paths: &[String]) -> Option<bool> {
    let mut args = vec!["diff", "--no-color", "--no-renames", base, tip, "--"];
    args.extend(paths.iter().map(String::as_str));
    let diff = reads(repo, &args).ok()?;
    if diff.split('\n').any(|l| l.starts_with("Binary files ")) {
        return None;
    }
    let hunks = split_into_hunks(&diff);
    if hunks.is_empty() || hunks.len() > MAX_HUNKS {
        return None;
    }
    let mut files: HashMap<&str, (Option<LineCounts>, LineCounts)> = HashMap::new();
    for hunk in &hunks {
        let path = hunk.path.filter(|p| !p.is_empty())?;
        let (on_main, on_tip) = match files.entry(path) {
            Entry::Occupied(known) => known.into_mut(),
            Entry::Vacant(unread) => {
                let on_main = lines_at(repo, main_ref, path)?;
                let on_tip = lines_at(repo, tip, path)?.unwrap_or_else(|| LineCounts::of(""));
                unread.insert((on_main, on_tip))
            }
        };
        let Some(on_main) = on_main else {
            // The file is gone from main, and what the hunk added went with it.
            if !hunk.added.is_empty() || hunk.removed.is_empty() {
                return Some(true);
            }
            continue;
        };
        if any_real(&hunk.added, |l| on_tip.get(l) > 1) || any_real(&hunk.removed, |l| on_tip.get(l) > 0) {
            return None;
        }
        if any_real(&hunk.removed, |l| on_main.get(l) > on_tip.get(l)) || any_real(&hunk.added, |l| on_main.get(l) < on_tip.get(l)) {
            return Some(true);
        }
    }
    Some(false)
}

/// What a worktree made of its own, committed work only.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct WorktreeDiffStat {
    /// The most recent own commit.
    pub commit: Option<String>,
    pub files_changed: u64,
    pub insertions: u64,
    pub deletions: u64,
}

/// Measured from the parent of the oldest own commit, not from the merge-base, which
/// takes in the commits of whoever was parked in the shared checkout. Without
/// `branch`, the one HEAD is on. `None`: cannot be measured, never a zero.
pub fn worktree_diff_stat(cwd: &Path, branch: Option<&str>, main_ref: &str) -> Option<WorktreeDiffStat> {
    let branch = match branch {
        Some(branch) => branch.to_owned(),
        None => reads(cwd, &["symbolic-ref", "--quiet", "--short", "HEAD"]).ok()?.trim().to_owned(),
    };
    if branch.is_empty() {
        return None;
    }
    let own = list_own_commits(cwd, &branch, &OwnCommitsOptions { main_ref, ..Default::default() })?;
    let (Some(head), Some(oldest)) = (own.first(), own.last()) else { return Some(WorktreeDiffStat::default()) };
    // A root commit has no parent: the "before" is the empty tree.
    let base = resolve_commit(cwd, &format!("{oldest}^")).or_else(|| empty_tree(cwd))?;
    let numstat = reads(cwd, &["diff", "--numstat", &base, head]).ok()?;
    let mut stat = WorktreeDiffStat { commit: Some(head.clone()), ..Default::default() };
    for line in numstat.split('\n').filter(|l| !l.trim().is_empty()) {
        // A binary file is `-\t-`: a file, no lines.
        let mut counts = line.split('\t').map(|n| n.parse::<u64>().unwrap_or(0));
        stat.files_changed += 1;
        stat.insertions += counts.next().unwrap_or(0);
        stat.deletions += counts.next().unwrap_or(0);
    }
    Some(stat)
}

/// Asked of git: the id depends on the hash of the repository.
fn empty_tree(cwd: &Path) -> Option<String> {
    let out = reads(cwd, &["hash-object", "-t", "tree", "/dev/null"]).ok()?;
    let sha = out.trim();
    is_hex(sha, 40..=64).then(|| sha.to_owned())
}
