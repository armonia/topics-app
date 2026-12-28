//! The guard's scripts on disk, written so that a command starting meanwhile can
//! run them.

use std::path::Path;
use std::process::Stdio;
use std::time::Duration;

use super::PREAMBLE;

/// Two calls can start at once: a script run while it is open for writing fails
/// with `Text file busy`. One writer at a time, each file appears whole by
/// rename, and each is run once before the folder is declared ready, because a
/// command another thread is spawning holds the writer's descriptor until its `exec`.
pub(super) fn write_guard(dir: &Path, guard: &str) -> std::io::Result<()> {
    use std::os::unix::fs::PermissionsExt;
    static WRITING: std::sync::Mutex<()> = std::sync::Mutex::new(());
    let _writing = WRITING.lock().unwrap_or_else(|e| e.into_inner());
    if dir.join("preamble.sh").exists() {
        return Ok(());
    }
    std::fs::create_dir_all(dir)?;
    std::fs::set_permissions(dir, std::fs::Permissions::from_mode(0o700))?;
    let put = |name: &str, text: &str, mode: u32| {
        // Another host process may be writing the same folder.
        let part = dir.join(format!(".{name}.{}", std::process::id()));
        std::fs::write(&part, text)?;
        std::fs::set_permissions(&part, std::fs::Permissions::from_mode(mode))?;
        std::fs::rename(part, dir.join(name))
    };
    for name in ["kill", "pkill", "killall"] {
        put(name, guard, 0o755)?;
        wait_until_runnable(&dir.join(name));
    }
    // Last: its presence says the folder is whole.
    put("preamble.sh", PREAMBLE, 0o644)
}

/// Runs a guard script with no target, which signals nothing, until the system
/// lets it: no descriptor is left writing it, and none can appear any more.
fn wait_until_runnable(script: &Path) {
    for _ in 0..200 {
        let ran = std::process::Command::new(script).stdin(Stdio::null()).stdout(Stdio::null()).stderr(Stdio::null()).status();
        if ran.err().and_then(|e| e.raw_os_error()) != Some(libc::ETXTBSY) {
            return;
        }
        std::thread::sleep(Duration::from_millis(5));
    }
}
