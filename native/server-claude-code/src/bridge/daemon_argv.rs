//! How the detached daemon is launched (`scripts/lib/bridge/ai-bridge-daemon-argv.ts`):
//! always our own executable, never a runtime looked up on PATH.

use std::path::{Component, Path, PathBuf};

/// The argument that makes the compiled server binary be the daemon.
pub const AI_BRIDGE_DAEMON_FLAG: &str = "--ai-bridge-daemon";

/// The daemon script of a checkout, relative to `server/lib`.
const AI_BRIDGE_SCRIPT_REL: &str = "../../runtime/bridges/ai-bridge.mjs";

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Launch {
    pub cmd: String,
    pub args: Vec<String>,
}

impl Launch {
    /// The Rust server: the running binary, asked to be the daemon. Its entry
    /// point must hand that flag to [`super::daemon::run`].
    pub fn own_executable() -> std::io::Result<Self> {
        Ok(Self {
            cmd: std::env::current_exe()?.to_string_lossy().into_owned(),
            args: vec![AI_BRIDGE_DAEMON_FLAG.into()],
        })
    }
}

/// `path.resolve` for an absolute base.
fn resolve(base: &Path, rel: &str) -> PathBuf {
    let mut out = PathBuf::new();
    for part in base.join(rel).components() {
        match part {
            Component::CurDir => {}
            Component::ParentDir => {
                out.pop();
            }
            other => out.push(other),
        }
    }
    out
}

pub fn ai_bridge_daemon_launch(module_dir: &str, exec_path: &str, exists: impl Fn(&str) -> bool) -> Launch {
    let script = resolve(Path::new(module_dir), AI_BRIDGE_SCRIPT_REL).to_string_lossy().into_owned();
    let args = if exists(&script) { vec![script] } else { vec![AI_BRIDGE_DAEMON_FLAG.into()] };
    Launch { cmd: exec_path.into(), args }
}
