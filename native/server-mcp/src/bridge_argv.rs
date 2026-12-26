//! `topics-mcp-bridge-argv.ts`: how the stdio bridge is launched, from a
//! checkout or from a single compiled binary.

use std::path::Path;

/// The argument that makes the server binary be the bridge.
pub const TOPICS_MCP_BRIDGE_FLAG: &str = "--topics-mcp-bridge";
pub const TOPICS_MCP_SCRIPT_REL: &str = "../mcp/topics-mcp-server.ts";

/// `module_dir` is `server/lib`; `exec` the runtime running us.
pub fn topics_mcp_bridge_launch(flags: &[String], module_dir: &Path, exec: &str, exists: impl Fn(&Path) -> bool) -> (String, Vec<String>) {
    let script = topics_server_core::paths::resolve(module_dir.join(TOPICS_MCP_SCRIPT_REL));
    let mut args = if exists(&script) { vec!["run".to_string(), script.to_string_lossy().into_owned()] } else { vec![TOPICS_MCP_BRIDGE_FLAG.to_string()] };
    args.extend_from_slice(flags);
    (exec.to_string(), args)
}
