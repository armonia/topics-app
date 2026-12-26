//! `server/lib/topic-changes.ts`: what a conversation has touched, file by file.
//! Messages are the stored JSON; git comes through [`ChangesGit`].

use std::collections::HashMap;
use std::path::{Component, Path, PathBuf};

use serde_json::Value;
use topics_server_core::paths;

use super::shared_topic_changes::{TopicChangedFile, TopicChanges, TopicChangesGit};
use super::util::{js_trim, truthy};
use crate::ports::{ChangesGit, DiffStatEntry, TaskDiffRange, TaskRangeQuery, ToolDetails};

/// One path as the tool calls alone describe it.
#[derive(Debug, Clone, PartialEq, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TouchedFile {
    pub path: String,
    /// `created` when the first write on this path was a full-file write.
    pub kind: String,
    pub turns: u64,
    pub last_at: String,
}

/// The path a write tool call names, and whether it wrote the whole file.
fn written_path(call: &Value, details: &dyn ToolDetails) -> Option<(String, bool)> {
    if truthy(call.get("error")) {
        return None;
    }
    let stored = call.get("detail").filter(|d| truthy(Some(d)));
    let kind = |d: &Value| d.get("type").and_then(Value::as_str).map(str::to_string);
    let unknown = stored.is_some_and(|d| kind(d).as_deref() == Some("unknown"));
    let args = call
        .get("args")
        .filter(|a| a.as_object().is_some_and(|a| !a.is_empty()))
        .or_else(|| stored.filter(|_| unknown).and_then(|d| d.get("raw")).and_then(|r| r.get("args")));
    let derived;
    let detail = match stored.filter(|_| !unknown) {
        Some(detail) => detail,
        None => {
            derived = details.derive_tool_detail(call.get("name").and_then(Value::as_str).unwrap_or(""), args);
            &derived
        }
    };
    let whole = match kind(detail).as_deref() {
        Some("write") => true,
        Some("edit") => false,
        _ => return None,
    };
    let path = detail.get("filePath").and_then(Value::as_str).filter(|p| !p.is_empty())?;
    Some((path.to_string(), whole))
}

/// The files the write tool calls name, newest first. `turns` counts messages.
pub fn aggregate_touched_files(messages: &[Value], details: &dyn ToolDetails) -> Vec<TouchedFile> {
    let mut files: Vec<TouchedFile> = Vec::new();
    let mut at_path: HashMap<String, usize> = HashMap::new();
    for message in messages {
        let Some(calls) = message.get("toolCalls").and_then(Value::as_array).filter(|c| !c.is_empty()) else { continue };
        let mut this_turn: Vec<(String, bool)> = Vec::new();
        for (path, whole) in calls.iter().filter_map(|c| written_path(c, details)) {
            if !this_turn.iter().any(|(p, _)| *p == path) {
                this_turn.push((path, whole));
            }
        }
        let at = message.get("timestamp").and_then(Value::as_str).unwrap_or("");
        for (path, whole) in this_turn {
            match at_path.get(&path).and_then(|i| files.get_mut(*i)) {
                Some(seen) => {
                    seen.turns += 1;
                    if at > seen.last_at.as_str() {
                        seen.last_at = at.to_string();
                    }
                }
                None => {
                    at_path.insert(path.clone(), files.len());
                    let kind = if whole { "created" } else { "modified" };
                    files.push(TouchedFile { path, kind: kind.into(), turns: 1, last_at: at.to_string() });
                }
            }
        }
    }
    files.sort_by(|a, b| b.last_at.cmp(&a.last_at));
    files
}

/// The tool calls said what they did, git says what survived.
pub fn refine_kind<'a>(tool_kind: &'a str, xy: Option<&str>) -> &'a str {
    match xy.filter(|s| !s.is_empty()) {
        None => tool_kind,
        Some(xy) if xy.contains('?') => "created",
        Some(xy) if xy.contains('D') => "deleted",
        Some(xy) if xy.contains('A') => "created",
        Some(_) => "modified",
    }
}

/// Beyond this many paths a single git invocation stops being one command.
pub const MAX_GIT_PATHS: usize = 400;
/// Untracked files cost a count each: the first few only.
const MAX_UNTRACKED_COUNTS: usize = 50;

