//! The `claude-cloud` provider for CHATS: a topic that picks it talks to a cloud
//! session instead of a CLI on this machine. Cards run on [`super::node`].
//!
//! No "coding-tasks" among the capabilities: the cloud session has no Topics MCP
//! bridge, so it cannot update a card by itself.

use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use async_trait::async_trait;
use serde_json::{json, Value};

use super::api::{CloudApi, CloudSource, Credentials};
use super::commands::{Commands, Git};
use super::origin::{cloud_model_for, resolve_github_slug, ModelCatalog};
use super::session::{Aborter, CloudSessionRunner, CloudTurnOptions, Outcome};
use super::{js, lock, Clock};
use crate::provider::{Event, EventSink, Provider, SendOptions, SendReceipt};

const GIT_TIMEOUT: Duration = Duration::from_secs(30);

pub struct ClaudeCloudDeps {
    pub api: Arc<CloudApi>,
    /// The same logins `api` uses, for the diagnosis.
    pub creds: Arc<dyn Credentials>,
    pub git: Arc<dyn Git>,
    /// For `ssh -G` on an aliased origin.
    pub commands: Arc<dyn Commands>,
    pub models: Arc<dyn ModelCatalog>,
    /// The folder a chat works in (`getTopicWorkspaceForSession`).
    pub workspace_of: Arc<dyn Fn(&str) -> Option<PathBuf> + Send + Sync>,
    /// The configured model.
    pub model: Option<String>,
    pub now: Clock,
}

type Aborts = Arc<Mutex<HashMap<String, Aborter>>>;

pub struct ClaudeCloudProvider {
    deps: ClaudeCloudDeps,
    runner: Arc<CloudSessionRunner>,
    aborts: Aborts,
    ready: AtomicBool,
}

impl ClaudeCloudProvider {
    pub fn new(deps: ClaudeCloudDeps) -> Self {
        let runner = Arc::new(CloudSessionRunner::new(deps.api.clone(), deps.now.clone()));
        Self { deps, runner, aborts: Aborts::default(), ready: AtomicBool::new(false) }
    }

    /// A service call (titles, summaries) is not worth a VM: other providers handle it.
    pub async fn complete(&self) -> Result<String, String> {
        Err("claude-cloud non fa completamenti di servizio".into())
    }

    /// What git said, or `None` when it failed or said nothing at all.
    async fn git(&self, args: &[&str], cwd: &Path) -> Option<String> {
        let r = self.deps.git.run(args, Some(cwd), GIT_TIMEOUT).await;
        let said = js::trim(&r.stdout);
        (r.code == 0 && !said.is_empty()).then(|| said.to_owned())
    }

    async fn source(&self, session_key: &str) -> Option<CloudSource> {
        let cwd = (self.deps.workspace_of)(session_key)?;
        let origin = self.git(&["remote", "get-url", "origin"], &cwd).await?;
        let repo = resolve_github_slug(&origin, self.deps.commands.as_ref()).await?;
        // The topic's branch if it is on origin, otherwise the default one: the VM
        // clones from GitHub, so a local-only branch does not exist for it.
        if let Some(local) = self.git(&["rev-parse", "--abbrev-ref", "HEAD"], &cwd).await.filter(|b| b != "HEAD") {
            if self.git(&["ls-remote", "origin", &format!("refs/heads/{local}")], &cwd).await.is_some() {
                return Some(CloudSource { repo, revision: local });
            }
        }
        let head = self.git(&["symbolic-ref", "--short", "refs/remotes/origin/HEAD"], &cwd).await;
        let revision = head.map_or_else(|| "main".into(), |h| h.strip_prefix("origin/").unwrap_or(&h).to_owned());
        Some(CloudSource { repo, revision })
    }
}

/// `key.replace(/[^a-zA-Z0-9]+/g, "-").slice(0, 24)`.
fn branch_part(session_key: &str) -> String {
    let mut out = String::new();
    let mut in_gap = false;
    for c in session_key.chars() {
        let gap = !c.is_ascii_alphanumeric();
        if !gap || !in_gap {
            out.push(if gap { '-' } else { c });
        }
        in_gap = gap;
    }
    out.chars().take(24).collect()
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
        self.ready.load(Ordering::Relaxed)
    }

    fn start(&self) {
        self.ready.store(true, Ordering::Relaxed);
    }

    async fn stop(&self) {
        self.ready.store(false, Ordering::Relaxed);
        let all = std::mem::take(&mut *lock(&self.aborts));
        all.values().for_each(Aborter::abort);
    }

    async fn send_chat(&self, session_key: &str, message: &str, sink: Arc<dyn EventSink>, options: SendOptions) -> Result<SendReceipt, String> {
        let Some(source) = self.source(session_key).await else {
            sink.emit(Event::Error { error: "claude-cloud: il topic deve stare in un repo con origin su GitHub (la sessione clona da lì)".into() });
            return Ok(SendReceipt::default());
        };
        let abort = Aborter::default();
        if let Some(previous) = lock(&self.aborts).insert(session_key.to_owned(), abort.clone()) {
            previous.abort();
        }
        let turn = CloudTurnOptions {
            source,
            delivery_branch: format!("claude/chat-{}", branch_part(session_key)),
            model: cloud_model_for(options.model.as_deref().or(self.deps.model.as_deref()), self.deps.models.as_ref()),
            effort: None,
            title: Some(js::head(message, 60)),
            on_permission: None,
            poll: None,
            stall_ms: None,
            abort: abort.clone(),
        };
        let (runner, aborts) = (self.runner.clone(), self.aborts.clone());
        let (key, message) = (session_key.to_owned(), message.to_owned());
        tokio::spawn(async move {
            match runner.send_turn(&key, &message, sink.as_ref(), &turn).await.map(|r| r.outcome) {
                Ok(Outcome::Stalled) => sink.emit(Event::Error { error: "claude-cloud: la sessione non manda più eventi da 15 minuti".into() }),
                Ok(Outcome::Aborted) => sink.emit(Event::Aborted { message: None }),
                Ok(Outcome::Done | Outcome::Error) => {}
                Err(e) => sink.emit(Event::Error { error: format!("claude-cloud: {e}") }),
            }
            let mut aborts = lock(&aborts);
            if aborts.get(&key).is_some_and(|a| a.same(&abort)) {
                aborts.remove(&key);
            }
        });
        Ok(SendReceipt { run_id: Some(uuid::Uuid::new_v4().to_string()), not_sent: None })
    }

    async fn abort(&self, session_key: &str, _reason: &str) {
        if let Some(abort) = lock(&self.aborts).get(session_key) {
            abort.abort();
        }
    }

    async fn diagnose(&self) -> Value {
        match self.deps.creds.credentials(None).await {
            Ok(_) => json!({ "name": self.name(), "status": "ready", "requirements": [] }),
            Err(why) => json!({ "name": self.name(), "status": "error", "requirements": [], "lastError": why }),
        }
    }
}
