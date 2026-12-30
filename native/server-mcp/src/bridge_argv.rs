//! `topics-mcp-bridge-argv.ts`: how the stdio bridge is launched, from a
//! checkout or from a single compiled binary.

use std::path::{Path, PathBuf};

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

/// The bridge as a second run of `server`. A program that cannot name itself
/// leaves a command the CLI reports as failed to start.
pub fn own_bridge_launch(flags: &[String], server: Option<PathBuf>) -> (String, Vec<String>) {
    let server = server.map(|path| path.to_string_lossy().into_owned()).unwrap_or_else(|| "topics-server".into());
    let mut args = vec![TOPICS_MCP_BRIDGE_FLAG.to_string()];
    args.extend_from_slice(flags);
    (server, args)
}

/// The script run by `bun` where there are both (a checkout), else `server`
/// itself: the installed app has neither Bun nor the sources.
pub fn bridge_launch_or_own(flags: &[String], module_dir: &Path, bun: Option<&str>, server: Option<PathBuf>, exists: impl Fn(&Path) -> bool) -> (String, Vec<String>) {
    if let Some(bun) = bun {
        let (command, args) = topics_mcp_bridge_launch(flags, module_dir, bun, exists);
        if args.first().map(String::as_str) == Some("run") {
            return (command, args);
        }
    }
    own_bridge_launch(flags, server)
}

#[cfg(test)]
mod tests {
    use super::*;

    /// @covers RUSTSRV-13
    #[test]
    fn without_bun_or_without_the_script_the_server_program_is_the_bridge() {
        let flags = ["--base-url=http://x".to_string()];
        let app = || Some(PathBuf::from("/app/topics-server-rust"));
        let own = ("/app/topics-server-rust".to_string(), vec![TOPICS_MCP_BRIDGE_FLAG.to_string(), flags[0].clone()]);
        let launch = |bun, script| bridge_launch_or_own(&flags, Path::new("/repo/server/lib"), bun, app(), |_| script);
        assert_eq!(launch(None, true), own);
        assert_eq!(launch(Some("/bin/bun"), false), own);
        let (command, args) = launch(Some("/bin/bun"), true);
        assert_eq!((command.as_str(), args[0].as_str()), ("/bin/bun", "run"));
    }
}
