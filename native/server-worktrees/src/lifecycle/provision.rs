//! What `git worktree add` leaves out because git does not track it: the
//! dependencies (`worktree-install-deps.ts`) and the Tauri sidecars
//! (`worktree-sidecars.ts`). Best effort: a checkout without them still exists.

use std::path::Path;
use std::time::{Duration, Instant};

use serde::Serialize;
use topics_server_files::exec;

use crate::api::LONG;
use crate::ports::LifecyclePorts;

/// Shared by all the installs of one worktree.
pub const INSTALL_TIMEOUT: Duration = Duration::from_secs(4 * 60);

#[derive(Debug, Clone, Default, PartialEq)]
pub struct InstallResult {
    pub ok: usize,
    pub attempted: usize,
    pub ms: u128,
    pub timed_out: bool,
}

/// Installs the root and `client/`, each with the package manager of its lockfile.
pub fn install_worktree_deps(ports: &dyn LifecyclePorts, path: &Path, timeout: Duration) -> InstallResult {
    let started = Instant::now();
    let mut result = InstallResult::default();
    let warn = |dir: &Path, why: &str| ports.log(&format!("[worktree-install-deps] deps NOT installed in {}: {why}", dir.display()));
    for dir in [path.to_path_buf(), path.join("client")] {
        if !dir.join("package.json").exists() {
            continue;
        }
        result.attempted += 1;
        let argv = match ports.install_command(&dir) {
            Ok(argv) if !argv.is_empty() => argv,
            Ok(_) => continue,
            Err(why) => {
                warn(&dir, &why);
                continue;
            }
        };
        let left = timeout.saturating_sub(started.elapsed());
        if left.is_zero() {
            result.timed_out = true;
            warn(&dir, &format!("total budget of {} ms spent", timeout.as_millis()));
            break;
        }
        let argv: Vec<&str> = argv.iter().map(String::as_str).collect();
        match exec::run(&argv, exec::Run { cwd: Some(dir.clone()), ..exec::Run::default() }, left) {
            Ok(out) if out.timed_out => {
                result.timed_out = true;
                warn(&dir, &format!("timed out after {} ms", timeout.as_millis()));
                break;
            }
            Ok(out) if out.ok() => result.ok += 1,
            Ok(out) => warn(&dir, &format!("exit {:?}", out.code)),
            Err(error) => warn(&dir, &error.to_string()),
        }
    }
    result.ms = started.elapsed().as_millis();
    result
}

const CRATE_DIR: [&str; 2] = ["desktop-tauri", "src-tauri"];

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "kebab-case")]
pub enum SidecarStatus {
    /// This tree has no Tauri crate.
    NoCrate,
    /// The main checkout has no sidecars either.
    NoSource,
    Present,
    /// A copy that shares its blocks with the original.
    Cloned,
    Linked,
    Failed,
}

fn link_dir(source: &Path, dest: &Path) -> Result<(), String> {
    #[cfg(unix)]
    return std::os::unix::fs::symlink(source, dest).map_err(|error| error.to_string());
    // A junction needs no administrator rights, a link does.
    #[cfg(not(unix))]
    {
        let (source, dest) = (source.to_string_lossy(), dest.to_string_lossy());
        match exec::run(&["cmd", "/c", "mklink", "/J", &dest, &source], exec::Run::default(), LONG) {
            Ok(out) if out.ok() => Ok(()),
            Ok(out) => Err(out.stderr.trim().to_owned()),
            Err(error) => Err(error.to_string()),
        }
    }
}

/// Gives the worktree the compiled sidecars of its project: a clone, else a link.
/// The text says why it failed.
pub fn provision_tauri_sidecars(project: &Path, worktree: &Path) -> (SidecarStatus, Option<String>) {
    let crate_dir = |root: &Path| root.join(CRATE_DIR[0]).join(CRATE_DIR[1]);
    if !crate_dir(worktree).exists() {
        return (SidecarStatus::NoCrate, None);
    }
    let (source, dest) = (crate_dir(project).join("binaries"), crate_dir(worktree).join("binaries"));
    if !source.exists() {
        return (SidecarStatus::NoSource, None);
    }
    // A dangling link counts: `cp` would fail on it.
    if dest.symlink_metadata().is_ok() {
        return (SidecarStatus::Present, None);
    }
    let options: &[&str] = match std::env::consts::OS {
        "macos" => &["-Rc"],
        "linux" => &["-R", "--reflink=auto"],
        _ => &[],
    };
    let mut why = "no clone command on this platform".to_owned();
    if !options.is_empty() {
        let (from, to) = (source.to_string_lossy(), dest.to_string_lossy());
        let argv: Vec<&str> = std::iter::once("cp").chain(options.iter().copied()).chain([&*from, &*to]).collect();
        why = match exec::run(&argv, exec::Run::default(), LONG) {
            Ok(out) if out.ok() && dest.exists() => return (SidecarStatus::Cloned, None),
            Ok(out) if out.stderr.trim().is_empty() => format!("cp exited {:?}", out.code),
            Ok(out) => out.stderr.trim().to_owned(),
            Err(error) => error.to_string(),
        };
    }
    match link_dir(&source, &dest) {
        Ok(()) => (SidecarStatus::Linked, None),
        Err(error) => (SidecarStatus::Failed, Some(format!("{why}; symlink: {error}"))),
    }
}
