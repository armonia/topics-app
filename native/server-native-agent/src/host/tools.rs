//! The ports of the tools and guards, over the real services.

use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};

use async_trait::async_trait;
use serde_json::{json, Map, Value};
use sha1::{Digest, Sha1};
use topics_server_agents_around::agents::native_command_registry::{NativeCommandEntry, NativeCommands};
use topics_server_chat::resume::native_chat_lock::NativeChatLocks;
use topics_server_core::Db;

use super::facts;
use crate::chat_procs::ChatProcess;
use crate::host::chat_processes;
use crate::api::{AbortSignal, ToolSpec};
use crate::ports::{
    ChatCheckouts, CommandRegistry, HeavyLease, HeavySlots, LiveCheckout, NativeCommand, ProcessTree, ProtectedRoots, ServerAddress, TopicsHandlers,
};
use crate::tools::topics::TopicsArgs;

/// `liveCheckoutRefusal`, the turn host's copy of it.
#[derive(Debug)]
pub struct LiveGuard;

impl LiveCheckout for LiveGuard {
    fn refusal(&self, command: &str, cwd: &str, production_root: &str) -> Option<String> {
        crate::live_checkout::refusal(command, Path::new(cwd), production_root)
    }
}

pub struct Protected;

impl ProtectedRoots for Protected {
    fn is_protected_root(&self, root: &str, workspace: &str, home: &str) -> bool {
        topics_server_agents_around::machine::protected_app_data::is_protected_root(root, workspace, home)
    }
}

/// Where this server answers and keeps its state.
#[derive(Clone)]
pub struct Address {
    pub root: PathBuf,
    pub port: u16,
}

impl ServerAddress for Address {
    /// `topicsAppBaseUrl()`: https exactly when the listener uses the certificates.
    fn base_url(&self) -> String {
        let certs = self.root.join("certs");
        let no_tls = std::env::var_os("NO_TLS").is_some_and(|v| !v.is_empty());
        let tls = !no_tls && certs.join("fullchain.pem").exists() && certs.join("key.pem").exists();
        format!("{}://127.0.0.1:{}", if tls { "https" } else { "http" }, self.port)
    }
    fn topics_home(&self) -> String {
        topics_server_core::dirs::topics_home().to_string_lossy().into_owned()
    }
}

/// The Topics tools: the catalog of `server-mcp`, and the calls through
/// `/api/topics-tools/call`, the road the turn host takes too.
pub struct Topics {
    pub address: Address,
    /// `agentTypeDescription` for `spawn_agent`.
    pub describe: Box<dyn Fn(Option<&str>) -> String + Send + Sync>,
}

/// A tool of the catalog as the model is offered it.
pub fn spec(tool: &Value) -> Option<ToolSpec> {
    Some(ToolSpec {
        name: tool["name"].as_str()?.to_string(),
        description: tool["description"].as_str().unwrap_or("").to_string(),
        input_schema: tool["inputSchema"].clone(),
        // Its command shows while it is written, like `bash`'s (CHAT-TOOL-17).
        eager_input_streaming: tool["name"] == "run_command",
    })
}

#[async_trait]
impl TopicsHandlers for Topics {
    fn tools_for_profile(&self, profile: Option<&str>, cwd: Option<&str>) -> Vec<ToolSpec> {
        topics_server_mcp::tools_for_profile(profile, topics_server_mcp::node_platform(), || (self.describe)(cwd)).iter().filter_map(spec).collect()
    }

    fn tool_names(&self) -> Vec<String> {
        let mut names = Vec::new();
        for profile in [None, Some("global-orchestrator")] {
            for tool in topics_server_mcp::tools_for_profile(profile, "linux", String::new) {
                if let Some(name) = tool["name"].as_str() {
                    names.push(name.to_string());
                }
            }
        }
        names
    }

    fn is_allowed_for_profile(&self, profile: Option<&str>, name: &str) -> bool {
        topics_server_mcp::is_tool_allowed_for_profile(profile, name)
    }

    async fn call(&self, name: &str, args: TopicsArgs, input: &Map<String, Value>) -> Result<String, String> {
        let context = args.context;
        let client = crate::mcp::client().ok_or("no HTTP client")?;
        let mut body = json!({ "name": name, "input": input, "sessionKey": context.session_key });
        if let Some(profile) = &context.profile {
            body["profile"] = json!(profile);
        }
        if let Some(call) = &context.call_id {
            body["callId"] = json!(call);
        }
        let mut request = client.post(format!("{}/api/topics-tools/call", self.address.base_url())).header("content-type", "application/json");
        let home = context.topics_home.map(PathBuf::from).unwrap_or_else(topics_server_core::dirs::topics_home);
        if let Some(token) = topics_server_mcp::read_daemon_token(&home) {
            request = request.header("x-daemon-token", token);
        }
        let exchange = async {
            let response = request.body(body.to_string()).send().await?;
            let status = response.status();
            Ok::<_, reqwest::Error>((status, response.bytes().await?))
        };
        let stopped = async {
            match &args.turn_signal {
                Some(signal) => signal.cancelled().await,
                None => std::future::pending().await,
            }
        };
        let (status, bytes) = tokio::select! {
            sent = exchange => sent.map_err(|e| format!("Topics tool call outcome unknown, not retried: {e}"))?,
            () = stopped => return Err("Topics tool call interrupted: the turn was stopped; it may or may not have run".into()),
        };
        let answer: Value = serde_json::from_slice(&bytes).unwrap_or(Value::Null);
        let result = &answer["result"];
        if !status.is_success() || !result.is_object() {
            return Err(answer["error"].as_str().map_or_else(|| format!("Topics tool call failed ({})", status.as_u16()), str::to_string));
        }
        let content = result["content"].as_str().map_or_else(|| result["content"].to_string(), str::to_string);
        if result["isError"] == true {
            return Err(content);
        }
        Ok(content)
    }
}

