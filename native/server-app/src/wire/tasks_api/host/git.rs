//! Git of the diff panel: `lib/run-git.ts`, `services/own-commits.ts`,
//! `lib/git-diff-stat.ts`, and the range and file readers of `server-tasks`.

use std::collections::{HashMap, HashSet};
use std::io::Read;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::Duration;

use serde_json::{json, Map, Value};
use topics_server_core::rusqlite::Connection;
use topics_server_files::exec;
use topics_server_tasks::ports::{BoardOwner, Clock, Completion, GitRun, RunPorts};
use topics_server_tasks::side::runs::auto_plan::CodingModel;
use topics_server_tasks::side::runs::diff_file::{self, BlobReply, DiffFileTarget, PatchOptions, UNQUOTED_PATHS};
use topics_server_tasks::side::runs::diff_range;
use topics_server_tasks_api::{Answer, PortError};

use super::block;
use crate::App;

pub(super) struct Git {
    pub code: i32,
    pub stdout: String,
    pub stderr: String,
}

/// `runGit`: `git` in `cwd`, never an error; 124 is the deadline.
pub(super) fn run(cwd: &str, args: &[&str], stdin: Option<&str>, timeout: Duration) -> Git {
    let failed = |code, stderr: String| Git { code, stdout: String::new(), stderr };
    if !Path::new(cwd).is_dir() {
        return failed(128, format!("fatal: cannot change to '{cwd}': No such file or directory\n"));
    }
    let argv: Vec<&str> = std::iter::once("git").chain(args.iter().copied()).collect();
    // Network git waits its turn in the single GitHub queue.
    let owned: Vec<String> = argv.iter().map(|a| a.to_string()).collect();
    if topics_server_review::api::ci::is_github_call(&owned) {
        use topics_server_review::api::ci::{github_gate, github_lane};
        match block(github_gate().acquire(github_lane(&owned))) {
            Ok(Ok(())) => {}
            Ok(Err(error)) => return failed(1, error),
            Err(error) => return failed(1, error.message),
        }
    }
    let options = exec::Run {
        cwd: Some(PathBuf::from(cwd)),
        env: vec![("GIT_TERMINAL_PROMPT".into(), "0".into())],
        stdin: stdin.map(|s| s.as_bytes().to_vec()),
    };
    match exec::run(&argv, options, timeout) {
        Ok(out) => Git {
            code: out.code.unwrap_or(124),
            stderr: if out.stderr.is_empty() && out.timed_out { "timeout".into() } else { out.stderr },
            stdout: out.stdout,
        },
        Err(error) => failed(1, error.to_string()),
    }
}

/// A question to git, with the query deadline.
pub(super) fn ask(cwd: &str, args: &[&str]) -> Git {
    run(cwd, args, None, exec::QUERY)
}

/// `runGitCap`.
pub(super) fn run_git_port(cwd: &str, args: &Value, timeout_ms: &Value, stdin: &Value) -> Value {
    let args: Vec<&str> = args.as_array().into_iter().flatten().filter_map(Value::as_str).collect();
    let timeout = timeout_ms.as_u64().map_or(exec::WRITE, Duration::from_millis);
    let out = run(cwd, &args, stdin.as_str(), timeout);
    json!({ "code": out.code, "stdout": out.stdout, "stderr": out.stderr })
}

fn lines(text: &str) -> impl Iterator<Item = &str> {
    text.split('\n').map(str::trim).filter(|l| !l.is_empty())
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
    let opts = topics_server_worktrees::api::OwnCommitsOptions { main_ref, others: None, own_refs: &[], own_ref_prefixes: &[] };
    topics_server_worktrees::api::other_local_branches(std::path::Path::new(repo), branch, &opts)
}