/// `target` cut where the disk ends: its longest existing prefix, symlinks
/// resolved, and the segments under it that are gone.
fn split_at_disk(target: &str) -> (PathBuf, Vec<String>) {
    let mut current = paths::resolve(target);
    let mut gone = Vec::new();
    loop {
        if let Ok(real) = paths::real(&current) {
            gone.reverse();
            return (real, gone);
        }
        let (Some(parent), Some(name)) = (current.parent(), current.file_name()) else { return (paths::resolve(target), Vec::new()) };
        gone.push(name.to_string_lossy().into_owned());
        current = parent.to_path_buf();
    }
}

/// The path with its symlinks resolved, without requiring it to exist.
fn canonical_path(target: &str) -> PathBuf {
    let (mut real, gone) = split_at_disk(target);
    real.extend(gone);
    real
}

/// `target` relative to `root` in git's spelling, or `None` when not under it.
pub fn path_in_tree(root: &Path, target: &Path) -> Option<String> {
    let below = paths::below(target, root)?;
    let parts: Vec<String> = below
        .components()
        .filter_map(|c| match c {
            Component::Normal(part) => Some(part.to_string_lossy().into_owned()),
            _ => None,
        })
        .collect();
    (!parts.is_empty()).then(|| parts.join("/"))
}

/// The tree a task's tool calls wrote in: its worktree, or only its folder name.
#[derive(Debug, Clone, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum TaskTree {
    Path(String),
    Name(String),
}

fn tree_path_of(path: &str, tree: &TaskTree) -> Option<String> {
    match tree {
        TaskTree::Path(tree) => {
            let root = canonical_path(tree);
            let target = if Path::new(path).is_absolute() { PathBuf::from(path) } else { paths::resolve(root.join(path)) };
            path_in_tree(&root, &canonical_path(&paths::text(&target)))
        }
        TaskTree::Name(name) => {
            if !Path::new(path).is_absolute() {
                let segments: Vec<&str> = path.split(['\\', '/']).filter(|s| !s.is_empty() && *s != ".").collect();
                return (!segments.is_empty() && !segments.contains(&"..")).then(|| segments.join("/"));
            }
            let (_, gone) = split_at_disk(path);
            let at = gone.iter().position(|s| s == name)?;
            (at + 1 < gone.len()).then(|| gone[at + 1..].join("/"))
        }
    }
}

fn uncounted(file: &TouchedFile) -> TopicChangedFile {
    TopicChangedFile {
        path: file.path.clone(),
        kind: file.kind.clone(),
        turns: file.turns,
        last_at: file.last_at.clone(),
        added: None,
        removed: None,
        binary: None,
        in_range: None,
    }
}

fn newest_first(files: &mut [TopicChangedFile]) {
    files.sort_by(|a, b| b.last_at.cmp(&a.last_at));
}

/// The files of a diff range with the turns of the tool calls naming them in the
/// task's tree, and the tool calls the range does not hold.
pub fn range_files(stat: &[DiffStatEntry], touched: &[TouchedFile], tree: Option<&TaskTree>) -> (Vec<TopicChangedFile>, Vec<TouchedFile>) {
    let mut writes: HashMap<&str, (u64, String)> = stat.iter().map(|s| (s.path.as_str(), (0, String::new()))).collect();
    let mut rest = Vec::new();
    for file in touched {
        let rel = tree.and_then(|tree| tree_path_of(&file.path, tree));
        match rel.and_then(|rel| writes.get_mut(rel.as_str())) {
            Some(seen) => {
                seen.0 += file.turns;
                if file.last_at > seen.1 {
                    seen.1 = file.last_at.clone();
                }
            }
            None => rest.push(file.clone()),
        }
    }
    let mut files: Vec<TopicChangedFile> = stat
        .iter()
        .map(|s| {
            let (turns, last_at) = writes.get(s.path.as_str()).cloned().unwrap_or_default();
            let kind = match s.status.as_str() {
                "A" => "created",
                "D" => "deleted",
                _ => "modified",
            };
            let binary = s.additions < 0.0 || s.deletions < 0.0;
            TopicChangedFile {
                path: s.path.clone(),
                kind: kind.into(),
                turns,
                last_at,
                added: Some(if binary { 0.0 } else { s.additions }),
                removed: Some(if binary { 0.0 } else { s.deletions }),
                binary: binary.then_some(true),
                in_range: Some(true),
            }
        })
        .collect();
    newest_first(&mut files);
    (files, rest)
}

