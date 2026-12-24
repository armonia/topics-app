//! `codex/args.ts`: the argv of `codex exec`, pure.

use serde::Deserialize;
use serde_json::Value;

use super::ports::McpBridge;
use super::util::stringify;

/// The patience Codex gives the Topics bridge on one tool call, in seconds:
/// the transport ceiling of a question (`ASK_TRANSPORT_CEILING_MS`).
pub const TOPICS_TOOL_TIMEOUT_SEC: u64 = 2_147_483_647 / 1000;

/// What a chat turn's argv is built from.
#[derive(Debug, Clone, Default, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct ExecOptions {
    /// Absent leaves the model to `config.toml`.
    pub model: Option<String>,
    pub approval_mode: Option<String>,
    pub sandbox: Option<String>,
    /// Do not merge user config and rules into a narrow profile.
    pub isolated: bool,
    #[serde(skip)]
    pub bridge: Option<McpBridge>,
    pub reasoning_effort: Option<String>,
}

fn toml(value: &str) -> String {
    stringify(&Value::from(value))
}

fn set(value: &Option<String>) -> Option<&str> {
    value.as_deref().filter(|v| !v.is_empty())
}

fn shared_flags(opts: &ExecOptions, sandbox_as_config: bool) -> Vec<String> {
    let mut args: Vec<String> = Vec::new();
    let mut push = |items: &[&str]| args.extend(items.iter().map(|s| s.to_string()));
    if opts.isolated {
        push(&["--ignore-user-config", "--ignore-rules"]);
    }
    if let Some(model) = set(&opts.model) {
        push(&["--model", model]);
    }
    let sandbox = opts.sandbox.as_deref().unwrap_or("workspace-write");
    if opts.approval_mode.as_deref() == Some("full-access") {
        push(&["--dangerously-bypass-approvals-and-sandbox"]);
    } else if sandbox_as_config {
        // `codex exec resume` has no `--sandbox` flag.
        push(&["-c", &format!("sandbox_mode={}", toml(sandbox))]);
    } else {
        push(&["--sandbox", sandbox]);
    }
    if let Some(bridge) = &opts.bridge {
        push(&["-c", &format!("mcp_servers.topics.command={}", toml(&bridge.command))]);
        push(&["-c", &format!("mcp_servers.topics.args={}", stringify(&Value::from(bridge.args.clone())))]);
        push(&["-c", &format!("mcp_servers.topics.tool_timeout_sec={TOPICS_TOOL_TIMEOUT_SEC}")]);
    }
    if let Some(effort) = set(&opts.reasoning_effort) {
        push(&["-c", &format!("model_reasoning_effort={}", toml(effort))]);
    }
    args
}

fn with(prefix: &[&str], flags: Vec<String>) -> Vec<String> {
    prefix.iter().map(|s| s.to_string()).chain(flags).collect()
}

/// A fresh turn. The prompt goes on stdin.
pub fn exec_args(opts: &ExecOptions) -> Vec<String> {
    with(&["exec", "--json", "--skip-git-repo-check"], shared_flags(opts, false))
}

/// A resumed turn: only the new message goes on stdin.
pub fn resume_args(opts: &ExecOptions, thread_id: &str) -> Vec<String> {
    with(&["exec", "resume", thread_id, "--json", "--skip-git-repo-check"], shared_flags(opts, true))
}

/// A forked chat's first turn. Without the trailing `-` the CLI reads no stdin.
pub fn fork_args(opts: &ExecOptions, parent_thread_id: &str) -> Vec<String> {
    let mut args = with(&["exec", "fork", parent_thread_id, "--json", "--skip-git-repo-check"], shared_flags(opts, true));
    args.push("-".into());
    args
}

/// A one-shot completion.
pub fn oneshot_args(model: Option<&str>, reasoning_effort: Option<&str>, isolated: bool) -> Vec<String> {
    let mut args = vec!["exec".to_string(), "--json".to_string()];
    if let Some(model) = model.filter(|m| !m.is_empty()) {
        args.extend(["--model".into(), model.into()]);
    }
    if let Some(effort) = reasoning_effort.filter(|e| !e.is_empty()) {
        args.extend(["-c".into(), format!("model_reasoning_effort={}", toml(effort))]);
    }
    if isolated {
        args.extend(
            ["--ephemeral", "--skip-git-repo-check", "--ignore-user-config", "--ignore-rules", "--sandbox", "read-only", "-c", "features.shell_tool=false", "-c", "web_search=\"disabled\""]
                .map(String::from),
        );
    }
    args
}