/// `listOwnCommits`: newest first; `None` when git cannot say.
pub(super) fn list_own_commits(repo: &str, branch: &str, main_ref: &str) -> Option<Vec<String>> {
    let others = other_branches(repo, branch, main_ref)?;
    let grep = format!("--grep={}", topics_server_worktrees::cleanup::RESIDUE_SUBJECT);
    let range = format!("{}..{}", ref_name(main_ref), ref_name(branch));
    let mut args = vec!["rev-list", "--fixed-strings", &grep, "--invert-grep", &range];
    let excluded: String = others.iter().map(|r| format!("^{r}\n")).collect();
    if !others.is_empty() {
        args.push("--stdin");
    }
    let res = run(repo, &args, (!others.is_empty()).then_some(&excluded), exec::QUERY);
    (res.code == 0).then(|| lines(&res.stdout).map(String::from).collect())
}

/// `mergeNameStatus`: `[{path, added}]` in the order first seen.
pub(super) fn merge_name_status(outputs: &Value) -> Value {
    let mut order: Vec<(&str, bool)> = Vec::new();
    let mut at: HashMap<&str, usize> = HashMap::new();
    for out in outputs.as_array().into_iter().flatten().filter_map(Value::as_str) {
        for line in out.split('\n') {
            let Some((status, path)) = line.split_once('\t') else { continue };
            let (status, path) = (status.trim(), path.trim());
            if status.is_empty() || path.is_empty() {
                continue;
            }
            let i = *at.entry(path).or_insert_with(|| {
                order.push((path, false));
                order.len() - 1
            });
            order[i].1 |= status == "A";
        }
    }
    json!(order.into_iter().map(|(path, added)| json!({ "path": path, "added": added })).collect::<Vec<_>>())
}

// ── The changeset (`gitDiffStat`, `gitDiffBundle`) ──

const UNTRACKED_FILE_CAP: usize = 500;
const DIFF_PATCH_CAP: usize = 200_000;
const BIG_FILE_BYTES: u64 = 512 * 1024 * 1024;
const BINARY_SNIFF_BYTES: usize = 8000;

