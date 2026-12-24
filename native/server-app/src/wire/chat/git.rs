//! Git of a chat's changes (`lib/topic-changes.ts`, `lib/git-diff-stat.ts`):
//! `server_chat::ports::ChangesGit`, and the changeset the panel reads.

use std::collections::{HashMap, HashSet};
use std::io::Read;
use std::path::{Path, PathBuf};
use std::sync::Arc;

use serde_json::{json, Map, Value};
use topics_server_chat::external::topic_changes::{
    aggregate_touched_files, compute_topic_changes, resolve_topic_change_target, TopicChangeTarget, TopicRangeAnchors,
};
use topics_server_chat::ports::{ChangesGit, DiffStatEntry, Numstat, TaskDiffRange, TaskRangeQuery, ToolDetails};
use topics_server_core::rusqlite::Connection;
use topics_server_files::exec;
use topics_server_shared::ports::ToolDetailDeps;
use topics_server_tasks::ports::{BoardOwner, Clock, Completion, GitRun, RunPorts};
use topics_server_tasks::side::runs::auto_plan::CodingModel;
use topics_server_tasks::side::runs::diff_file::{self, BlobReply, DiffFileTarget, PatchOptions, UNQUOTED_PATHS};
use topics_server_tasks::side::runs::diff_range::{self, Delivery, TaskDiffAnchors, WorktreeAnchor};

use crate::App;

const UNTRACKED_FILE_CAP: usize = 500;
const DIFF_PATCH_CAP: usize = 200_000;
const BIG_FILE_BYTES: u64 = 512 * 1024 * 1024;
const BINARY_SNIFF_BYTES: usize = 8000;

/// `git -C cwd` for a question: it takes no lock and never fails loudly.
pub(crate) fn read_git(cwd: &str, args: &[&str]) -> (i32, String) {
    if !Path::new(cwd).is_dir() {
        return (1, String::new());
    }
    let argv: Vec<&str> = ["git", "--no-optional-locks"].into_iter().chain(args.iter().copied()).collect();
    let options = exec::Run { cwd: Some(PathBuf::from(cwd)), env: vec![("GIT_TERMINAL_PROMPT".into(), "0".into())], ..exec::Run::default() };
    match exec::run(&argv, options, exec::QUERY) {
        Ok(out) => (out.code.unwrap_or(124), out.stdout),
        Err(_) => (1, String::new()),
    }
}

/// `git diff --name-status -z`: path to status letter and, on a rename or copy, the old path.
fn name_status(text: &str) -> HashMap<&str, (char, Option<&str>)> {
    let mut by_path = HashMap::new();
    let mut fields = text.split('\0');
    while let Some(field) = fields.next() {
        let Some(letter) = field.chars().next() else { continue };
        let orig = if matches!(letter, 'R' | 'C') { fields.next() } else { None };
        if let Some(path) = fields.next().filter(|p| !p.is_empty()) {
            by_path.insert(path, (letter, orig.filter(|o| !o.is_empty())));
        }
    }
    by_path
}

/// What `git diff --no-index --numstat /dev/null <file>` would count.
fn untracked_counts(path: &Path, attr: Option<&str>) -> (f64, f64) {
    let count = || -> std::io::Result<(f64, f64)> {
        let info = std::fs::symlink_metadata(path)?;
        if info.is_symlink() {
            return Ok((1.0, 0.0));
        }
        if !info.is_file() {
            return Ok((0.0, 0.0));
        }
        if attr == Some("unset") || info.len() > BIG_FILE_BYTES {
            return Ok((-1.0, -1.0));
        }
        let mut file = std::fs::File::open(path)?;
        let mut chunk = vec![0u8; 64 * 1024];
        let (mut lines, mut seen, mut last) = (0u64, 0usize, b'\n');
        loop {
            let n = file.read(&mut chunk)?;
            if n == 0 {
                break;
            }
            let head = BINARY_SNIFF_BYTES.saturating_sub(seen).min(n);
            if attr != Some("set") && chunk[..head].contains(&0) {
                return Ok((-1.0, -1.0));
            }
            lines += chunk[..n].iter().filter(|b| **b == b'\n').count() as u64;
            last = chunk[n - 1];
            seen += n;
        }
        Ok(((if seen > 0 && last != b'\n' { lines + 1 } else { lines }) as f64, 0.0))
    };
    count().unwrap_or((0.0, 0.0))
}

