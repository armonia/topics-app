//! The `claude-cloud` provider for chats (`claude-cloud/provider.ts`): a topic
//! that picks it talks to a Claude Code cloud session instead of a local CLI.
//! No "coding-tasks": the session has no Topics MCP bridge. Cards run on the
//! cloud NODE of the remote lane, which is not here.

pub mod api;
pub mod creds;
pub mod events;
pub mod origin;
pub mod session;

use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use async_trait::async_trait;
use serde_json::{json, Value};
use tokio::sync::watch;

use crate::host::{Command, Deps};
use crate::provider::{Event, EventSink, Provider, SendOptions, SendReceipt};
use crate::util::{lock, topic_workspace, uuid};
use api::{CloudApi, NewSession};
use creds::{Credentials, Endpoints};
use session::{Outcome, Runner, Timings};

type Aborts = Arc<Mutex<HashMap<String, (u64, watch::Sender<bool>)>>>;

pub struct ClaudeCloudProvider {
    deps: Deps,
    model: Option<String>,
    credentials: Arc<Credentials>,
    runner: Arc<Runner>,
    aborts: Aborts,
    turns: AtomicU64,
    ready: AtomicBool,
}

impl ClaudeCloudProvider {
    pub fn new(account: Option<String>, model: Option<String>, endpoints: Arc<Endpoints>, deps: Deps, timings: Timings) -> Self {
        let credentials = Arc::new(Credentials::new(account, endpoints, deps.env.clone(), deps.host.clone()));
        Self {
            model,
            runner: Arc::new(Runner::new(CloudApi::new(credentials.clone()), timings)),
            credentials,
            deps,
            aborts: Aborts::default(),
            turns: AtomicU64::new(0),
            ready: AtomicBool::new(false),
        }
    }

    async fn git(&self, args: &[&str], cwd: &str) -> Option<String> {
        let argv = std::iter::once("git").chain(args.iter().copied()).map(str::to_string).collect();
        let command = Command {
            argv,
            cwd: Some(PathBuf::from(cwd)),
            env: vec![("GIT_TERMINAL_PROMPT".into(), "0".into())],
            timeout: Duration::from_secs(30),
        };
        let out = self.deps.host.run(command).await;
        (out.code == Some(0)).then(|| out.stdout.trim().to_string())
    }

    /// `(owner/repo, revision)`. The VM clones from GitHub, not from this disk:
    /// the topic's branch if it is on origin, else the default one.
    async fn source(&self, session_key: &str) -> Option<(String, String)> {
        let home = self.deps.env_set("HOME").map(str::to_string);
        let cwd = topic_workspace(&self.deps.db, home, session_key).await?;
        let remote = self.git(&["remote", "get-url", "origin"], &cwd).await.filter(|o| !o.is_empty())?;
        let slug = origin::github_slug(self.deps.host.as_ref(), &remote).await?;
        let local = self.git(&["rev-parse", "--abbrev-ref", "HEAD"], &cwd).await.filter(|l| !l.is_empty() && l != "HEAD");
        if let Some(local) = local {
            if self.git(&["ls-remote", "origin", &format!("refs/heads/{local}")], &cwd).await.is_some_and(|p| !p.is_empty()) {
                return Some((slug, local));
            }
        }
        let head = self.git(&["symbolic-ref", "--short", "refs/remotes/origin/HEAD"], &cwd).await;
        Some((slug, head.map_or_else(|| "main".into(), |h| h.strip_prefix("origin/").unwrap_or(&h).to_string())))
    }

    /// `claude-code:sonnet`, `sonnet` or a full id; a non-Claude model gets the newest Opus.
    fn model_for(&self, selection: Option<&str>) -> String {
        let raw = selection.unwrap_or("").rsplit(':').next().unwrap_or("").trim().to_lowercase();
        match raw.as_str() {
            "opus" | "sonnet" | "haiku" => self.deps.host.newest_claude_id(&raw),
            _ if raw.starts_with("claude-") => raw,
            _ => self.deps.host.newest_claude_id("opus"),
        }
    }
}