/// What the `/changes` route knows about the task dispatched to a topic.
#[derive(Debug, Clone, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TaskAnchor {
    pub id: String,
    pub delivery_branch: Option<String>,
    pub delivery_commit: Option<String>,
    pub delivery_files: Option<f64>,
    pub attempt_branch: Option<String>,
}

#[derive(Debug, Clone, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WorktreeAnchor {
    pub abs_path: String,
    pub mode: String,
    pub branch_name: Option<String>,
}

#[derive(Debug, Clone, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TopicRangeAnchors {
    pub task: TaskAnchor,
    pub worktree: Option<WorktreeAnchor>,
    pub repo_path: Option<String>,
}

/// Where a topic's changes are read.
#[derive(Debug, Clone)]
pub enum TopicChangeTarget {
    Range { range: TaskDiffRange, stat: Option<Vec<DiffStatEntry>> },
    /// `HEAD` against the working tree, limited to `paths`.
    Head { cwd: String, paths: Vec<String>, has_head: bool },
}

fn repo_root(git: &dyn ChangesGit, cwd: &str) -> Option<String> {
    let (code, text) = git.git(cwd, &["rev-parse", "--show-toplevel"]);
    let root = js_trim(&text);
    (code == 0 && !root.is_empty()).then(|| paths::text(&canonical_path(root)))
}

fn current_branch(git: &dyn ChangesGit, cwd: &str) -> String {
    let named = git.git(cwd, &["branch", "--show-current"]).1;
    if !js_trim(&named).is_empty() {
        return js_trim(&named).to_string();
    }
    let short = git.git(cwd, &["rev-parse", "--short", "HEAD"]).1;
    let short = js_trim(&short);
    if short.is_empty() { "HEAD".into() } else { short.to_string() }
}

/// What `origin/HEAD` points at, else `main`, else `master`.
pub fn base_branch_of(git: &dyn ChangesGit, cwd: &str) -> Option<String> {
    let (code, text) = git.git(cwd, &["symbolic-ref", "--short", "refs/remotes/origin/HEAD"]);
    if code == 0 {
        let named = js_trim(&text);
        let named = named.strip_prefix("origin/").unwrap_or(named);
        if !named.is_empty() {
            return Some(named.to_string());
        }
    }
    ["main", "master"]
        .into_iter()
        .find(|c| git.git(cwd, &["rev-parse", "--verify", "--quiet", &format!("refs/heads/{c}")]).0 == 0)
        .map(str::to_string)
}

fn has_head(git: &dyn ChangesGit, cwd: &str) -> bool {
    git.git(cwd, &["rev-parse", "--verify", "HEAD"]).0 == 0
}

/// Only a branch worktree still on disk is live.
fn live_worktree(anchors: &TopicRangeAnchors) -> Option<&WorktreeAnchor> {
    anchors.worktree.as_ref().filter(|w| w.mode == "branch" && !w.abs_path.is_empty() && Path::new(&w.abs_path).exists())
}

fn task_range_target(git: &dyn ChangesGit, anchors: &TopicRangeAnchors) -> Option<TopicChangeTarget> {
    let task = &anchors.task;
    let range = git.task_diff_range(&TaskRangeQuery {
        task_id: &task.id,
        worktree: live_worktree(anchors).map(|w| (w.abs_path.as_str(), w.branch_name.as_deref())),
        repo_path: anchors.repo_path.as_deref(),
        delivery_branch: task.delivery_branch.as_deref(),
        delivery_commit: task.delivery_commit.as_deref(),
    })?;
    let Some(measured) = task.delivery_files.filter(|_| range.source == "delivery-commit") else {
        return Some(TopicChangeTarget::Range { range, stat: None });
    };
    // A delivery range holding more files than the review measured is not the card's.
    let stat = git.diff_stat(&range.cwd, &range.range, false, None);
    (stat.len() as f64 <= measured).then_some(TopicChangeTarget::Range { range, stat: Some(stat) })
}

fn absolute_in(root: &Path, path: &str) -> PathBuf {
    if Path::new(path).is_absolute() { PathBuf::from(path) } else { paths::resolve(root.join(path)) }
}

