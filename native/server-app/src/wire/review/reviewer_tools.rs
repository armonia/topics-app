//! What both reviewers of a delivery run on: the machine (git, `bun test`, the
//! `claude` CLI) and the board's pure rules. The scheduled review
//! (`landing::flow::scheduled`) and the reconciler's (`reconciler_reviews`) share it.

use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::Duration;

use serde_json::Value;
use tokio::runtime::Handle;
use topics_server_fleet::api::processes::{run_bounded, SpawnOptions};
use topics_server_landing::auto_merge::person_place;
use topics_server_landing::ports::PersonPath;
use topics_server_metering::review::api::{is_server_setting, ReplayComment};
use topics_server_metering::review::ports::{GitResult, ProcessRequest, ProcessResult, ReviewPolicy, ReviewSystem};
use topics_server_shared::shared::{ask_class, workflow};
use topics_server_tasks::pure::{board_base, board_questions, comment_author};

use crate::wire::shared::SharedPorts;
use crate::App;

/// Stand-ins for the machine. Found in the registry only where a test staged them.
#[derive(Clone, Default)]
#[cfg_attr(not(test), allow(dead_code))]
pub(crate) struct StagedReview {
    pub claude: Option<String>,
    /// Added in front of the `PATH` of what is run.
    pub path: Option<String>,
    /// The machine has room whatever the load of the runner is.
    pub has_room: bool,
    /// Hears the send-backs instead of the landing desk.
    pub bounces: Option<Arc<dyn Fn(&str, &str) -> bool + Send + Sync>>,
}

pub(crate) fn staged(app: &App) -> StagedReview {
    app.services.find::<StagedReview>().map_or_else(StagedReview::default, |s| (*s).clone())
}

/// The code under test is unreviewed and the probes are a model's: no credential
/// goes into their environment.
fn is_secret(name: &str) -> bool {
    let name = name.to_ascii_uppercase();
    ["TOKEN", "SECRET", "PASSWORD", "CREDENTIAL", "APIKEY", "API_KEY"].iter().any(|word| name.contains(word)) || name.ends_with("_KEY")
}

pub(crate) struct Machine {
    runtime: Handle,
    /// `{worktree root}/_scratch`.
    scratch: PathBuf,
    claude: Option<String>,
    path: Option<String>,
}

impl Machine {
    #[cfg(test)]
    pub(super) fn staged(runtime: Handle, scratch: &Path, bin: &Path) -> Self {
        Self { runtime, scratch: scratch.to_path_buf(), claude: None, path: Some(bin.display().to_string()) }
    }

    pub(crate) fn of(app: &App, runtime: Handle) -> Self {
        let staged = staged(app);
        let given = app.services.find::<super::WorktreeRoot>().map(|root| root.0.clone());
        let root = given.unwrap_or_else(|| topics_server_native_agent::host::facts::worktree_root(&app.ctx.db).into());
        let found = || Some(topics_server_claude_code::provider::cli_launch::resolve_cli_path()).filter(|c| !c.is_empty());
        Self { runtime, scratch: root.join("_scratch"), claude: staged.claude.or_else(found), path: staged.path }
    }

    /// Blocks until the process and its whole group are done, or the deadline.
    fn bounded(&self, argv: Vec<String>, cwd: Option<&Path>, added: &[(String, String)], stdin: Option<String>, timeout_ms: u64) -> ProcessResult {
        let tests = argv.first().is_some_and(|program| program == "bun");
        let own = std::env::vars_os().filter_map(|(k, v)| Some((k.into_string().ok()?, v.into_string().ok()?)));
        let mut env: HashMap<String, String> = own.filter(|(k, _)| !(tests && (is_secret(k) || is_server_setting(k)))).collect();
        if let Some(first) = &self.path {
            let rest = env.get("PATH").cloned().unwrap_or_default();
            env.insert("PATH".into(), format!("{first}:{rest}"));
        }
        env.extend(added.iter().cloned());
        let options = SpawnOptions {
            cwd: cwd.map(PathBuf::from),
            env: Some(env),
            stdin_data: stdin.map(String::into_bytes),
            timeout: Duration::from_millis(timeout_ms),
            grace: None,
        };
        let run = run_bounded(&argv, options);
        let done = std::thread::scope(|scope| scope.spawn(|| self.runtime.block_on(run)).join());
        let Ok(done) = done else { return ProcessResult { spawn_failed: true, spawn_error: Some("the run stopped".into()), ..Default::default() } };
        ProcessResult {
            spawn_failed: done.spawn_failed,
            spawn_error: done.spawn_error,
            timed_out: done.timed_out,
            exit_code: done.exit_code,
            stdout: done.stdout,
            stderr: done.stderr,
        }
    }
}