struct Place(crate::heavy::Queued);

impl HeavyLease for Place {
    fn note(&self) -> Option<&str> {
        self.0.note.as_deref()
    }
}

/// The machine's line of heavy commands, asked over HTTP like the turn host does.
pub struct Heavy {
    pub address: Address,
}

#[async_trait]
impl HeavySlots for Heavy {
    async fn acquire(&self, command: &str, signal: Option<AbortSignal>) -> Option<Box<dyn HeavyLease>> {
        let (stop, watch) = tokio::sync::watch::channel(None::<String>);
        let forward = signal.map(|signal| {
            tokio::spawn(async move {
                signal.cancelled().await;
                let _ = stop.send(Some("stopped".into()));
            })
        });
        // The note about the wait is the turn host's: Bun's own in-process command says none.
        let queued = crate::heavy::place_for(&self.address.base_url(), command, &watch).await;
        if let Some(task) = forward {
            task.abort();
        }
        // A wait given up is told too, with no place to hold.
        (queued.place.is_some() || queued.note.is_some()).then(|| Box::new(Place(queued)) as Box<dyn HeavyLease>)
    }
}

/// The commands running now, for the swap freezer, the database where what they
/// leave running is recorded, and who knows what they build with.
#[derive(Default)]
pub struct Commands(pub Arc<Mutex<NativeCommands>>, pub Option<Db>, pub Option<Arc<dyn super::Neighbours>>);

impl CommandRegistry for Commands {
    fn register(&self, command: NativeCommand) -> Box<dyn FnOnce() + Send> {
        let NativeCommand { session_key, pid, command, started_at, on_freeze, on_thaw } = command;
        let pid = i64::from(pid);
        crate::lock(&self.0).register(NativeCommandEntry {
            session_key,
            pid,
            command,
            started_at: started_at as f64,
            on_freeze: Arc::from(on_freeze),
            on_thaw: Arc::new(move |ms: f64, cause| on_thaw(ms.max(0.0) as u64, cause)),
        });
        let registry = Arc::clone(&self.0);
        Box::new(move || crate::lock(&registry).deregister(pid))
    }

    fn owned_processes(&self, session_key: &str) -> Vec<String> {
        self.1.as_ref().map_or_else(Vec::new, |db| chat_processes::owned(db, session_key))
    }

    fn record_processes(&self, session_key: &str, list: &[ChatProcess]) {
        if let Some(db) = &self.1 {
            chat_processes::record(db, session_key, list);
        }
    }

    fn build_env(&self, session_key: &str) -> Vec<(String, String)> {
        self.2.as_ref().map_or_else(Vec::new, |services| services.build_env(session_key))
    }
}

fn git(cwd: &Path, args: &[&str]) -> (i32, String, String) {
    let mut command = std::process::Command::new("git");
    command.arg("-C").arg(cwd).args(args).stdin(std::process::Stdio::null()).stdout(std::process::Stdio::piped()).stderr(std::process::Stdio::piped());
    let Ok(mut child) = command.spawn() else { return (1, String::new(), "git did not start".into()) };
    let read = |pipe: Option<Box<dyn std::io::Read + Send>>| {
        std::thread::spawn(move || {
            let mut out = Vec::new();
            if let Some(mut pipe) = pipe {
                let _ = pipe.read_to_end(&mut out);
            }
            String::from_utf8_lossy(&out).into_owned()
        })
    };
    let out = read(child.stdout.take().map(|p| Box::new(p) as Box<dyn std::io::Read + Send>));
    let err = read(child.stderr.take().map(|p| Box::new(p) as Box<dyn std::io::Read + Send>));
    let deadline = std::time::Instant::now() + std::time::Duration::from_secs(120);
    let code = loop {
        match child.try_wait() {
            Ok(Some(status)) => break status.code().unwrap_or(1),
            Ok(None) if std::time::Instant::now() < deadline => std::thread::sleep(std::time::Duration::from_millis(10)),
            _ => {
                let _ = child.kill();
                let _ = child.wait();
                break 1;
            }
        }
    };
    (code, out.join().unwrap_or_default(), err.join().unwrap_or_default())
}

struct Git {
    scratch: PathBuf,
}