/// `runGitRead`: stdout of a read-only git, empty when it could not run.
fn read_git(cwd: &str, args: &[&str]) -> String {
    let argv: Vec<&str> = ["git", "--no-optional-locks"].into_iter().chain(args.iter().copied()).collect();
    let options = exec::Run { cwd: Some(PathBuf::from(cwd)), ..exec::Run::default() };
    exec::run(&argv, options, exec::QUERY).map(|o| o.stdout).unwrap_or_default()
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
fn untracked_counts(path: &Path, attr: Option<&str>) -> (i64, i64) {
    let count = || -> std::io::Result<(i64, i64)> {
        let info = std::fs::symlink_metadata(path)?;
        if info.is_symlink() {
            return Ok((1, 0));
        }
        if !info.is_file() {
            return Ok((0, 0));
        }
        if attr == Some("unset") || info.len() > BIG_FILE_BYTES {
            return Ok((-1, -1));
        }
        let mut file = std::fs::File::open(path)?;
        let mut chunk = vec![0u8; 64 * 1024];
        let (mut lines, mut seen, mut last) = (0i64, 0usize, b'\n');
        loop {
            let n = file.read(&mut chunk)?;
            if n == 0 {
                break;
            }
            let head = BINARY_SNIFF_BYTES.saturating_sub(seen).min(n);
            if attr != Some("set") && chunk[..head].contains(&0) {
                return Ok((-1, -1));
            }
            lines += chunk[..n].iter().filter(|b| **b == b'\n').count() as i64;
            last = chunk[n - 1];
            seen += n;
        }
        Ok((if seen > 0 && last != b'\n' { lines + 1 } else { lines }, 0))
    };
    count().unwrap_or((0, 0))
}

fn utf16_len(text: &str) -> usize {
    text.encode_utf16().count()
}

pub(super) fn diff_bundle(cwd: &str, range: &str, include_untracked: bool) -> Value {
    let numstat = topics_server_worktrees::git::parse_numstat_z(&read_git(cwd, &["diff", "--numstat", "-z", range]));
    let named_text = read_git(cwd, &["diff", "--name-status", "-z", range]);
    let named = name_status(&named_text);
    let entry = |path: &str, additions: i64, deletions: i64, status: String, orig: Option<&str>| {
        let mut e = Map::new();
        e.insert("path".into(), json!(path));
        e.insert("additions".into(), json!(additions));
        e.insert("deletions".into(), json!(deletions));
        e.insert("status".into(), json!(status));
        if let Some(orig) = orig {
            e.insert("origPath".into(), json!(orig));
        }
        Value::Object(e)
    };
    let mut stat: Vec<Value> = numstat
        .iter()
        .map(|(path, n)| {
            let found = named.get(path.as_str());
            let (additions, deletions) = if n.binary { (-1, -1) } else { (n.added as i64, n.removed as i64) };
            entry(path, additions, deletions, found.map_or('M', |f| f.0).to_string(), found.and_then(|f| f.1))
        })
        .collect();

    let mut untracked: Vec<String> = Vec::new();
    if include_untracked {
        let others = read_git(cwd, &["ls-files", "--others", "--exclude-standard", "-z"]);
        untracked = others.split('\0').filter(|f| !f.is_empty()).take(UNTRACKED_FILE_CAP).map(String::from).collect();
        let mut attrs: HashMap<String, String> = HashMap::new();
        if !untracked.is_empty() {
            let args: Vec<&str> = ["check-attr", "-z", "diff", "--"].into_iter().chain(untracked.iter().map(String::as_str)).collect();
            let out = read_git(cwd, &args);
            let fields: Vec<&str> = out.split('\0').collect();
            attrs = fields.chunks_exact(3).map(|c| (c[0].to_string(), c[2].to_string())).collect();
        }
        for file in &untracked {
            let (additions, deletions) = untracked_counts(&Path::new(cwd).join(file), attrs.get(file).map(String::as_str));
            stat.push(entry(file, additions, deletions, "A".into(), None));
        }
    }

    let [a, b] = UNQUOTED_PATHS;
    let mut full = read_git(cwd, &[a, b, "diff", range]);
    for file in &untracked {
        if utf16_len(&full) > DIFF_PATCH_CAP {
            break;
        }
        let patch = read_git(cwd, &[a, b, "diff", "--no-index", "--", "/dev/null", file]);
        if !patch.is_empty() {
            if !full.is_empty() && !full.ends_with('\n') {
                full.push('\n');
            }
            full.push_str(&patch);
        }
    }
    let truncated = utf16_len(&full) > DIFF_PATCH_CAP;
    if truncated {
        let mut units = 0;
        let cut = full.char_indices().find(|(_, c)| {
            units += c.len_utf16();
            units > DIFF_PATCH_CAP
        });
        full.truncate(cut.map_or(full.len(), |(i, _)| i));
    }
    json!({ "stat": stat, "patch": full, "truncated": truncated })
}

// ── Ranges, patches and blobs (`server-tasks::side::runs`) ──

/// The neighbours of the diff readers and of the browser-tab teardown.
pub(super) struct Run {
    app: Arc<App>,
}

impl Run {
    pub(super) fn new(app: Arc<App>) -> Self {
        Self { app }
    }
}

/// A method none of the functions called with this value reaches.
fn unreached(what: &str) {
    eprintln!("[tasks] not wired: server-tasks::RunPorts::{what}");
}

impl Clock for Run {
    fn uuid(&self) -> String {
        unreached("uuid");
        String::new()
    }
}

impl RunPorts for Run {
    fn run_git(&self, cwd: &str, args: &[&str], stdin: Option<&str>) -> GitRun {
        let out = run(cwd, args, stdin, exec::QUERY);
        GitRun { code: out.code, stdout: out.stdout }
    }
    fn list_own_commits(&self, repo: &str, branch: &str, main_ref: &str) -> Option<Vec<String>> {
        list_own_commits(repo, branch, main_ref)
    }
    fn other_local_branches(&self, repo: &str, branch: &str, main_ref: &str) -> Option<Vec<String>> {
        other_branches(repo, branch, main_ref)
    }
    fn preview_mime(&self, path: &str) -> Option<String> {
        topics_server_review::api::preview::preview_type_of(path).map(|t| t.mime.to_string())
    }
    fn workspace_twin_context_id(&self, context_id: &str) -> String {
        topics_server_prompt::api::workspace_twin_context_id(context_id)
    }
    fn broadcast(&self, frame: Value) {
        self.app.ctx.events.publish(frame);
    }
    fn destroy_browser_context(&self, context_id: &str) {
        use topics_server_browser::BrowserEngine;
        crate::wire::browser::pages::release(&self.app, context_id);
        let engine = self.app.services.find::<topics_server_browser::ChromiumEngine>();
        let (Some(engine), Ok(runtime)) = (engine, tokio::runtime::Handle::try_current()) else {
            eprintln!("[tasks] not wired: server-browser::destroy_context ({context_id})");
            return;
        };
        let id = context_id.to_string();
        runtime.spawn(async move {
            if engine.destroy_context(&id).await.is_err() {
                eprintln!("[task-tabs] context {id} was not destroyed");
            }
        });
    }
    fn log(&self, message: &str) {
        eprintln!("{message}");
    }

    fn task_tab_context_id_of(&self, context_id: &str) -> String {
        unreached("task_tab_context_id_of");
        context_id.to_string()
    }
    fn is_provider_error(&self, _text: &str) -> bool {
        unreached("is_provider_error");
        true
    }
    fn ask_image_path(&self, image: &str) -> String {
        unreached("ask_image_path");
        image.to_string()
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
    fn provider_hold_key(&self, provider: &str) -> String {
        unreached("provider_hold_key");
        provider.to_string()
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
    fn holds_answer(&self, _session_key: &str) -> bool {
        false
    }
    fn take_reply(&self, _comment_id: &str) -> topics_server_tasks::ports::ReplyTaken {
        topics_server_tasks::ports::ReplyTaken::Before
    }
    fn ask_deliver(&self, _session_key: &str, _answers: Value) -> Result<bool, String> {
        unreached("ask_deliver");
        Err("not wired".into())
    }
}

pub(super) fn resolve_range(env: &super::Env, input: &Value) -> Answer {
    let anchors: diff_range::TaskDiffAnchors = serde_json::from_value(input.clone()).map_err(|e| PortError::new(e.to_string()))?;
    serde_json::to_value(diff_range::resolve_task_diff_range(&Run::new(env.app.clone()), &anchors)).map_err(|e| PortError::new(e.to_string()))
}

pub(super) fn revs(env: &super::Env, cwd: &str, range: &str, live: bool) -> Value {
    // Two plain strings: the conversion cannot fail.
    serde_json::to_value(diff_range::revs_of_range(&Run::new(env.app.clone()), cwd, range, live)).unwrap_or_default()
}

pub(super) fn file_patch(env: &super::Env, cwd: &str, range: &str, file: &str, options: &Value) -> Value {
    let options = PatchOptions {
        include_untracked: options["includeUntracked"].as_bool().unwrap_or(false),
        full_context: options["fullContext"].as_bool().unwrap_or(false),
        orig_path: options["origPath"].as_str().map(String::from),
    };
    serde_json::to_value(diff_file::git_diff_file_patch(&Run::new(env.app.clone()), cwd, range, file, &options)).unwrap_or_default()
}

fn base64(bytes: &[u8]) -> String {
    const ALPHABET: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    let mut out = String::with_capacity(bytes.len().div_ceil(3) * 4);
    for chunk in bytes.chunks(3) {
        let held = chunk.iter().enumerate().fold(0u32, |held, (i, b)| held | (u32::from(*b) << (16 - 8 * i)));
        for i in 0..4 {
            out.push(if i <= chunk.len() { ALPHABET[(held >> (18 - 6 * i)) as usize & 63] as char } else { '=' });
        }
    }
    out
}

/// `serveDiffBlob` as `{status, headers, bodyBase64}`.
pub(super) fn serve_blob(env: &super::Env, range: &Value, file: &str, blob: &str) -> Answer {
    let target: Option<DiffFileTarget> = serde_json::from_value(range.clone()).map_err(|e| PortError::new(e.to_string()))?;
    let answer = |status: u16, headers: Vec<(&str, String)>, body: &[u8]| {
        let headers: Map<String, Value> = headers.into_iter().map(|(k, v)| (k.to_string(), json!(v))).collect();
        Ok(json!({ "status": status, "headers": headers, "bodyBase64": base64(body) }))
    };
    match diff_file::serve_diff_blob(&Run::new(env.app.clone()), target.as_ref(), file, blob) {
        BlobReply::Refused { status, body } => answer(status, vec![("Content-Type", "application/json;charset=utf-8".into())], body.to_string().as_bytes()),
        BlobReply::File { headers, path, .. } => {
            let bytes = std::fs::read(path).map_err(|e| PortError::new(e.to_string()))?;
            answer(200, headers, &bytes)
        }
        BlobReply::Blob { headers, cwd, spec, size } => answer(200, headers, &diff_file::read_blob(&cwd, &spec, size).map_err(PortError::new)?),
    }
}

/// Each name once, in the order first seen.
pub(super) fn unique<'a>(names: impl Iterator<Item = &'a str>) -> Vec<&'a str> {
    let mut seen = HashSet::new();
    names.filter(|n| seen.insert(*n)).collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    fn git(dir: &str, args: &[&str]) {
        let identity = ["-c", "user.name=t", "-c", "user.email=t@example.invalid", "-c", "commit.gpgsign=false"];
        let args: Vec<&str> = identity.iter().chain(args).copied().collect();
        let out = ask(dir, &args);
        assert_eq!(out.code, 0, "{args:?}: {}", out.stderr);
    }

    #[test]
    fn a_card_branch_shows_its_own_commits_and_its_untracked_files() {
        let dir = std::env::temp_dir().join(format!("topics-wire-git-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).expect("temp repo");
        let repo = dir.to_string_lossy().into_owned();
        git(&repo, &["init", "-q", "-b", "main"]);
        std::fs::write(dir.join("a.txt"), "one\n").expect("write");
        git(&repo, &["add", "-A"]);
        git(&repo, &["commit", "-qm", "base"]);
        git(&repo, &["checkout", "-qb", "topics/card"]);
        std::fs::write(dir.join("a.txt"), "one\ntwo\n").expect("write");
        git(&repo, &["commit", "-qam", "own"]);
        std::fs::write(dir.join("new.txt"), "x\ny").expect("write");

        assert_eq!(list_own_commits(&repo, "topics/card", "main").map(|c| c.len()), Some(1));
        let bundle = diff_bundle(&repo, "main", true);
        assert_eq!(bundle["stat"][0], json!({ "path": "a.txt", "additions": 1, "deletions": 0, "status": "M" }));
        assert_eq!(bundle["stat"][1], json!({ "path": "new.txt", "additions": 2, "deletions": 0, "status": "A" }));
        assert!(bundle["patch"].as_str().is_some_and(|p| p.contains("+two") && p.contains("b/new.txt")));
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn name_status_outputs_merge_in_first_seen_order() {
        let merged = merge_name_status(&json!(["M\tb.rs\n\nA\ta.rs\n", "A\tb.rs\n"]));
        assert_eq!(merged, json!([{ "path": "b.rs", "added": true }, { "path": "a.rs", "added": true }]));
    }

    #[test]
    fn base64_pads_like_the_standard() {
        assert_eq!([base64(b""), base64(b"f"), base64(b"fo"), base64(b"foo")], ["", "Zg==", "Zm8=", "Zm9v"]);
    }
}