/// The global flag and the trailing pathspec of a read limited to `paths`.
fn scoped<'a>(lead: &[&'a str], args: &[&'a str], paths: Option<&'a [String]>) -> Vec<&'a str> {
    let mut all: Vec<&str> = Vec::new();
    if paths.is_some() {
        all.push("--literal-pathspecs");
    }
    all.extend_from_slice(lead);
    all.extend_from_slice(args);
    if let Some(paths) = paths {
        all.push("--");
        all.extend(paths.iter().map(String::as_str));
    }
    all
}

/// `gitDiffStat`: the files of `range`, and the untracked ones it took in.
fn stat_of(cwd: &str, range: &str, include_untracked: bool, cap: usize, paths: Option<&[String]>) -> (Vec<(DiffStatEntry, Option<String>)>, Vec<String>) {
    if paths.is_some_and(<[String]>::is_empty) {
        return (Vec::new(), Vec::new());
    }
    let numstat = read_git(cwd, &scoped(&[], &["diff", "--numstat", "-z", range], paths)).1;
    let named_text = read_git(cwd, &scoped(&[], &["diff", "--name-status", "-z", range], paths)).1;
    let named = name_status(&named_text);
    let mut stat: Vec<(DiffStatEntry, Option<String>)> = topics_server_worktrees::git::parse_numstat_z(&numstat)
        .into_iter()
        .map(|(path, n)| {
            let found = named.get(path.as_str());
            let (additions, deletions) = if n.binary { (-1.0, -1.0) } else { (n.added as f64, n.removed as f64) };
            let status = found.map_or('M', |f| f.0).to_string();
            let orig = found.and_then(|f| f.1).map(str::to_string);
            (DiffStatEntry { path, status, additions, deletions }, orig)
        })
        .collect();
    let mut untracked: Vec<String> = Vec::new();
    if include_untracked {
        let others = read_git(cwd, &scoped(&[], &["ls-files", "--others", "--exclude-standard", "-z"], paths)).1;
        untracked = others.split('\0').filter(|f| !f.is_empty()).take(cap).map(str::to_string).collect();
        let mut attrs: HashMap<String, String> = HashMap::new();
        if !untracked.is_empty() {
            let args: Vec<&str> = ["check-attr", "-z", "diff", "--"].into_iter().chain(untracked.iter().map(String::as_str)).collect();
            let out = read_git(cwd, &args).1;
            let fields: Vec<&str> = out.split('\0').collect();
            attrs = fields.chunks_exact(3).map(|c| (c[0].to_string(), c[2].to_string())).collect();
        }
        for file in &untracked {
            let (additions, deletions) = untracked_counts(&Path::new(cwd).join(file), attrs.get(file).map(String::as_str));
            stat.push((DiffStatEntry { path: file.clone(), status: "A".into(), additions, deletions }, None));
        }
    }
    (stat, untracked)
}

fn entry_json((e, orig): &(DiffStatEntry, Option<String>)) -> Value {
    let mut out = Map::new();
    out.insert("path".into(), json!(e.path));
    out.insert("additions".into(), json!(e.additions as i64));
    out.insert("deletions".into(), json!(e.deletions as i64));
    out.insert("status".into(), json!(e.status));
    if let Some(orig) = orig {
        out.insert("origPath".into(), json!(orig));
    }
    Value::Object(out)
}

/// Where a changeset is read: the object the routes carry between their calls.
struct Target {
    cwd: String,
    range: String,
    live: bool,
    paths: Option<Vec<String>>,
}

impl Target {
    fn read(target: &Value) -> Option<Self> {
        Some(Self {
            cwd: target["cwd"].as_str()?.to_string(),
            range: target["range"].as_str()?.to_string(),
            live: target["live"].as_bool().unwrap_or(false),
            paths: target["paths"].as_array().map(|p| p.iter().filter_map(Value::as_str).map(str::to_string).collect()),
        })
    }
}

/// The git a chat's changes are read with.
pub(crate) struct Changes {
    app: Arc<App>,
}

impl Changes {
    pub(crate) fn new(app: Arc<App>) -> Self {
        Self { app }
    }

    /// `GET /api/topics/:id/changes`.
    pub(crate) fn summary(&self, cwd: Option<&str>, messages: &[Value], anchors: Option<&Value>) -> Value {
        let anchors = anchors_of(anchors);
        serde_json::to_value(compute_topic_changes(self, cwd, messages, anchors.as_ref())).unwrap_or(Value::Null)
    }

