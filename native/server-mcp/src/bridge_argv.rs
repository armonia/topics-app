//! `topics-mcp-bridge-argv.ts`: how the stdio bridge is launched, from a
//! checkout or from a single compiled binary.

use std::path::{Path, PathBuf};
use std::sync::OnceLock;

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

/// The program that answers [`TOPICS_MCP_BRIDGE_FLAG`]: said by a `main` that does, so a
/// test harness or another host of these libraries is never started.
static OWN_PROGRAM: OnceLock<PathBuf> = OnceLock::new();

/// The argument that tells the bridge which folder the server runs from: the program is
/// not in it, and an agent CLI need not pass the server's environment on.
pub const TOPICS_ROOT_ARG: &str = "--topics-root=";

pub fn set_own_program(program: PathBuf) {
    let _ = OWN_PROGRAM.set(program);
}

/// The bridge of the server without Bun: its own program under the flag, then the same
/// flags the Bun bridge takes.
pub fn own_program_bridge_launch(flags: &[String], root: &Path) -> Result<(String, Vec<String>), String> {
    let program = OWN_PROGRAM.get().ok_or("this program does not answer --topics-mcp-bridge")?;
    let mut args = vec![TOPICS_MCP_BRIDGE_FLAG.to_string()];
    args.extend_from_slice(flags);
    args.push(format!("{TOPICS_ROOT_ARG}{}", root.to_string_lossy()));
    Ok((program.to_string_lossy().into_owned(), args))
}
