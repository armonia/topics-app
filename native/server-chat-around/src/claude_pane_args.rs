//! The argv of a Claude Code terminal pane after the binary
//! (`server/routes/claude-pane-args.ts`).

use serde_json::Value;

use crate::ports::{truthy, PaneHost};

#[derive(Debug, Clone, Default)]
pub struct PaneArgs {
    /// A session to resume; wins over `session_id`.
    pub resume: Option<String>,
    pub session_id: Option<String>,
    pub skip_permissions: bool,
    /// A sub-agent's launch flags, as resolved at spawn.
    pub launch: Option<Value>,
    pub effort: Option<String>,
    /// The Topics MCP bridge config of the pane: its path and whether it is the only one.
    pub mcp: Option<(String, bool)>,
}

pub fn claude_pane_args(o: &PaneArgs, host: &impl PaneHost) -> Vec<String> {
    let filled = |v: &Option<String>| v.clone().filter(|v| !v.is_empty());
    let mut args: Vec<String> = Vec::new();
    if let Some(resume) = filled(&o.resume) {
        args.extend(["--resume".into(), resume]);
    } else if let Some(id) = filled(&o.session_id) {
        args.extend(["--session-id".into(), id]);
    }
    if o.skip_permissions {
        args.push("--dangerously-skip-permissions".into());
    }
    args.extend(["--append-system-prompt".into(), host.agent_system_prompt()]);
    // The only `--settings` of the argv: the CLI keeps just the last one.
    args.extend(["--settings".into(), topics_server_core::js::stringify(&host.pane_settings())]);
    if let Some(launch) = o.launch.as_ref().filter(|v| truthy(v)) {
        args.extend(host.launch_args(launch));
    } else if let Some(effort) = filled(&o.effort) {
        args.extend(["--effort".into(), effort]);
    }
    if let Some((path, strict)) = &o.mcp {
        args.extend(["--mcp-config".into(), path.clone()]);
        if *strict {
            args.push("--strict-mcp-config".into());
        }
    }
    args
}
