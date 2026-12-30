//! The agent's own tools (`server/providers/native/tools.ts` and its helpers).

mod bash;
pub mod bash_timeout;
mod blank;
pub mod deferral;
pub mod deps;
pub mod effects;
mod files;
pub mod glob_files;
pub mod hosted;
pub mod image_normalize;
pub(crate) mod js;
pub mod markdown;
mod proc;
mod search;
pub mod shape;
mod skill;
pub mod topics;
mod web;

use std::path::PathBuf;
use std::sync::{Arc, OnceLock};

use async_trait::async_trait;
use serde_json::{Map, Value};

pub use bash::{missing_cwd, HeadTail, COMMAND_HEAD_CHARS, COMMAND_TAIL_CHARS};
pub use blank::is_blank_for_api;

use crate::api::{AbortSignal, StreamHandler, ToolContext, ToolResult, ToolSpec};
use crate::ports::{CommandRegistry, HeavyLease, HeavySlots, NativeCommand, ProviderHold, ProviderMemo, ServerAddress, TopicsHandlers, ProcessTree};

/// `CODING_TOOLS`, written from the TypeScript table and compared with it by the parity test.
const CODING_TOOLS: &str = include_str!("coding_tools.json");
/// The tools that resolve no path, offered to a chat with no project.
const WORKSPACE_FREE: [&str; 2] = ["todo_write", "web_fetch"];

pub fn coding_tools() -> Vec<ToolSpec> {
    static SPECS: OnceLock<Vec<ToolSpec>> = OnceLock::new();
    SPECS.get_or_init(|| serde_json::from_str(CODING_TOOLS).unwrap_or_default()).clone()
}

pub fn workspace_free_tools() -> Vec<ToolSpec> {
    coding_tools().into_iter().filter(|t| WORKSPACE_FREE.contains(&t.name.as_str())).collect()
}

/// Everything the tools reach outside their own files.
#[derive(Clone)]
pub struct ToolDeps {
    pub guards: Arc<dyn deps::Guards>,
    pub turns: Arc<dyn deps::TurnRunner>,
    pub topics: Arc<dyn TopicsHandlers>,
    pub heavy: Arc<dyn HeavySlots>,
    pub commands: Arc<dyn CommandRegistry>,
    pub memo: Arc<dyn ProviderMemo>,
    pub server: Arc<dyn ServerAddress>,
    pub processes: Arc<dyn ProcessTree>,
}

/// Nothing wired: every guard refuses, the reports go nowhere.
struct Unwired;

#[async_trait]
impl deps::TurnRunner for Unwired {
    async fn run_detached_turn(&self, _: Value, _: Arc<dyn StreamHandler>, _: Option<AbortSignal>, _: deps::OnUsage) -> Result<deps::HostedTurnResult, String> {
        Err("no turn host is wired".into())
    }
}

#[async_trait]
impl TopicsHandlers for Unwired {
    fn tools_for_profile(&self, _: Option<&str>, _: Option<&str>) -> Vec<ToolSpec> {
        Vec::new()
    }
    fn tool_names(&self) -> Vec<String> {
        Vec::new()
    }
    fn is_allowed_for_profile(&self, _: Option<&str>, _: &str) -> bool {
        false
    }
    async fn call(&self, _: &str, _: topics::TopicsArgs, _: &Map<String, Value>) -> Result<String, String> {
        Err("the Topics tools are not wired".into())
    }
}

#[async_trait]
impl HeavySlots for Unwired {
    // The line fails open, as `heavy-slot-default.ts` does.
    async fn acquire(&self, _: &str, _: Option<AbortSignal>) -> Option<Box<dyn HeavyLease>> {
        None
    }
}

impl CommandRegistry for Unwired {
    fn register(&self, _: NativeCommand) -> Box<dyn FnOnce() + Send> {
        Box::new(|| {})
    }
}

impl ProviderMemo for Unwired {
    fn provider_hold(&self, _: i64) -> Option<ProviderHold> {
        None
    }
    fn set_provider_hold(&self, _: i64, _: &str, _: &str, _: i64) {}
    fn clear_provider_hold(&self) {}
    fn plan_usage_observed_at(&self) -> Option<i64> {
        None
    }
    fn record_plan_usage(&self, _: Value, _: i64) {}
    fn last_api_answer_ms(&self) -> i64 {
        0
    }
    fn lift_api_down_hold(&self, _: i64) {}
}

