//! Which git range answers "what did THIS card change", also after its worktree
//! is gone (`server/services/task-diff-range.ts`).

use std::collections::{HashMap, HashSet};

use serde::{Deserialize, Serialize};

use super::text;
use crate::ports::{GitRun, RunPorts};

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct TaskDiffRange {
    /// `worktree`, `landed-merge` or `delivery-commit`.
    pub source: String,
    pub cwd: String,
    pub range: String,
    /// The After is the working tree.
    pub live: bool,
}

#[derive(Debug, Clone, Default, Deserialize)]
#[serde(default)]
pub struct WorktreeAnchor {
    pub cwd: String,
    pub branch: Option<String>,
}

#[derive(Debug, Clone, Default, Deserialize)]
#[serde(default)]
pub struct Delivery {
    pub branch: Option<String>,
    pub commit: Option<String>,
}

#[derive(Debug, Clone, Default, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct TaskDiffAnchors {
    pub task_id: String,
    pub worktree: Option<WorktreeAnchor>,
    pub repo_path: Option<String>,
    pub delivery: Option<Delivery>,
    pub main_ref: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
pub struct DiffRevs {
    pub base: String,
    pub head: Option<String>,
}

fn range(source: &str, cwd: &str, range: String, live: bool) -> TaskDiffRange {
    TaskDiffRange { source: source.into(), cwd: cwd.into(), range, live }
}

/// A full sha, sha1 or sha256.
fn is_sha(s: &str) -> bool {
    (40..=64).contains(&s.len()) && s.bytes().all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f'))
}

fn run(ports: &dyn RunPorts, cwd: &str, args: &[&str]) -> GitRun {
    ports.run_git(cwd, args, None)
}

fn sha_of(r: GitRun) -> Option<String> {
    let sha = text::trim(&r.stdout);
    (r.code == 0 && is_sha(sha)).then(|| sha.to_string())
}

fn rev_parse(ports: &dyn RunPorts, cwd: &str, reference: &str) -> Option<String> {
    sha_of(run(ports, cwd, &["rev-parse", "--verify", "--quiet", &format!("{reference}^{{commit}}")]))
}

fn empty_tree(ports: &dyn RunPorts, cwd: &str) -> Option<String> {
    sha_of(run(ports, cwd, &["hash-object", "-t", "tree", "/dev/null"]))
}

/// The parent of the oldest own commit, or the empty tree for a root.
fn base_of(ports: &dyn RunPorts, cwd: &str, oldest: &str) -> Option<String> {
    rev_parse(ports, cwd, &format!("{oldest}^")).or_else(|| empty_tree(ports, cwd))
}

/// The further on of the two candidates, or `a` when they are not in line.
fn furthest(ports: &dyn RunPorts, cwd: &str, a: String, b: Option<String>) -> String {
    match b {
        Some(b) if b != a && run(ports, cwd, &["merge-base", "--is-ancestor", &a, &b]).code == 0 => b,
        _ => a,
    }
}

fn lines(out: &str) -> Vec<&str> {
    out.split('\n').map(text::trim).filter(|s| !s.is_empty()).collect()
}

fn merge_base(ports: &dyn RunPorts, cwd: &str, a: &str, b: &str) -> Option<String> {
    sha_of(run(ports, cwd, &["merge-base", a, b]))
}

/// The range of a live worktree, and whether the branch has a commit of its own.
fn worktree_range(ports: &dyn RunPorts, cwd: &str, main_ref: &str, branch: Option<&str>) -> Option<(TaskDiffRange, bool)> {
    let branch = match branch.map(text::trim).filter(|b| !b.is_empty()) {
        Some(b) => b.to_string(),
        None => text::trim(&run(ports, cwd, &["symbolic-ref", "--quiet", "--short", "HEAD"]).stdout).to_string(),
    };
    if branch.is_empty() {
        return None;
    }
    let own = ports.list_own_commits(cwd, &branch, main_ref)?;
    let oldest = own.last();
    let mut base = match oldest {
        Some(oldest) => base_of(ports, cwd, oldest),
        None => rev_parse(ports, cwd, "HEAD").or_else(|| empty_tree(ports, cwd)),
    }?;
    if oldest.is_some() {
        base = furthest(ports, cwd, base, merge_base(ports, cwd, main_ref, &branch));
    }
    Some((range("worktree", cwd, base, true), oldest.is_some()))
}

/// The newest land merge on main that names the card.
fn landed_merge(ports: &dyn RunPorts, repo: &str, task_id: &str, main_ref: &str) -> Option<String> {
    let id = text::trim(task_id);
    if id.is_empty() {
        return None;
    }
    // The subject the land writes (`task-automerge.ts`).
    let grep = format!("--grep=merge task {id}");
    let r = run(ports, repo, &["log", main_ref, "--merges", "-n", "1", "-F", &grep, "--format=%H"]);
    if r.code != 0 {
        return None;
    }
    lines(&r.stdout).first().filter(|sha| is_sha(sha)).map(|s| s.to_string())
}

fn merge_range(repo: &str, sha: &str) -> TaskDiffRange {
    range("landed-merge", repo, format!("{sha}^1..{sha}"), false)
}

pub fn landed_merge_range(ports: &dyn RunPorts, repo: &str, task_id: &str, main_ref: Option<&str>) -> Option<TaskDiffRange> {
    landed_merge(ports, repo, task_id, main_ref.unwrap_or("main")).map(|sha| merge_range(repo, &sha))
}

/// The worktree is exactly what the land merged: nothing of its own left.
fn is_landed_tree(ports: &dyn RunPorts, cwd: &str, merge: &str) -> bool {
    if run(ports, cwd, &["merge-base", "--is-ancestor", "HEAD", &format!("{merge}^2")]).code != 0 {
        return false;
    }
    let st = run(ports, cwd, &["--no-optional-locks", "status", "--porcelain", "--untracked-files=normal"]);
    st.code == 0 && text::trim(&st.stdout).is_empty()
}

