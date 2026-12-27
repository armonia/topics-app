//! Ports of the `preview` group: what the previews need from files other cards
//! own. An implementation writes the futures as plain `async fn`.
//!
//! A [`HostError`] is what a dependency throws in Bun. Each caller treats it as
//! the TypeScript did (swallowed, logged, or the end of the run).

use std::collections::BTreeMap;
use std::future::Future;
use std::sync::Arc;
use std::time::Duration;

use topics_server_core::js;

use crate::preview::abort::AbortSignal;
use crate::preview::types::{PreviewCommand, PreviewPage, PreviewWorktree, RegisteredPreview, ReviewNote, StepOutcome, VisualProofRequest};

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct HostError(pub String);

impl std::fmt::Display for HostError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(&self.0)
    }
}

impl std::error::Error for HostError {}

impl From<String> for HostError {
    fn from(message: String) -> Self {
        Self(message)
    }
}

pub type HostResult<T> = Result<T, HostError>;

/// A spawned preview server (`PreviewProcess`).
pub trait PreviewProcess: Send + Sync {
    fn pid(&self) -> Option<u32>;
    fn alive(&self) -> bool;
    fn kill(&self) -> HostResult<()>;
    /// The last lines the child wrote, to say why it died.
    fn tail(&self) -> String;
}

/// The dependencies `server/boot/preview-delivery.ts` hands to the preview manager.
pub trait PreviewHost: Send + Sync + 'static {
    // Worktrees and commands.
    fn worktree_of(&self, task_id: &str) -> impl Future<Output = HostResult<Option<PreviewWorktree>>> + Send;
    /// `None` also for a chat that works in the live checkout.
    fn worktree_of_topic(&self, topic_id: &str) -> impl Future<Output = HostResult<Option<PreviewWorktree>>> + Send;
    fn touches_interface(&self, wt: &PreviewWorktree) -> impl Future<Output = HostResult<bool>> + Send;
    /// Usually [`crate::preview::api::resolve_preview_command`]. `source_id`: a task, or `chat:<topic>`.
    fn resolve_command(&self, source_id: &str, wt: &PreviewWorktree) -> HostResult<Option<PreviewCommand>>;
    /// A sentence when a new chat preview must not start (the memory floor of the cards).
    fn admit_chat_preview(&self) -> impl Future<Output = HostResult<Option<String>>> + Send;

    // Processes.
    /// `env` is added to the environment of the server.
    fn spawn(&self, argv: &[String], cwd: &str, env: &BTreeMap<String, String>) -> HostResult<Arc<dyn PreviewProcess>>;
    /// Kills the whole tree of the step at `timeout_ms` or when `signal` aborts.
    fn run_step(
        &self,
        argv: &[String],
        cwd: &str,
        env: &BTreeMap<String, String>,
        timeout_ms: i64,
        signal: Option<&AbortSignal>,
    ) -> impl Future<Output = HostResult<StepOutcome>> + Send;
    /// A pid and all its descendants.
    fn kill_tree(&self, pid: u32) -> impl Future<Output = HostResult<()>> + Send;
    /// Who listens on a loopback port. `None`: nobody, or unknown.
    fn listener_pid(&self, port: u16) -> impl Future<Output = HostResult<Option<u32>>> + Send;
    fn process_cwd(&self, pid: u32) -> impl Future<Output = HostResult<Option<String>>> + Send;
    fn real_path(&self, path: &str) -> impl Future<Output = Option<String>> + Send;
    /// Absolute paths of the worktrees this machine knows.
    fn known_worktree_paths(&self) -> impl Future<Output = HostResult<Vec<String>>> + Send;
    /// Pids somebody else claims (the Processes panel), with their descendants.
    fn protected_pids(&self) -> impl Future<Output = HostResult<Vec<u32>>> + Send;
    fn register_process(&self, entry: &RegisteredPreview) -> impl Future<Output = ()> + Send;
    fn unregister_process(&self, source_id: &str) -> impl Future<Output = ()> + Send;

    // The page.
    /// True when the server answered, with any status.
    fn probe(&self, url: &str) -> impl Future<Output = HostResult<bool>> + Send;
    /// `None` when unreachable.
    fn fetch_page(&self, url: &str) -> impl Future<Output = Option<PreviewPage>> + Send;
    /// The trimmed text of the deep-link file.
    fn read_deep_link(&self, file: &str) -> HostResult<Option<String>>;
    fn ensure_media_dir(&self) -> HostResult<()>;
    fn screenshot(&self, url: &str, out_path: &str, width: u32) -> impl Future<Output = HostResult<bool>> + Send;
    /// Why the last capture produced nothing.
    fn screenshot_failure(&self) -> Option<String>;
    fn blank_shot(&self, path: &str) -> HostResult<bool>;
    /// The app with no topic open. A failure reads as `false`.
    fn empty_app_shell(&self, url: &str) -> impl Future<Output = bool> + Send;

    // The card and the chat.
    fn current_output_url(&self, task_id: &str) -> impl Future<Output = HostResult<Option<String>>> + Send;
    fn set_output_url(&self, task_id: &str, url: Option<&str>) -> impl Future<Output = HostResult<()>> + Send;
    fn current_preview_image(&self, task_id: &str) -> impl Future<Output = HostResult<Option<String>>> + Send;
    fn set_preview_image(&self, task_id: &str, path: &str) -> impl Future<Output = HostResult<()>> + Send;
    fn retire_preview(&self, task_id: &str, reason: &str) -> impl Future<Output = HostResult<()>> + Send;
    /// Never wakes the agent of the card.
    fn add_review_note(&self, task_id: &str, note: ReviewNote) -> impl Future<Output = HostResult<()>> + Send;
    fn post_chat_message(&self, topic_id: &str, content: &str, media: &[String]) -> impl Future<Output = HostResult<()>> + Send;

    // The sibling group `evidence`.
    /// `holdsOwnEvidence` of `preview-own-evidence.ts`.
    fn holds_own_evidence(&self, current: Option<&str>, explain: bool) -> bool;
    fn needs_visual_proof(&self, task_id: &str, wt: &PreviewWorktree) -> impl Future<Output = HostResult<bool>> + Send;
    /// `Some(failure)` when the proof could not be written and the card must say so.
    fn write_visual_proof(&self, request: VisualProofRequest<'_>) -> impl Future<Output = HostResult<Option<String>>> + Send;

    fn log(&self, message: &str, error: Option<&str>);

    // The machine. Tests replace these with a virtual one.
    /// Is somebody connected to the preview on `port`? `None` when it cannot be
    /// told: such a preview is never put to sleep.
    fn has_visitor(&self, _port: u16) -> impl Future<Output = Option<bool>> + Send {
        async { None }
    }
    fn port_free(&self, port: u16) -> impl Future<Output = HostResult<bool>> + Send {
        async move { Ok(crate::preview::net::port_free(port).await) }
    }
    fn now_ms(&self) -> i64 {
        js::now_ms()
    }
    fn sleep(&self, ms: u64) -> impl Future<Output = ()> + Send {
        tokio::time::sleep(Duration::from_millis(ms))
    }
    /// The 1-minute load average divided by the number of cores.
    fn load_per_core(&self) -> f64 {
        crate::preview::net::load_per_core()
    }
}