impl ProcessTree for Unwired {
    // Never leave a command running for want of the host: its group goes.
    fn kill_tree(&self, pid: u32) {
        proc::kill_group(pid);
    }
}

impl ServerAddress for Unwired {
    fn base_url(&self) -> String {
        String::new()
    }
    fn topics_home(&self) -> String {
        String::new()
    }
}

impl Default for ToolDeps {
    fn default() -> Self {
        let none = Arc::new(Unwired);
        Self {
            guards: Arc::new(deps::ClosedGuards),
            turns: none.clone(),
            topics: none.clone(),
            heavy: none.clone(),
            commands: none.clone(),
            memo: none.clone(),
            server: none.clone(),
            processes: none,
        }
    }
}

static WIRED: OnceLock<ToolDeps> = OnceLock::new();

/// The host's implementations, once per process. `false` when already wired.
pub fn wire(deps: ToolDeps) -> bool {
    WIRED.set(deps).is_ok()
}

pub fn wired() -> ToolDeps {
    WIRED.get().cloned().unwrap_or_default()
}

/// `homedir()`.
fn home_dir() -> PathBuf {
    let var = |k: &str| std::env::var_os(k).filter(|v| !v.is_empty());
    var("HOME").or_else(|| var("USERPROFILE")).map(PathBuf::from).unwrap_or_default()
}

/// `expandHome`: trims, then expands a leading `~`, `~/` or `~\`.
fn expand_home(input: &str) -> String {
    let trimmed = js::trim(input);
    let home = || home_dir().to_string_lossy().into_owned();
    if trimmed == "~" {
        return home();
    }
    match trimmed.strip_prefix('~') {
        Some(rest) if rest.starts_with(['/', '\\']) => home() + rest,
        _ => trimmed.to_string(),
    }
}

/// `safePath`: a path inside the workspace, or why not. Lexical, and on the
/// relative part, so a sibling sharing the prefix is outside (and, as in the
/// TypeScript, so is a name starting with `..`).
fn safe_path(workspace: &str, p: &str) -> Result<PathBuf, String> {
    use topics_server_core::paths;
    let root = paths::resolve(workspace);
    let abs = if std::path::Path::new(p).is_absolute() { paths::resolve(p) } else { paths::resolve(root.join(p)) };
    match paths::below(&abs, &root) {
        Some(rest) if !rest.to_string_lossy().starts_with("..") => Ok(abs),
        _ => Err(format!("percorso fuori dalla workspace: {p}")), // allow-italian: text the model reads
    }
}

/// The body of a skill, by name.
pub fn load_skill(name: &str, home: Option<&str>, cwd: Option<&str>) -> ToolResult {
    skill::load(name, name, home, cwd)
}

/// Runs one tool with the wired implementations.
pub async fn execute_tool(name: &str, input: &Map<String, Value>, ctx: &ToolContext) -> ToolResult {
    execute_tool_with(&wired(), name, input, ctx).await
}

/// Errors are never raised: they come back as `is_error` results, so the model
/// can correct itself.
pub async fn execute_tool_with(deps: &ToolDeps, name: &str, input: &Map<String, Value>, ctx: &ToolContext) -> ToolResult {
    let done = match name {
        "read_file" => files::read_file(input, ctx),
        "write_file" => files::write_file(deps, input, ctx),
        "edit_file" => files::edit_file(deps, input, ctx),
        "bash" => bash::bash(deps, input, ctx).await,
        "grep" => search::grep(deps, input, ctx).await,
        "glob" => search::glob(deps, input, ctx).await,
        "todo_write" => Ok(files::todo_write(input)),
        "web_fetch" => Ok(web::web_fetch(input, ctx).await),
        "skill" => {
            let name = input.get("name");
            Ok(skill::load(&js::string_or_empty(name), &js::string(name), None, None))
        }
        other => Ok(ToolResult::error(format!("tool sconosciuto: {other}"))), // allow-italian: text the model reads
    };
    done.unwrap_or_else(ToolResult::error)
}