/// The range rebuilt from the delivery commit, for a land that left no merge.
pub fn delivery_commit_range(ports: &dyn RunPorts, repo: &str, delivery: &Delivery, main_ref: Option<&str>) -> Option<TaskDiffRange> {
    let main_ref = main_ref.unwrap_or("main");
    let wanted = delivery.commit.as_deref().map(text::trim).filter(|c| !c.is_empty())?;
    let sha = rev_parse(ports, repo, wanted)?;
    let others = ports.other_local_branches(repo, delivery.branch.as_deref().unwrap_or(main_ref), main_ref)?;
    // Through stdin: a thousand branches overflow argv on Windows.
    let excluded: String = std::iter::once(main_ref).chain(others.iter().map(String::as_str)).map(|r| format!("^{r}\n")).collect();
    let rl = ports.run_git(repo, &["rev-list", "--parents", &sha, "--stdin"], Some(&excluded));
    if rl.code != 0 {
        return None;
    }
    let mut parents: HashMap<&str, Vec<&str>> = HashMap::new();
    let mut oldest = None;
    for line in lines(&rl.stdout) {
        let mut words = line.split(' ');
        let Some(commit) = words.next() else { continue };
        if parents.insert(commit, words.collect()).is_none() {
            oldest = Some(commit);
        }
    }
    if let Some(oldest) = oldest {
        let tip = before_realigns(&sha, &parents);
        let joined = parents.get(oldest).cloned().unwrap_or_default();
        let base = if joined.len() > 1 && joined.iter().all(|p| !parents.contains_key(p)) {
            oldest.to_string()
        } else {
            base_of(ports, repo, oldest)?
        };
        let base = furthest(ports, repo, base, merge_base(ports, repo, main_ref, &tip));
        return Some(range("delivery-commit", repo, format!("{base}..{tip}"), false));
    }

    // The merge that brought the delivery in sits on main's first-parent line.
    let span = format!("{sha}..{main_ref}");
    let ancestry = run(ports, repo, &["rev-list", "--ancestry-path", "--merges", &span]);
    let first_parent = run(ports, repo, &["rev-list", "--first-parent", "--merges", &span]);
    if ancestry.code != 0 || first_parent.code != 0 {
        return None;
    }
    let on_main: HashSet<&str> = lines(&first_parent.stdout).into_iter().collect();
    let introducing = lines(&ancestry.stdout).into_iter().filter(|m| on_main.contains(m)).last().filter(|m| is_sha(m))?;
    if rev_parse(ports, repo, &format!("{introducing}^2")).as_deref() == Some(sha.as_str()) {
        return Some(range("landed-merge", repo, format!("{introducing}^1..{introducing}"), false));
    }
    let base = merge_base(ports, repo, &format!("{introducing}^1"), &sha)?;
    if base == sha {
        return None;
    }
    Some(range("delivery-commit", repo, format!("{base}..{sha}"), false))
}

/// The delivery without the realign merges that close it.
fn before_realigns(sha: &str, parents: &HashMap<&str, Vec<&str>>) -> String {
    let mut tip = sha;
    while let Some((first, merged)) = parents.get(tip).and_then(|p| p.split_first()) {
        if !parents.contains_key(first) || !merged.iter().any(|p| !parents.contains_key(p)) {
            break;
        }
        tip = first;
    }
    tip.to_string()
}

fn commit_or_tree(ports: &dyn RunPorts, cwd: &str, reference: &str) -> Option<String> {
    rev_parse(ports, cwd, reference).or_else(|| sha_of(run(ports, cwd, &["rev-parse", "--verify", "--quiet", &format!("{reference}^{{tree}}")])))
}

/// The two shas of a diff range; `None` when git cannot resolve it.
pub fn revs_of_range(ports: &dyn RunPorts, cwd: &str, range: &str, live: bool) -> Option<DiffRevs> {
    if live {
        return commit_or_tree(ports, cwd, range).map(|base| DiffRevs { base, head: None });
    }
    let (before, after) = range.split_once("..")?;
    if before.is_empty() || after.starts_with('.') {
        return None;
    }
    let base = commit_or_tree(ports, cwd, before);
    let head = rev_parse(ports, cwd, after);
    Some(DiffRevs { base: base?, head: Some(head?) })
}

/// Live worktree, then the land merge, then the delivery commit.
pub fn resolve_task_diff_range(ports: &dyn RunPorts, a: &TaskDiffAnchors) -> Option<TaskDiffRange> {
    let main_ref = a.main_ref.as_deref().unwrap_or("main");
    let repo = a.repo_path.as_deref().filter(|r| !r.is_empty());
    let mut merge: Option<Option<String>> = None;
    if let Some(worktree) = a.worktree.as_ref().filter(|w| !w.cwd.is_empty()) {
        if let Some((live, has_own)) = worktree_range(ports, &worktree.cwd, main_ref, worktree.branch.as_deref()) {
            let Some(repo) = repo.filter(|_| !has_own) else { return Some(live) };
            let found = landed_merge(ports, repo, &a.task_id, main_ref);
            if !found.as_ref().is_some_and(|m| is_landed_tree(ports, &worktree.cwd, m)) {
                return Some(live);
            }
            merge = Some(found);
        }
    }
    let repo = repo?;
    if let Some(sha) = merge.flatten().or_else(|| landed_merge(ports, repo, &a.task_id, main_ref)) {
        return Some(merge_range(repo, &sha));
    }
    delivery_commit_range(ports, repo, a.delivery.as_ref()?, Some(main_ref))
}
