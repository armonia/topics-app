//! `server/lib/muse-bin.ts`: the Muse launcher, never the versioned binary.

use super::cli_bin::{cli_home, windows_npm_dir, BinResolver, CliBinSpec};
use super::{node_join, Env};

pub fn muse_resolver(env: &Env) -> BinResolver {
    let home = cli_home(env);
    let under = |tail: &str| node_join(&[&home, tail]);
    BinResolver::new(CliBinSpec {
        agent_id: "muse",
        binary: "muse",
        env_var: "MUSE_BIN",
        windows_dirs: vec![
            under(".local/bin"),
            under(".bun/bin"),
            windows_npm_dir(env),
            under("AppData/Local/Microsoft/WinGet/Links"),
            under("AppData/Local/Programs/muse"),
        ],
        posix_paths: vec![
            under(".local/bin/muse"),
            under(".bun/bin/muse"),
            "/opt/homebrew/bin/muse".into(),
            "/usr/local/bin/muse".into(),
            under(".npm-global/bin/muse"),
        ],
    })
}