    /// The changeset both changes routes read; `None`: nothing to compare.
    pub(crate) fn target(&self, cwd: Option<&str>, messages: &[Value], anchors: Option<&Value>) -> Option<Value> {
        let anchors = anchors_of(anchors);
        let touched = aggregate_touched_files(messages, self);
        match resolve_topic_change_target(self, cwd, messages, anchors.as_ref(), &touched)? {
            TopicChangeTarget::Range { range, .. } => Some(json!({ "kind": "range", "cwd": range.cwd, "range": range.range, "live": range.live })),
            TopicChangeTarget::Head { cwd, paths, has_head } => Some(json!({ "kind": "head", "cwd": cwd, "range": "HEAD", "live": true, "paths": paths, "hasHead": has_head })),
        }
    }

    pub(crate) fn stat(&self, target: &Value) -> Vec<Value> {
        let Some(t) = Target::read(target) else { return Vec::new() };
        stat_of(&t.cwd, &t.range, t.live, UNTRACKED_FILE_CAP, t.paths.as_deref()).0.iter().map(entry_json).collect()
    }

    pub(crate) fn file_patch(&self, target: &Value, file: &str, full_context: bool, original: Option<&str>) -> Option<Value> {
        let t = Target::read(target)?;
        let options = PatchOptions { include_untracked: t.live, full_context, orig_path: original.map(str::to_string) };
        serde_json::to_value(diff_file::git_diff_file_patch(self, &t.cwd, &t.range, file, &options)?).ok()
    }

    /// `gitDiffBundle` and `revsOfTarget`.
    pub(crate) fn bundle(&self, target: &Value) -> (Value, Value) {
        let Some(t) = Target::read(target) else { return (json!({ "stat": [], "patch": "", "truncated": false }), Value::Null) };
        let (stat, untracked) = stat_of(&t.cwd, &t.range, t.live, UNTRACKED_FILE_CAP, t.paths.as_deref());
        let stat: Vec<Value> = stat.iter().map(entry_json).collect();
        let revs = if target["kind"] == "head" && target["hasHead"] != true { Value::Null } else { self.revs_of_range(&t.cwd, &t.range, t.live) };
        if t.paths.as_ref().is_some_and(Vec::is_empty) {
            return (json!({ "stat": stat, "patch": "", "truncated": false }), revs);
        }
        let [a, b] = UNQUOTED_PATHS;
        let mut full = read_git(&t.cwd, &scoped(&[a, b], &["diff", &t.range], t.paths.as_deref())).1;
        for file in &untracked {
            if full.encode_utf16().count() > DIFF_PATCH_CAP {
                break;
            }
            let patch = read_git(&t.cwd, &[a, b, "diff", "--no-index", "--", "/dev/null", file]).1;
            if !patch.is_empty() {
                if !full.is_empty() && !full.ends_with('\n') {
                    full.push('\n');
                }
                full.push_str(&patch);
            }
        }
        let mut units = 0;
        let cut = full.char_indices().find(|(_, c)| {
            units += c.len_utf16();
            units > DIFF_PATCH_CAP
        });
        let truncated = cut.is_some();
        if let Some((at, _)) = cut {
            full.truncate(at);
        }
        (json!({ "stat": stat, "patch": full, "truncated": truncated }), revs)
    }