/// The tool calls' paths inside `root`, repository-relative, and the rest.
fn split_by_repo(root: &str, touched: &[TouchedFile]) -> (Vec<(TouchedFile, String)>, Vec<TouchedFile>) {
    let (mut inside, mut outside) = (Vec::new(), Vec::new());
    let root = Path::new(root);
    for file in touched {
        let canonical = canonical_path(&paths::text(&absolute_in(root, &file.path)));
        match path_in_tree(root, &canonical) {
            Some(rel) => inside.push((file.clone(), rel)),
            None => outside.push(file.clone()),
        }
    }
    (inside, outside)
}

/// The target of a topic: the task's range first, else its write calls against `HEAD`.
pub fn resolve_topic_change_target(
    git: &dyn ChangesGit,
    cwd: Option<&str>,
    messages: &[Value],
    anchors: Option<&TopicRangeAnchors>,
    touched: &[TouchedFile],
) -> Option<TopicChangeTarget> {
    let used_a_tool = || messages.iter().any(|m| m.get("toolCalls").and_then(Value::as_array).is_some_and(|c| !c.is_empty()));
    if let Some(anchors) = anchors.filter(|_| used_a_tool()) {
        if let Some(target) = task_range_target(git, anchors) {
            return Some(target);
        }
    }
    let cwd = cwd.filter(|c| !c.is_empty())?;
    if touched.is_empty() {
        return None;
    }
    let root = repo_root(git, cwd)?;
    let paths: Vec<String> = split_by_repo(&root, touched).0.into_iter().take(MAX_GIT_PATHS).map(|(_, rel)| rel).collect();
    let has_head = !paths.is_empty() && has_head(git, &root);
    Some(TopicChangeTarget::Head { cwd: root, paths, has_head })
}

/// The two revisions of a target: what the panel may ask the bytes of.
pub fn revs_of_target(git: &dyn ChangesGit, target: Option<&TopicChangeTarget>) -> Value {
    match target {
        Some(TopicChangeTarget::Range { range, .. }) => git.revs_of_range(&range.cwd, &range.range, range.live),
        Some(TopicChangeTarget::Head { cwd, has_head: true, .. }) => git.revs_of_range(cwd, "HEAD", true),
        _ => Value::Null,
    }
}

