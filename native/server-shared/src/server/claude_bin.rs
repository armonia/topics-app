//! `server/lib/claude-bin.ts`: where the Claude Code CLI may be installed. The
//! search and its cache belong to `cli-bin.ts`.

use crate::ports::{BinSpec, CliBin};
use crate::server::data_dir::node_join;

pub fn claude_bin_spec(home: &str, windows_npm_dir: &str) -> BinSpec {
    let at = |tail: &str| node_join(&[home, tail]);
    BinSpec {
        agent_id: "claude-code".into(),
        binary: "claude".into(),
        env_var: "CLAUDE_BIN".into(),
        windows_dirs: vec![at(".local/bin"), at(".bun/bin"), windows_npm_dir.into(), at("AppData/Local/Microsoft/WinGet/Links")],
        posix_paths: vec![
            at(".local/bin/claude"),
            at(".claude/local/claude"),
            "/opt/homebrew/bin/claude".into(),
            "/usr/local/bin/claude".into(),
            at(".bun/bin/claude"),
            at(".npm-global/bin/claude"),
            at(".local/share/claude/bin/claude"),
        ],
    }
}

pub fn resolve_claude_bin(bins: &dyn CliBin) -> Option<String> {
    bins.resolve(&claude_bin_spec(&bins.home(), &bins.windows_npm_dir()))
}