    /// `serveDiffBlob`: status, headers and bytes.
    pub(crate) fn blob(&self, target: &Value, file: &str, blob: &str) -> (u16, Vec<(String, String)>, Vec<u8>) {
        let target: Option<DiffFileTarget> = serde_json::from_value(target.clone()).ok();
        let owned = |headers: Vec<(&'static str, String)>| headers.into_iter().map(|(k, v)| (k.to_string(), v)).collect();
        let json_type = vec![("Content-Type".to_string(), "application/json;charset=utf-8".to_string())];
        let unread = |why: String| (500, json_type.clone(), json!({ "error": why }).to_string().into_bytes());
        match diff_file::serve_diff_blob(self, target.as_ref(), file, blob) {
            BlobReply::Refused { status, body } => (status, json_type.clone(), body.to_string().into_bytes()),
            BlobReply::File { headers, path, .. } => std::fs::read(path).map_or_else(|e| unread(e.to_string()), |bytes| (200, owned(headers), bytes)),
            BlobReply::Blob { headers, cwd, spec, size } => diff_file::read_blob(&cwd, &spec, size).map_or_else(unread, |bytes| (200, owned(headers), bytes)),
        }
    }
}

fn anchors_of(anchors: Option<&Value>) -> Option<TopicRangeAnchors> {
    serde_json::from_value(anchors?.clone()).ok()
}

impl ToolDetailDeps for Changes {
    fn batch_edit_unified_diff(&self, edits: &[Value]) -> Result<String, String> {
        Ok(topics_server_worktrees::git::batch_edit_unified_diff(edits))
    }
    fn task_tool_call(&self, _name: &str, _args: Option<&Value>, _result: Option<&str>) -> Option<Value> {
        // Only the board's own tools have such a detail, and none writes a file.
        None
    }
}

impl ToolDetails for Changes {
    fn derive_tool_detail(&self, name: &str, args: Option<&Value>) -> Value {
        topics_server_shared::shared::tool_detail::derive_tool_detail(self, name, args, None, false).unwrap_or(Value::Null)
    }
}

impl ChangesGit for Changes {
    fn git(&self, cwd: &str, args: &[&str]) -> (i32, String) {
        read_git(cwd, args)
    }
    fn parse_porcelain_z(&self, text: &str) -> Vec<(String, String)> {
        topics_server_worktrees::git::parse_porcelain_z(text).into_iter().map(|e| (e.path, e.status)).collect()
    }
    fn parse_numstat_z(&self, text: &str) -> Vec<Numstat> {
        topics_server_worktrees::git::parse_numstat_z(text).into_iter().map(|(path, n)| Numstat { path, added: n.added as f64, removed: n.removed as f64, binary: n.binary }).collect()
    }
    fn diff_stat(&self, cwd: &str, range: &str, include_untracked: bool, untracked_cap: Option<usize>) -> Vec<DiffStatEntry> {
        stat_of(cwd, range, include_untracked, untracked_cap.unwrap_or(UNTRACKED_FILE_CAP), None).0.into_iter().map(|(e, _)| e).collect()
    }
    fn task_diff_range(&self, query: &TaskRangeQuery) -> Option<TaskDiffRange> {
        let anchors = TaskDiffAnchors {
            task_id: query.task_id.to_string(),
            worktree: query.worktree.map(|(cwd, branch)| WorktreeAnchor { cwd: cwd.to_string(), branch: branch.map(str::to_string) }),
            repo_path: query.repo_path.map(str::to_string),
            delivery: Some(Delivery { branch: query.delivery_branch.map(str::to_string), commit: query.delivery_commit.map(str::to_string) }),
            main_ref: None,
        };
        let found = diff_range::resolve_task_diff_range(self, &anchors)?;
        Some(TaskDiffRange { cwd: found.cwd, range: found.range, live: found.live, source: found.source })
    }
    fn revs_of_range(&self, cwd: &str, range: &str, live: bool) -> Value {
        serde_json::to_value(diff_range::revs_of_range(self, cwd, range, live)).unwrap_or_default()
    }
}

/// A method the diff readers never reach.
fn unreached(what: &str) {
    eprintln!("[changes] not wired: server-tasks::RunPorts::{what}");
}

impl Clock for Changes {
    fn uuid(&self) -> String {
        unreached("uuid");
        String::new()
    }
}

impl RunPorts for Changes {
    fn run_git(&self, cwd: &str, args: &[&str], stdin: Option<&str>) -> GitRun {
        if let Some(stdin) = stdin {
            let argv: Vec<&str> = ["git", "--no-optional-locks"].into_iter().chain(args.iter().copied()).collect();
            let options = exec::Run { cwd: Some(PathBuf::from(cwd)), stdin: Some(stdin.as_bytes().to_vec()), ..exec::Run::default() };
            return match exec::run(&argv, options, exec::QUERY) {
                Ok(out) => GitRun { code: out.code.unwrap_or(124), stdout: out.stdout },
                Err(_) => GitRun { code: 1, stdout: String::new() },
            };
        }
        let (code, stdout) = read_git(cwd, args);
        GitRun { code, stdout }
    }
    fn list_own_commits(&self, repo: &str, branch: &str, main_ref: &str) -> Option<Vec<String>> {
        own_commits(repo, branch, main_ref)
    }
    fn other_local_branches(&self, repo: &str, branch: &str, main_ref: &str) -> Option<Vec<String>> {
        other_branches(repo, branch, main_ref)
    }
    fn preview_mime(&self, path: &str) -> Option<String> {
        topics_server_review::api::preview::preview_type_of(path).map(|t| t.mime.to_string())
    }
    fn log(&self, message: &str) {
        eprintln!("{message}");
    }
    fn broadcast(&self, frame: Value) {
        self.app.ctx.events.publish(frame);
    }
    fn workspace_twin_context_id(&self, _context_id: &str) -> String {
        unreached("workspace_twin_context_id");
        String::new()
    }
    fn task_tab_context_id_of(&self, _context_id: &str) -> String {
        unreached("task_tab_context_id_of");
        String::new()
    }
    fn is_provider_error(&self, _text: &str) -> bool {
        unreached("is_provider_error");
        true
    }
    fn ask_image_path(&self, _image: &str) -> String {
        unreached("ask_image_path");
        String::new()
    }
    fn provider_snapshot(&self) -> Value {
        unreached("provider_snapshot");
        Value::Null
    }
    fn codex_models(&self) -> Vec<CodingModel> {
        unreached("codex_models");
        Vec::new()
    }
    fn is_provider_held(&self, _provider: &str) -> bool {
        unreached("is_provider_held");
        true
    }
    fn provider_hold_key(&self, _provider: &str) -> String {
        unreached("provider_hold_key");
        String::new()
    }
    fn claude_early_stop(&self) -> bool {
        unreached("claude_early_stop");
        true
    }
    fn claude_model_generations(&self, _models: &[String]) -> HashMap<String, bool> {
        unreached("claude_model_generations");
        HashMap::new()
    }
    fn claude_family(&self, _model: &str) -> Option<String> {
        unreached("claude_family");
        None
    }
    fn complete(&self, _request: &Completion) -> Result<String, String> {
        unreached("complete");
        Err("not wired".into())
    }
    fn local_files_verdict(&self, _text: &str, _description: Option<&str>, _judge: &Completion) -> Option<bool> {
        unreached("local_files_verdict");
        None
    }
    fn mark_system_chat(&self, _db: &Connection, _topic_id: &str, _kind: &str) {
        unreached("mark_system_chat");
    }
    fn attempt_finished(&self, _attempt: &Value) {
        unreached("attempt_finished");
    }
    fn board_task_for_session(&self, _db: &Connection, _session_key: &str) -> Option<BoardOwner> {
        unreached("board_task_for_session");
        None
    }
    fn has_pending_ask(&self, _session_key: &str) -> bool {
        unreached("has_pending_ask");
        false
    }
    fn cancel_ask(&self, _session_key: &str, _reason: &str) {
        unreached("cancel_ask");
    }
    fn ask_comment(&self, _comment: Value) -> Option<String> {
        unreached("ask_comment");
        None
    }
    fn ask_deliver(&self, _session_key: &str, _answers: Value) -> Result<bool, String> {
        unreached("ask_deliver");
        Err("not wired".into())
    }
    fn destroy_browser_context(&self, _context_id: &str) {
        unreached("destroy_browser_context");
    }
}

fn ref_name(name: &str) -> String {
    match name {
        n if n.starts_with("origin/") => format!("refs/remotes/{n}"),
        n if n.starts_with("refs/") => n.to_string(),
        n => format!("refs/heads/{n}"),
    }
}

/// `otherLocalBranches`: the local branches that are not the card's, main's or
/// an integration one.
fn other_branches(repo: &str, branch: &str, main_ref: &str) -> Option<Vec<String>> {
    let (code, out) = read_git(repo, &["for-each-ref", "--format=%(refname)", "refs/heads/"]);
    if code != 0 {
        return None;
    }
    let excluded: HashSet<String> = [ref_name(branch), ref_name(main_ref)].into();
    let integration = ref_name("topics/integrazione-");
    Some(out.lines().map(str::trim).filter(|r| !r.is_empty() && !excluded.contains(*r) && !r.starts_with(&integration)).map(str::to_string).collect())
}

/// `listOwnCommits`: newest first; `None` when git cannot say.
fn own_commits(repo: &str, branch: &str, main_ref: &str) -> Option<Vec<String>> {
    let others = other_branches(repo, branch, main_ref)?;
    let grep = format!("--grep={}", topics_server_worktrees::cleanup::RESIDUE_SUBJECT);
    let range = format!("{}..{}", ref_name(main_ref), ref_name(branch));
    let excluded: Vec<String> = others.iter().map(|r| format!("^{r}")).collect();
    let mut args = vec!["rev-list", "--fixed-strings", &grep, "--invert-grep", &range];
    args.extend(excluded.iter().map(String::as_str));
    let (code, out) = read_git(repo, &args);
    (code == 0).then(|| out.lines().map(str::trim).filter(|l| !l.is_empty()).map(str::to_string).collect())
}