impl topics_server_chat::ports::Checkouts for Git {
    /// This host only makes checkouts, it never sweeps them.
    fn salvage(&self, _: &std::path::Path, _: &std::path::Path) -> Option<String> {
        Some("this host removes no checkout".into())
    }
    fn git(&self, cwd: &Path, args: &[&str]) -> topics_server_chat::ports::GitOut {
        let (code, stdout, _) = git(cwd, args);
        topics_server_chat::ports::GitOut { code, stdout }
    }
    fn scratch_dir(&self) -> PathBuf {
        self.scratch.clone()
    }
    fn scratch_id(&self, key: &str) -> String {
        scratch_id(key)
    }
    fn worktree_repo_of(&self, path: &Path) -> Option<PathBuf> {
        topics_server_tasks::side::cards::worktree_discard::worktree_repo_of(path)
    }
}

/// `scratchId(key)`.
pub fn scratch_id(key: &str) -> String {
    Sha1::digest(key.as_bytes()).iter().take(8).map(|b| format!("{b:02x}")).collect()
}

/// What the isolation of the production checkout stands on. The locks are the
/// ones the sweep of the chat checkouts must take too.
pub struct Checkouts {
    pub db: Db,
    pub locks: Arc<NativeChatLocks>,
}

struct Held {
    _release: std::sync::mpsc::Sender<()>,
}

#[async_trait]
impl ChatCheckouts for Checkouts {
    fn ensure_scratch_dir(&self, kind: &str, root: Option<&str>) -> String {
        let root = root.map_or_else(|| facts::worktree_root(&self.db), str::to_string);
        let dir = Path::new(&root).join("_scratch").join(kind);
        if let Err(e) = std::fs::create_dir_all(&dir) {
            eprintln!("[native] cannot make {}: {e}", dir.display());
        }
        dir.to_string_lossy().into_owned()
    }
    fn scratch_id(&self, key: &str) -> String {
        scratch_id(key)
    }
    async fn git(&self, cwd: &str, args: &[&str]) -> (i32, String) {
        let (cwd, args) = (PathBuf::from(cwd), args.iter().map(|a| a.to_string()).collect::<Vec<_>>());
        tokio::task::spawn_blocking(move || {
            let (code, _, err) = git(&cwd, &args.iter().map(String::as_str).collect::<Vec<_>>());
            (code, err)
        })
        .await
        .unwrap_or_else(|e| (1, e.to_string()))
    }
    fn is_live(&self, name: &str) -> bool {
        self.locks.is_live(name)
    }
    fn last_claim(&self, name: &str) -> i64 {
        let at = self.locks.last_claim(name);
        if at.is_finite() {
            at as i64
        } else {
            i64::MIN
        }
    }
    fn claim(&self, id: &str) {
        self.locks.claim(id, topics_server_core::js::now_ms() as f64);
    }
    async fn lock(&self, id: &str) -> Box<dyn Send> {
        let (entered, wait) = tokio::sync::oneshot::channel();
        let (release, held) = std::sync::mpsc::channel::<()>();
        let (locks, id) = (Arc::clone(&self.locks), id.to_string());
        // The lock is a blocking one: a thread of its own holds it until the guard is dropped.
        std::thread::spawn(move || {
            locks.with_lock(&id, || {
                let _ = entered.send(());
                let _ = held.recv();
            })
        });
        let _ = wait.await;
        Box::new(Held { _release: release })
    }
    async fn reason_to_keep(&self, from: &str, since: i64, repo: &str, refreshed: &mut HashMap<String, bool>) -> Option<String> {
        let (from, repo) = (PathBuf::from(from), PathBuf::from(repo));
        let mut seen: HashMap<PathBuf, bool> = refreshed.iter().map(|(k, v)| (PathBuf::from(k), *v)).collect();
        let scratch = from.parent().map(Path::to_path_buf).unwrap_or_default();
        let judged = tokio::task::spawn_blocking(move || {
            let why = topics_server_chat::resume::native_chat_sweep::reason_to_keep(&Git { scratch }, &from, since as f64, &repo, &mut seen);
            (why.map(str::to_string), seen)
        })
        .await;
        match judged {
            Ok((why, seen)) => {
                refreshed.extend(seen.into_iter().map(|(k, v)| (k.to_string_lossy().into_owned(), v)));
                why
            }
            // Not judged: it stays.
            Err(e) => Some(e.to_string()),
        }
    }
    fn worktree_repo_of(&self, dir: &str) -> Option<String> {
        topics_server_tasks::side::cards::worktree_discard::worktree_repo_of(Path::new(dir)).map(|p| p.to_string_lossy().into_owned())
    }
}

/// `killProcessTree`, without waiting for it.
pub struct Tree;

impl ProcessTree for Tree {
    fn kill_tree(&self, pid: u32) {
        match tokio::runtime::Handle::try_current() {
            Ok(runtime) => {
                runtime.spawn(topics_server_fleet::processes::tree::kill_process_tree(pid, std::time::Duration::from_secs(5), true));
            }
            // Never leave a command running for want of a runtime.
            Err(_) => {
                #[cfg(unix)]
                if let Ok(group) = i32::try_from(pid) {
                    // SAFETY: a plain signal to the group of a command this agent started.
                    unsafe { libc::kill(-group, libc::SIGKILL) };
                }
            }
        }
    }
}