impl ReviewSystem for Machine {
    fn run_git(&self, cwd: &Path, args: &[&str], timeout_ms: u64, env: &[(&str, &str)]) -> GitResult {
        let mut argv = vec!["git".to_string(), "-C".to_string(), cwd.to_string_lossy().into_owned()];
        argv.extend(args.iter().map(|a| a.to_string()));
        let mut added = vec![("GIT_TERMINAL_PROMPT".to_string(), "0".to_string())];
        added.extend(env.iter().map(|(k, v)| (k.to_string(), v.to_string())));
        let run = self.bounded(argv, None, &added, None, timeout_ms);
        if run.spawn_failed {
            // Not 1: a git that never started must not read as a "no".
            return GitResult { code: 127, stdout: String::new(), stderr: run.spawn_error.unwrap_or_default() };
        }
        let stderr = if run.stderr.is_empty() && run.timed_out { "timeout".to_string() } else { run.stderr };
        GitResult { code: run.exit_code.unwrap_or(124), stdout: run.stdout, stderr }
    }
    fn run(&self, request: ProcessRequest) -> ProcessResult {
        self.bounded(request.argv, Some(&request.cwd), &request.env, request.stdin, request.timeout_ms)
    }
    fn claude_bin(&self) -> Option<String> {
        self.claude.clone()
    }
    fn scratch_dir(&self, name: &str) -> Result<PathBuf, String> {
        let dir = self.scratch.join(name);
        std::fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
        Ok(dir)
    }
}

/// The pure rules the reviews ask, from the crates that own them.
pub(crate) struct Policy;

impl ReviewPolicy for Policy {
    /// A board rule that cannot be read makes every file a person's.
    fn person_place(&self, path: &str, extra: &[Value]) -> Option<String> {
        match extra.iter().map(|v| serde_json::from_value(v.clone())).collect::<Result<Vec<PersonPath>, _>>() {
            Ok(extra) => person_place(path, &extra),
            Err(_) => Some("a place the board's rules do not say".into()),
        }
    }
    fn same_commit(&self, a: Option<&str>, b: Option<&str>) -> bool {
        topics_server_landing::api::same_commit(a, b)
    }
    fn person_spoke_since_review(&self, review_at: Option<&str>, thread: &[ReplayComment]) -> bool {
        if let Some(since) = review_at.filter(|at| !at.is_empty()) {
            return thread.iter().any(|c| self.is_person_speech(c) && c.created_at.as_deref().is_some_and(|at| !at.is_empty() && at >= since));
        }
        let spoken = thread.iter().rev().filter(|c| self.is_thread_speech(c));
        let last = spoken.into_iter().find(|c| !matches!(self.comment_author_kind(c.author.as_deref().unwrap_or("")).as_str(), "system" | "dispatcher" | "verifier"));
        last.is_some_and(|c| self.is_person_speech(c))
    }
    fn asks_only_approval(&self, text: &str) -> bool {
        workflow::asks_only_approval(&SharedPorts, text)
    }
    fn effective_reviewer_covers(&self, covers: &[String]) -> Vec<String> {
        workflow::effective_reviewer_covers(covers)
    }
    fn person_ask_classes(&self) -> Vec<String> {
        ask_class::PERSON_ASK_CLASSES.map(String::from).to_vec()
    }
    fn is_thread_speech(&self, comment: &ReplayComment) -> bool {
        board_questions::is_thread_speech(comment.kind.as_deref())
    }
    fn is_person_speech(&self, comment: &ReplayComment) -> bool {
        board_questions::is_person_speech(comment.kind.as_deref(), comment.author.as_deref(), Some(comment.quiet))
    }
    fn comment_author_kind(&self, author: &str) -> String {
        comment_author::comment_author_label(Some(author)).kind.as_str().to_string()
    }
    fn real_data_rule(&self) -> String {
        board_base::REAL_DATA_RULE.to_string()
    }
    fn newest_claude_id(&self, family: &str) -> String {
        topics_server_native_agent::access::newest_claude_id(family)
    }
}

/// The comments of a card as the reviews read them.
pub(crate) fn thread_of(comments: &[Value]) -> Vec<ReplayComment> {
    let text = |c: &Value, key: &str| c[key].as_str().map(str::to_string);
    comments
        .iter()
        .map(|c| ReplayComment {
            author: text(c, "author"),
            content: text(c, "content").unwrap_or_default(),
            kind: text(c, "kind"),
            created_at: text(c, "createdAt"),
            quiet: c["quiet"] == Value::Bool(true),
        })
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_credential_does_not_reach_the_code_under_test() {
        for name in ["GITHUB_TOKEN", "ANTHROPIC_API_KEY", "openaiApiKey", "DB_PASSWORD", "AWS_SECRET_ACCESS_KEY", "SIGNING_KEY", "gh_credentials"] {
            assert!(is_secret(name), "{name}");
        }
        for name in ["PATH", "HOME", "KEYBOARD", "LANG"] {
            assert!(!is_secret(name), "{name}");
        }
    }
}