/// The tool calls' files crossed with git in `root`, and how many are dirty.
fn tool_call_files(git: &dyn ChangesGit, root: &str, touched: &[TouchedFile]) -> (Vec<TopicChangedFile>, usize) {
    let (inside, outside) = split_by_repo(root, touched);
    let scoped = &inside[..inside.len().min(MAX_GIT_PATHS)];
    let (mut status, mut numstat) = (String::new(), String::new());
    if !scoped.is_empty() {
        let spec = |head: &[&'static str]| -> Vec<&str> {
            head.iter().copied().chain(scoped.iter().map(|f| f.1.as_str())).collect()
        };
        let head = has_head(git, root);
        status = git.git(root, &spec(&["status", "--porcelain", "-z", "--"])).1;
        let diff: &[&'static str] = if head { &["diff", "HEAD", "--numstat", "-z", "--"] } else { &["diff", "--numstat", "-z", "--"] };
        numstat = git.git(root, &spec(diff)).1;
    }
    let mut xy_by_path: HashMap<String, String> = HashMap::new();
    xy_by_path.extend(git.parse_porcelain_z(&status));
    let stats = git.parse_numstat_z(&numstat);

    // Untracked files are absent from every diff against HEAD.
    let mut untracked_left = MAX_UNTRACKED_COUNTS;
    let mut files = Vec::new();
    for (file, rel) in scoped {
        let xy = xy_by_path.get(rel).map(String::as_str);
        let mut stat = stats.iter().rfind(|s| s.path == *rel).cloned();
        if stat.is_none() && xy.is_some_and(|x| x.contains('?')) && untracked_left > 0 {
            untracked_left -= 1;
            let counted = git.parse_numstat_z(&git.git(root, &["diff", "--no-index", "--numstat", "-z", "--", "/dev/null", rel]).1);
            stat = counted.iter().find(|s| s.path == *rel).or(counted.first()).cloned();
        }
        files.push(TopicChangedFile {
            path: rel.clone(),
            kind: refine_kind(&file.kind, xy).to_string(),
            added: stat.as_ref().map(|s| if s.binary { 0.0 } else { s.added }),
            removed: stat.as_ref().map(|s| if s.binary { 0.0 } else { s.removed }),
            binary: stat.as_ref().filter(|s| s.binary).map(|_| true),
            ..uncounted(file)
        });
    }
    files.extend(inside.iter().skip(MAX_GIT_PATHS).map(|f| uncounted(&f.0)));
    files.extend(outside.iter().map(uncounted));
    (files, xy_by_path.len())
}

fn range_changes(
    git: &dyn ChangesGit,
    range: &TaskDiffRange,
    stat: Option<Vec<DiffStatEntry>>,
    anchors: &TopicRangeAnchors,
    touched: &[TouchedFile],
) -> (Vec<TopicChangedFile>, TopicChangesGit) {
    let task = &anchors.task;
    let worktree = anchors.worktree.as_ref();
    let root = paths::text(&canonical_path(&range.cwd));
    let stat = stat.unwrap_or_else(|| git.diff_stat(&range.cwd, &range.range, range.live, Some(MAX_UNTRACKED_COUNTS)));
    let task_branch = task.delivery_branch.as_deref().or(task.attempt_branch.as_deref());
    let delivered_from = task_branch.and_then(|b| b.rsplit('/').next()).filter(|s| !s.is_empty());
    let tree = worktree
        .filter(|w| !w.abs_path.is_empty())
        .map(|w| TaskTree::Path(w.abs_path.clone()))
        .or_else(|| delivered_from.map(|n| TaskTree::Name(n.to_string())));
    let (mut files, rest) = range_files(&stat, touched, tree.as_ref());
    // The rest is asked of git only in the tree the range reads, the live worktree.
    let outside = match (rest.is_empty(), range.live) {
        (true, _) => Vec::new(),
        (false, true) => tool_call_files(git, &root, &rest).0,
        (false, false) => rest.iter().map(uncounted).collect(),
    };
    let branch = live_worktree(anchors)
        .and_then(|w| w.branch_name.clone())
        .or_else(|| worktree.and_then(|w| w.branch_name.clone()))
        .or_else(|| task_branch.map(str::to_string))
        .unwrap_or_else(|| current_branch(git, &range.cwd));
    let base = base_branch_of(git, &range.cwd).filter(|b| !b.is_empty());
    if !outside.is_empty() {
        files.extend(outside);
        newest_first(&mut files);
    }
    (files, TopicChangesGit { root, branch, base, dirty: None })
}

/// The changes of one topic. Outside a repository: the paths, the kinds the tool
/// calls imply, and `git: null`.
pub fn compute_topic_changes(git: &dyn ChangesGit, cwd: Option<&str>, messages: &[Value], anchors: Option<&TopicRangeAnchors>) -> TopicChanges {
    let details: &dyn ToolDetails = &AsDetails(git);
    let touched = aggregate_touched_files(messages, details);
    let target = resolve_topic_change_target(git, cwd, messages, anchors, &touched);
    let revs = revs_of_target(git, target.as_ref());
    match (target, anchors) {
        (Some(TopicChangeTarget::Range { range, stat }), Some(anchors)) => {
            let (files, repo) = range_changes(git, &range, stat, anchors, &touched);
            TopicChanges { files, git: Some(repo), task_id: Some(anchors.task.id.clone()), revs }
        }
        (Some(TopicChangeTarget::Head { cwd: root, .. }), _) => {
            let branch = current_branch(git, &root);
            let base = base_branch_of(git, &root).filter(|b| !b.is_empty());
            let (files, dirty) = tool_call_files(git, &root, &touched);
            TopicChanges { files, git: Some(TopicChangesGit { root, branch, base, dirty: Some(dirty) }), task_id: None, revs }
        }
        _ => TopicChanges { files: touched.iter().map(uncounted).collect(), git: None, task_id: None, revs: Value::Null },
    }
}

struct AsDetails<'a>(&'a dyn ChangesGit);

impl ToolDetails for AsDetails<'_> {
    fn derive_tool_detail(&self, name: &str, args: Option<&Value>) -> Value {
        self.0.derive_tool_detail(name, args)
    }
}