/// `claude/chat-<key>`, the key reduced to 24 safe characters.
fn delivery_branch(session_key: &str) -> String {
    let mut safe = String::new();
    let mut gap = false;
    for c in session_key.chars() {
        if c.is_ascii_alphanumeric() {
            safe.push(c);
            gap = false;
        } else if !gap {
            safe.push('-');
            gap = true;
        }
    }
    safe.truncate(24);
    format!("claude/chat-{safe}")
}

#[async_trait]
impl Provider for ClaudeCloudProvider {
    fn name(&self) -> &str {
        "claude-cloud"
    }

    fn capabilities(&self) -> &[&'static str] {
        &["streaming", "tools", "sessions", "abort"]
    }

    fn connected(&self) -> bool {
        self.ready.load(Ordering::SeqCst)
    }

    fn start(&self) {
        self.ready.store(true, Ordering::SeqCst);
    }

    async fn stop(&self) {
        self.ready.store(false, Ordering::SeqCst);
        for (_, (_, abort)) in lock(&self.aborts).drain() {
            let _ = abort.send(true);
        }
    }

    /// Returns once the turn is launched; it streams from its own task.
    async fn send_chat(&self, session_key: &str, message: &str, sink: Arc<dyn EventSink>, options: SendOptions) -> Result<SendReceipt, String> {
        let Some((repo, revision)) = self.source(session_key).await else {
            sink.emit(Event::Error { error: "claude-cloud: il topic deve stare in un repo con origin su GitHub (la sessione clona da lì)".into() });
            return Ok(SendReceipt::default());
        };
        let id = self.turns.fetch_add(1, Ordering::SeqCst);
        let (abort, mut aborted) = watch::channel(false);
        if let Some((_, previous)) = lock(&self.aborts).insert(session_key.into(), (id, abort)) {
            let _ = previous.send(true);
        }
        let new = NewSession {
            title: message.chars().take(60).collect(),
            prompt: message.into(),
            repo,
            revision,
            delivery_branch: delivery_branch(session_key),
            model: self.model_for(options.model.as_deref().or(self.model.as_deref())),
            environment_id: String::new(),
        };
        let (runner, aborts, key, message) = (self.runner.clone(), self.aborts.clone(), session_key.to_string(), message.to_string());
        tokio::spawn(async move {
            match runner.turn(&key, &message, &sink, new, &mut aborted).await {
                Ok(Outcome::Stalled) => sink.emit(Event::Error { error: "claude-cloud: la sessione non manda più eventi da 15 minuti".into() }),
                Ok(Outcome::Aborted) => sink.emit(Event::Aborted { message: None }),
                Ok(_) => {}
                Err(error) => sink.emit(Event::Error { error: format!("claude-cloud: {}", error.message) }),
            }
            let mut aborts = lock(&aborts);
            if aborts.get(&key).is_some_and(|(current, _)| *current == id) {
                aborts.remove(&key);
            }
        });
        Ok(SendReceipt { run_id: Some(uuid()), not_sent: None })
    }

    /// Stops the polling only, as Bun does: the session goes on in the cloud.
    async fn abort(&self, session_key: &str, _reason: &str) {
        if let Some((_, abort)) = lock(&self.aborts).get(session_key) {
            let _ = abort.send(true);
        }
    }

    /// A title or a summary is not worth a VM.
    async fn complete(&self, _messages: Vec<(String, String)>, _model: Option<String>) -> Result<String, String> {
        Err("claude-cloud non fa completamenti di servizio".into())
    }

    async fn diagnose(&self) -> Value {
        match self.credentials.get(None).await {
            Ok(_) => json!({"name": "claude-cloud", "status": "ready", "requirements": []}),
            Err(error) => json!({"name": "claude-cloud", "status": "error", "requirements": [], "lastError": error}),
        }
    }
}