/// `installArgv`, `runScriptArgv` and `missingPackageManager` of `server/lib/project-scripts.ts`, and `Bun.which`.
pub trait ProjectTools {
    fn install_argv(&self, dir: &str) -> Vec<String>;
    fn run_script_argv(&self, dir: &str, script: &str) -> Vec<String>;
    fn package_manager_missing(&self, dir: &str) -> bool;
    fn which(&self, bin: &str) -> Option<String>;
}

/// `gitOut` of `branch-status.ts`: stdout, or "" on a failure.
pub trait GitOut: Sync {
    fn git_out(&self, cwd: &str, args: &[&str]) -> impl Future<Output = String> + Send;
}

/// `stopTopicCommandProcesses` of `server/routes/processes.ts`.
pub trait TopicCommands: Send + Sync {
    fn stop_topic_command_processes(&self, topic_id: &str);
}

/// Headless WebKit, never Chromium (KANBAN-119). It must not install signal
/// handlers: the server handles its own SIGTERM, SIGINT and SIGHUP.
pub trait CaptureEngine: Send + Sync + 'static {
    type Browser: CaptureBrowser;
    /// Makes the driver available, before any launch (`loadPlaywrightCore`).
    fn load(&self) -> impl Future<Output = HostResult<()>> + Send;
    fn launch(&self) -> impl Future<Output = HostResult<Self::Browser>> + Send;
    /// Downloads WebKit and answers an exit code. See [`crate::preview::api::install_webkit`].
    fn install(&self) -> impl Future<Output = HostResult<i32>> + Send;
}

pub trait CaptureBrowser: Send + Sync + 'static {
    type Page: CapturePage;
    fn is_connected(&self) -> bool;
    /// A throwaway context with this viewport.
    fn new_context(&self, width: u32, height: u32) -> impl Future<Output = HostResult<Self::Page>> + Send;
    fn close(&self) -> impl Future<Output = HostResult<()>> + Send;
}

/// A throwaway context and its one page.
pub trait CapturePage: Send + Sync {
    fn open_page(&self) -> impl Future<Output = HostResult<()>> + Send;
    /// Until `domcontentloaded`.
    fn goto(&self, url: &str, timeout_ms: u64) -> impl Future<Output = HostResult<()>> + Send;
    /// The viewport only. `jpeg_quality`: JPEG when set, else PNG.
    fn screenshot(&self, path: &str, jpeg_quality: Option<u8>) -> impl Future<Output = HostResult<()>> + Send;
    /// `document.body.innerText`, "" without a body.
    fn inner_text(&self) -> impl Future<Output = HostResult<String>> + Send;
    fn close(&self) -> impl Future<Output = HostResult<()>> + Send;
}
