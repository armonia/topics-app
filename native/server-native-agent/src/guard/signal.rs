//! `signal-guard.ts`: a brake on the signals the native `bash` sends. A shell
//! function shadows `kill`, wrappers in PATH stand for `pkill` and `killall`,
//! and a target that is neither the shell's descendant nor in the workspace
//! fails the whole call. A net against mistakes, not a sandbox.

use std::path::Path;
use std::sync::Mutex;

use sha2::{Digest, Sha256};

use super::js;

pub const MAX_BY_CWD: u32 = 20;
/// The scripts the turn host embeds too; a Bun test keeps them equal to `signal-guard.ts`.
pub const GUARD: &str = include_str!("../../../turn-host/src/shell/guard.sh");
pub const PREAMBLE: &str = include_str!("../../../turn-host/src/shell/preamble.sh");

static INSTALLED: Mutex<Option<String>> = Mutex::new(None);

/// Writes the guard scripts once per content version and returns their folder.
pub fn signal_guard_dir() -> std::io::Result<String> {
    let mut installed = INSTALLED.lock().unwrap_or_else(|e| e.into_inner());
    if let Some(dir) = installed.as_ref().filter(|d| Path::new(d).join("preamble.sh").exists()) {
        return Ok(dir.clone());
    }
    let digest = Sha256::new().chain_update(GUARD).chain_update(PREAMBLE).finalize();
    let hash: String = digest.iter().take(6).map(|b| format!("{b:02x}")).collect();
    let dir = js::join(&[&js::tmpdir(), &format!("topics-signal-guard-{hash}")]);
    let mut builder = std::fs::DirBuilder::new();
    builder.recursive(true);
    #[cfg(unix)]
    std::os::unix::fs::DirBuilderExt::mode(&mut builder, 0o700);
    builder.create(&dir)?;
    for name in ["kill", "pkill", "killall"] {
        let file = Path::new(&dir).join(name);
        std::fs::write(&file, GUARD)?;
        #[cfg(unix)]
        std::fs::set_permissions(&file, std::os::unix::fs::PermissionsExt::from_mode(0o755))?;
    }
    std::fs::write(Path::new(&dir).join("preamble.sh"), PREAMBLE)?;
    *installed = Some(dir.clone());
    Ok(dir)
}

fn quote(s: &str) -> String {
    format!("'{}'", s.replace('\'', r"'\''"))
}

/// The agent's command with the guard sourced in front, on the same line.
pub fn guarded_command(command: &str, workspace: &str) -> std::io::Result<String> {
    let preamble = js::join(&[&signal_guard_dir()?, "preamble.sh"]);
    Ok(format!("source {} {}; {command}", quote(&preamble), quote(workspace)))
}
